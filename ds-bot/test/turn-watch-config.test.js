// 回合观察的配置：缺省 30/90 分钟；install options 优先，其次环境变量，非法值回落缺省。
//
// 这里用真实定时器 + 极短阈值（毫秒级）来验“配置真的接到了适配器上”，不需要等真分钟。
// 席位“在回合里”用 rt.live 模拟；节点目录为空，所以基准取回合开始时刻。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { TURN_LIMIT_ENV, TURN_WARN_ENV, install as installEngineHost } from '../src/host/engine-host.js'
import { createFakeHost, pipeline, work } from './integration/fake-host.js'

const BOTS = [{ id: 'bot-pm', name: 'pm' }]
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function withHost(t, options, run) {
  const base = mkdtempSync(join(tmpdir(), 'turn-config-'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))
  const room = { id: 'room-a', name: 'G', workDir: join(base, 'room-a') }
  mkdirSync(room.workDir, { recursive: true })
  const host = createFakeHost({ dir: base, bots: BOTS, rooms: [room] })
  host.rt.state = { rooms: { 'room-a': room } }
  installEngineHost(host.rt, { globalRunning: 8, maxLines: 3, ...options })
  const def = pipeline([work('A0', 'pm')])
  host.rt.live = { get: id => (id === host.tasks[0]?.sessionId ? { turn: 3 } : undefined) }
  const adapter = host.rt.openEngine('room-a', { pipeline: def, stallScanMs: 20, stallTimeoutMs: 60_000 })
  await adapter.start(def)
  const seat = host.tasks[0].sessionId
  await host.emitSession(seat, { type: 'step/start', data: { turn: 3 } })
  try {
    return await run({ host, adapter })
  } finally {
    adapter.dispose()
  }
}

const warned = host => host.notifications.some(item => /没有新文件|no new file/i.test(String(item.text)))

test('[C1] install options 直接生效：警告阈值 50ms → 很快出现，状态不变', async (t) => {
  await withHost(t, { turnWatchWarnMs: 50 }, async ({ host, adapter }) => {
    await sleep(180)
    assert.equal(warned(host), true, '短阈值要真的生效')
    assert.equal(adapter.journal.state().nodes.A0.status, 'active', '警告不改状态')
  })
})

test('[C2] 环境变量生效：DSH_BOT_ENGINE_TURN_WARN_MS', async (t) => {
  const before = process.env[TURN_WARN_ENV]
  process.env[TURN_WARN_ENV] = '50'
  try {
    await withHost(t, {}, async ({ host }) => {
      await sleep(180)
      assert.equal(warned(host), true, 'env 要接到适配器上')
    })
  } finally {
    if (before === undefined) delete process.env[TURN_WARN_ENV]
    else process.env[TURN_WARN_ENV] = before
  }
})

test('[C3] options 优先于 env；options 为 0 时回落到 env（不许把阈值判成 0/关闭）', async (t) => {
  const before = process.env[TURN_WARN_ENV]
  process.env[TURN_WARN_ENV] = '50'
  try {
    // options 优先：给一个很大的值，env 的 50ms 不该生效
    await withHost(t, { turnWatchWarnMs: 10_000_000 }, async ({ host }) => {
      await sleep(150)
      assert.equal(warned(host), false, 'options 优先于 env')
    })
    // options 0 → 视作没给，回落到 env 的 50ms
    await withHost(t, { turnWatchWarnMs: 0 }, async ({ host }) => {
      await sleep(180)
      assert.equal(warned(host), true, '0 必须回落，不能把上限关掉')
    })
  } finally {
    if (before === undefined) delete process.env[TURN_WARN_ENV]
    else process.env[TURN_WARN_ENV] = before
  }
})

test('[C4] 非法 env（空/非数字/负数/0）回落缺省 30 分钟：短窗口内不警告', async (t) => {
  const before = process.env[TURN_WARN_ENV]
  try {
    for (const value of ['', '   ', 'abc', '0', '-5', 'NaN']) {
      process.env[TURN_WARN_ENV] = value
      // eslint-disable-next-line no-await-in-loop
      await withHost(t, { turnWatchWarnMs: 0 }, async ({ host }) => {
        await sleep(120)
        assert.equal(warned(host), false, `env="${value}" 必须回落到缺省 30 分钟`)
      })
    }
  } finally {
    if (before === undefined) delete process.env[TURN_WARN_ENV]
    else process.env[TURN_WARN_ENV] = before
  }
})

test('[C5] 缺省值就是 30 分钟 / 90 分钟：常量名与源码解析口径', async () => {
  assert.equal(TURN_WARN_ENV, 'DSH_BOT_ENGINE_TURN_WARN_MS')
  assert.equal(TURN_LIMIT_ENV, 'DSH_BOT_ENGINE_TURN_LIMIT_MS')
  const source = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/host/engine-adapter.js', import.meta.url), 'utf8'))
  assert.match(source, /turnWatchWarnMs = 30 \* 60 \* 1000/, '缺省警告 30 分钟')
  assert.match(source, /turnWatchLimitMs = 90 \* 60 \* 1000/, '缺省中止 90 分钟')
  assert.match(source, /turnStepLimit = 200/, '步数兜底缺省 200')
})
