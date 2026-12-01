# M2 计划：门禁生命周期与面板

**目标**：四个硬门禁可**签 / 驳 / 回滚**，等待期间工件变更不再静默，面板首屏 5 行能让人在 5 秒内说出"哪个门禁卡着、签了会起来几个节点"。

**不做**：客户端图形视图（另议，见 §7）、嵌套（M3）、多 Run（M4）。

**前置**：M1 已合入 `main`（`fca4d49`），M2 在 `feat/m2-gates` 上做，不 push 到 dev/main。

## 1. 已有与缺口

| 能力 | 状态 |
|---|---|
| `sign()` 签 / 驳（reason.code 白名单 + 目标必须在 `rejectTargets` 且在 gate 上游 + 弱理由拒收） | ✅ M1 |
| 已签 gate 因工件 hash 变化回 open + 下游 stale + 通知 | ✅ M1 |
| 门禁卡 `{gateId, ask, binds, bound, ifRejected, hashPreview}` | ✅ M1 |
| **回滚（撤销签字）** | ❌ 无入口、无事件语义 |
| **门禁超时提醒** | ⚠️ `pump.arm` 已排，到期分支只处理退避重试，gate 到点**什么都不做** |
| **签之前工件被改的卡片标记** | ❌ `bound` 用的是 opened 时基线，但卡片不知道"现在的文件和基线不一样" |
| **面板聚合（首屏 5 行 / 分组 / 根因折叠 / 排序 / 预算）** | ❌ 只有 `nodes[]` 原始列表 |
| I1–I3 | ✅ M1 绿，M2 按新行为加断言 |
| 20-Task 闭眼测试 | ❌ 无 fixture |

## 2. 回滚 = 撤销签字（决定）

**不新增事件 kind**（§5.1 事件表定稿），复用 `gate.reopened` 并带 `reason: 'revoked'`：

```json
{ "kind": "gate.reopened", "gateId": "G1", "reason": "revoked", "by": "human", "note": "…", "at": "…" }
```

语义：

1. 只能撤已签的 gate（`gate.state === 'signed'`）；open 的 gate 没有签字可撤，抛 `IllegalTransition`。
2. `note` **必填**，沿用驳回的 `WEAK_NOTE` 拒收规则——撤销签字和驳回一样是重大动作，必须留原因。
3. 撤销后：gate 回 `open`，`gate.decision` 置空，gate 节点及其**全部后代** stale（复用 `staleDownstream`），由 pump 重新派发。
4. 通知用户一次，带被置为 stale 的节点数；不逐节点刷屏。
5. 历史签字事件不删除（事件溯源天然保留），`run.json` 重算后 gate 是 open。

入口：`onGoalControl({ action: 'revoke' | 'gate-revoke', gateId, note })`。

## 3. 门禁超时提醒（R7）

- `gateTimeoutMs` 默认 **6h**，设 `0` 关闭。
- `gate.opened` 到点提醒一次：含 gateId、已等多久、`ask` 条数、**被它挡住的节点数**。
- 只提醒一次，不翻倍轰炸；签 / 驳 / 撤后清除该 gate 的提醒状态。
- 到期处理进 pump 的 `timer` 分支（现在 gate 到点没有分支，等于静默丢弃）。

## 4. 签之前工件被改（§8.4）

- 卡片新增 `changed: boolean` 与 `bound[].changed`：基线 = `gate.opened` 时的 `baseline`，**不是**当前 hash。
- 有变更时卡片文案加一句"工件已变更，请重新确认"；用户仍可签，但签的是当前 hash（core 比对，前端不算 hash）。
- 同一 gate 多次变更**合批**：只发一条通知（记 `lastNotifiedHash`），不逐次弹窗。
- 已签 gate 的变更维持 M1 行为（`gate.reopened` + 下游 stale + 恰好一条通知），M2 加"恰好一条"的断言。

## 5. 面板（§11.4）

纯函数 `ds-bot/src/host/engine/panel.js`，输入 `state`（+ `now`），输出视图模型；`view().panel` 直接用它。

```js
panel(state, { now }) -> {
  head: { human: 2, blocked: 3, quota: 1, running: 9, budget: 0.41 | null },
  line: '等你处理 2 · 卡住 3 · 配额排队 1 · 在跑 9 · 预算 41%',
  groups: [
    { id: 'human', title: '等你处理', count: 2, tone: 'red',
      items: [{ nodeId, reason, waitingMs, downstream, at }] },
    { id: 'failed', … }, { id: 'upstream', … }, { id: 'quota', … }, { id: 'stalled', … }
  ],
  folds: [{ root: 'G1', blockedCount: 4, items: [nodeId…] }]   // upstream 组按根因折叠
}
```

规则（全部可机器断言）：

1. `human` = `human_gate` + `human_decision`；`failed` = `failed` + `blocked_external`；`upstream` / `quota` / `stalled` 各自成组；`running` 只出数字。
2. `line` 固定顺序、固定分隔符 ` · `，`human == 0` 的组不出现；`budget == null` 时不出"预算"段（**不编造数字**）。
3. 组内排序：`waitingMs × (1 + downstream)` 降序，同分按 nodeId 字典序，保证可复现。
4. `upstream` 组折叠：同一根因只留一行，写"挡了 N 个"；`folds[].blockedCount` 是它挡住的节点数。
5. `tone`：有 `human_gate|human_decision|failed` → `red`；只有 `blocked_external|quota|stalled` → `yellow`；仅 `running` → `gray`。
6. 面板由引擎从事件重算，agent 不得自报（沿用 §11.3）。
7. **等待时长的来源**：`apply()` 在节点状态每次变化时记 `node.since = entry.at`（journal 给每条事件补 `at`，所以真机一定有）；`panel` 用 `now - node.since` 算 `waitingMs`。纯函数测试里事件可以不带 `at`，此时 `since` 缺失，`waitingMs` 出 `null` 并排在组尾——**不许拿 `state.updatedAt` 或当前时间兜底**，那等于编造。

**20-Task 闭眼测试**：fixture 造 20 个 task 的 state，断言 `line` 文案、`folds` 折叠数量、`groups` 排序，以及"只有 G3 卡着，签了 4 个节点会起来"这条结论能从模型里读出来。

## 6. 文件归属（不重叠）

| 谁 | 文件 | 内容 |
|---|---|---|
| 开发 | `ds-bot/src/host/engine/core.js` | `apply()` 记 `node.since`（节点状态变更时刻，取自 `entry.at`） |
| 开发 | `ds-bot/src/host/engine/gates.js` | `revoke` 分支：条件、note 校验、`gate.reopened{reason:'revoked'}`、`staleDownstream` |
| 开发 | `ds-bot/src/host/engine/panel.js` | 新文件，纯函数，无 IO / 无 fs / 无时钟 |
| 开发 | `ds-bot/src/host/engine-adapter.js` | `onGoalControl` 增 revoke；gate 超时到期分支；§4 变更标记与合批；`view().panel` |
| 测试 | `ds-bot/test/engine/panel.test.js` | 面板纯函数：分组、排序、折叠、空预算、20-Task fixture |
| 测试 | `ds-bot/test/integration/gates-m2.test.js` | I6 撤销链路、I7 超时提醒（fake clock）、I8 签前变更标记 + 合批 |
| 测试 | `ds-bot/test/integration/chains.test.js` | 只加不删：I1 卡片新增字段、I3 "恰好一条通知" |
| 产品 | `docs/pipeline/TECHNICAL-DESIGN.md` | §5.1 补 `gate.reopened` 的 `reason: revoked`；新增 §8.7 撤销签字；§11.4 补字段与排序公式 |
| 产品 | `.dsh/pipeline/product-full.yaml` | 四个 gate 的 `rejectTargets` 与每条 `ask[].ifRejected` 复核（缺就不签得下手） |
| Chief | 分支、契约、评审、合并、真机 | —— |

红线（沿用 M1）：

1. adapter 只通过 `journal.commit` 写状态，绝不直接改 state。
2. hash 只在 `task.completed` 算；签/撤只由 core 比对，不算 hash。
3. 面板是投影，**不是**第二个真相源；`room.engine` 每次从 journal 重建。
4. 撤销不产生"删除事件"，只追加。

## 7. 客户端图形视图（未定，先不做）

`room.engine` 已经是完整投影，客户端只要读它就能画。本期只做**数据模型 + 文本首屏**（群里一条 5 行、以及 `view().panel`），图形工作流视图单独一期。等用户定。

## 8. 出口（四条，已满足）

- [x] **1. 四门禁可签 / 驳 / 回滚**：I1–I3 保持绿，新增 I6（撤销）绿。
- [x] **2. 面板**：20-Task fixture 断言 `line`、折叠、排序、`tone` 全过。
- [x] **3. 超时提醒与签前变更**：各有 fake-clock 用例，且「恰好一条通知」被断言。
- [x] **4. 四套全绿 + 真机跑一次**：隔离 `DSH_HOME` 里用 seed run 过 G1，签一次 → 撤销一次 → 下游 stale，事件与面板都从真 host 读出（不烧模型 token，见 §9）。

**第 4 条的口径**：撤销本身发**一条**通知；「重新打开的门禁卡」是**另一条**消息——真机上就是两条不同的东西，不是重复通知。前者说"你撤了签字、下游 N 个节点已作废"，后者是新的待签卡片（带新基线）。

**收口复跑**（`feat/m2-gates`）：`test:engine` 37/37、`test:integration` 25/25、`tools/selftest` 34 场景 + 5 条定义一致性、`smoke-pipeline` 25 节点 21 波 141 事件、`lint` 0 error、`coverage --check` 26/26。

这些数字只会增不会减，少了就是回归——所以它是有用的锚，不是装饰。

## 9. 真机验证记录（M2）

### 9.1 环境

- `DSH_HOME=/tmp/dsh-m1-home`，profile `m1`，插件软链到本仓库；端口 3096，用完已关闭。
- 全程不碰用户正在用的 DS Bot。

### 9.2 跑法

`engine-start` 起了一个两门禁的小 pipeline：G1 无上游、G2 `needs: [G1]`、`binds` 为空。不调模型、不烧 token——这一轮验的是门禁生命周期，不是 agent 产出。

### 9.3 事件序列（12 条）

```
run.started
→ node.activated(G1) → gate.opened(G1)
→ gate.signed(G1, by human) → node.completed(G1)
→ node.activated(G2) → gate.opened(G2)
→ gate.reopened(G1, reason revoked, note)
→ node.stale(G1, target G1) → node.stale(G2, target G1)
→ node.activated(G1) → gate.opened(G1)
```

历史 `gate.signed` 保留（事件只追加）；`run.json` 重算后 G1 是 open、G2 是 closed。

### 9.4 面板

| 时刻 | 首屏 |
|---|---|
| 起始 | 「等你处理 1」（G1） |
| 签完 | 「等你处理 1」（G2） |
| 撤销后 | 「等你处理 1 · 卡住 1」 |

撤销后 `folds = [{ root: 'G1', blockedCount: 1, items: ['G2'] }]`；五个组为空时是灰；`budget` 为 null，不出预算段。

### 9.5 敷衍理由被拒

撤销时 note 写「再改改」被拒，`gate.state` 与 `run.json` 均不动。

### 9.6 重启恢复

kill 进程后重起，引擎从磁盘恢复，门禁状态与重启前一致。

### 9.7 真机抓到、假 host 抓不到的四个问题

| # | 问题 | 为什么 CI 全绿还是漏了 |
|---|---|---|
| 1 | `rt.engineOf` 被 DS Bot 的 `local-agents` 覆盖 | 它也在 `rt` 上挂 `engineOf`，语义是「模型用哪个 CLI 引擎」，且**在我们之后 install**；同名不同义，覆盖后点签字报 `engine.onGoalControl is not a function`。假 host 里没有第二个安装者 |
| 2 | 被撤销波及的下游 gate 仍算「等你签」 | 面板显示「等你处理 2」，但 G2 签了也会被 core 拒——它等的是上游。根因是 gate 被 stale 时 `state` 没关回 `closed`；这种状态序列只在真机上产生 |
| 3 | `engine-host` 用 `?? 0` 把 6h 默认提醒关死 | 测试直接构造 adapter，从不走 host 的传参路径；真 host 里默认值被显式 `0` 覆盖，提醒永远不触发 |
| 4 | gate 关回 `closed` 后旧 deadline 残留（开发评审发现） | 重启后 `gateDeadlines` / `gateReminders` 还留着上一轮记录，重新 open 时要么立即触发、要么 6h 从旧时刻算起 |

### 9.8 结论

**每个里程碑必须有一次真机跑，否则不算完。** 理由就是上面三个事实：命名冲突、状态序列、默认值覆盖——它们都不是逻辑错误，而是**接线与形状错误**，只有在真实的模块装配顺序、真实的事件序列、真实的默认值链路上才会暴露。
