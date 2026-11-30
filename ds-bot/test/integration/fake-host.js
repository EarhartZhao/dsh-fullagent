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

export function createFakeHost({ dir, runCheck = true }) {
  const room = { id: 'room-1', name: 'SDLC', workDir: dir }
  const tasks = []
  const notifications = []
  const logs = []
  const listeners = new Set()
  let count = 0
  const rt = {
    // Same signature bot-tasks.js exposes: (fromSessionId, {title, brief, workdir}, exec).
    async startTask(fromSessionId, options = {}) {
      const task = {
        id: `task-${++count}`, sessionId: `session-${count}`,
        title: options.title, brief: options.brief, workdir: options.workdir,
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
    logRoom(_room, line) { logs.push(line) },
    save: async () => {},
    roomOf: id => (id === room.id ? room : undefined),
    botOf: id => ({ id, name: id }),
    warn() {},
  }
  return {
    rt, room, tasks, notifications, logs,
    emitTask: event => Promise.all([...listeners].map(listener => listener({ roomId: room.id, ...event }))),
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
