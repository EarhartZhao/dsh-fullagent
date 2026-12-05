// Fake DS-Bot host for the M1 integration chains: records dispatch, exposes the task
// event bus the adapter subscribes to, and writes node meta.json the way the adapter reads it.
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const sha256 = text => createHash('sha256').update(text).digest('hex')

export const DOD = {
  'artifact-exists': { cmd: 'node tools/artifact-exists.mjs {artifact}', expectExit: 0, timeoutMs: 60000, onFail: 'artifact missing' },
}

export const pipeline = (nodes, extra = {}) => ({
  pipeline: 'chain', version: 1, policyVersion: 1,
  quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3, globalRunning: 20 },
  dodRegistry: DOD,
  dialog: { pairLimit: 20, rootLimit: 100, hopLimit: 8, taskLimit: 60 },
  nodes,
  ...extra,
})
export const work = (id, owner, needs = []) => ({ id, owner, needs, kind: 'work', outputs: [`${id}.md`], dod: { machine: ['artifact-exists'] } })
export const gate = (id, needs, extra = {}) => ({
  id, kind: 'gate', approver: 'human', needs,
  binds: needs.map(need => `${need}.md`),
  ask: [{ question: '范围对不对', ifRejected: '退回去重做' }],
  rejectTargets: needs,
  ...extra,
})

// A team whose Bot id is not its name, because a pipeline names a role and the host
// must resolve that role the way the real store does. Real-host bugs hid here before:
// a fake that answers every id hid "role name looked up as an id", and a fake without
// `groupSessionFor` hid "{id, brief} passed on as a session id".
export const DEFAULT_BOTS = Object.freeze([
  { id: 'bot-pm', name: 'pm' },
  { id: 'bot-dev', name: 'dev' },
])

export function createFakeHost({ dir, runCheck = true, bots = DEFAULT_BOTS, rooms }) {
  const team = bots.map(bot => ({ ...bot }))
  const byId = new Map(team.map(bot => [bot.id, bot]))
  // A group that was just created: no `sessions` map and no `seen` map yet, only its
  // members. That is the shape the first real dispatch died on. `rooms` lets one host
  // own several runs (M4's host-wide gate); the first one stays the default `room`.
  const roomList = (rooms ?? [{ id: 'room-1', name: 'SDLC', workDir: dir }])
    .map(item => ({ members: team.map(bot => bot.id), ...item }))
  const byRoom = new Map(roomList.map(item => [item.id, item]))
  const room = roomList[0]
  const tasks = []
  const delivered = []
  const attached = []
  const presets = []
  const notifications = []
  const logs = []
  const warnings = []
  const listeners = new Set()
  // The host's session event bus: the engine meters the token budget from it. `emitSession`
  // is how a test makes one session append an event, as the host does during a turn.
  const bus = new Map()
  const ctx = {
    on(name, listener) {
      const set = bus.get(name) ?? new Set()
      set.add(listener)
      bus.set(name, set)
      return () => set.delete(listener)
    },
    get: () => undefined,
  }
  let count = 0
  const rt = {
    // Same signature bot-tasks.js exposes: (fromSessionId, {title, brief, workdir}, exec).
    async startTask(fromSessionId, options = {}) {
      const task = {
        id: `task-${++count}`, sessionId: `session-${count}`,
        title: options.title, brief: options.brief, workdir: options.workdir,
        memoryless: options.memoryless === true,
        roomId: room.id, status: 'working', from: fromSessionId,
      }
      tasks.push(task)
      return task
    },
    onTaskEvent(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    // Production runs the real tools/*.mjs; the fake host answers deterministically
    // unless a test asks for the real scripts (`runCheck: false`).
    ...(runCheck ? { runCheck: () => ({ exitCode: 0, output: 'fake' }) } : {}),
    notifyUser(text, meta = {}) { notifications.push({ text, ...meta }) },
    // Engine -> a task Session. The engine relays a worker's result to its manager here.
    async deliver(payload) { delivered.push(payload) },
    // What recover() asks when a restart decides whether a dispatch is still alive.
    taskById: id => tasks.find(task => task.id === id),
    // A run recovered from the seat map resolves its session; nothing of the run drives it.
    resolveAgent: async sessionId => ({ id: sessionId, session: { id: sessionId } }),
    ctx,
    // The engine attaches worker_spawn/worker_list to the sessions that may spawn.
    async attachWorkerTools(sessionId) { attached.push(sessionId) },
    // M3b: an engine task session is pinned to a preset. The host channel is the
    // implementation's choice; the integration only needs to see the request.
    async setTaskPreset(sessionId, preset, extra = {}) { presets.push({ sessionId, preset, ...extra }) },
    async setSessionPreset(sessionId, preset, extra = {}) { presets.push({ sessionId, preset, ...extra }) },
    permissionPresets: { set: (session, preset) => presets.push({ sessionId: session?.id ?? session, preset }) },
    logRoom(_room, line) { logs.push(line) },
    save: async () => {},
    roomOf: id => byRoom.get(id),
    // The real store's two lookups: botOf is id-only, findBot takes an id or a name.
    botOf: id => byId.get(id),
    findBot(ref) {
      if (ref === undefined || ref === null) return undefined
      if (byId.has(ref)) return byId.get(ref)
      return team.find(bot => bot.name === ref)
    },
    // groups.js answers { id, brief }, keys Sessions by member id, and treats a member
    // that is not an object in the group as gone (undefined), not as a new Session.
    async groupSessionFor(target, member) {
      if (member === null || typeof member !== 'object' || member.id === undefined) return undefined
      if (!target.members.includes(member.id)) return undefined
      target.sessions ??= {}
      const known = target.sessions[member.id]
      if (known !== undefined) return { id: known, brief: undefined }
      target.seen ??= {}
      delete target.seen[member.id]
      const id = `session-${target.id}-${member.id}`
      target.sessions[member.id] = id
      return { id, brief: `brief of ${member.name}` }
    },
    warn(...args) { warnings.push(args.map(String).join(' ')) },
  }
  return {
    rt, room, rooms: roomList, tasks, attached, presets, delivered, notifications, logs, warnings,
    emitTask: event => Promise.all([...listeners].map(listener => listener({ roomId: room.id, ...event }))),
    // One session appends one event: `('session-1', { type: 'assistant/message', data: {…} })`.
    emitSession: (sessionId, event) => Promise.all([...(bus.get('session/event') ?? [])].map(listener => listener({ id: sessionId }, event))),
  }
}

// Writes the node directory an adapter reads on task.completed.
export function writeNodeMeta(dir, nodeId, files) {
  const nodeDir = join(dir, nodeId)
  mkdirSync(nodeDir, { recursive: true })
  for (const file of files) writeFileSync(join(nodeDir, file.path), file.content)
  writeFileSync(join(nodeDir, 'meta.json'), JSON.stringify({
    owner: `task-${nodeId}`,
    status: 'done',
    artifacts: files.map(file => ({ path: file.path, sha256: file.sha256 })),
  }))
}
