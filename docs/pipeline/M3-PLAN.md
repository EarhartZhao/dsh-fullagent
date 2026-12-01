# M3 计划：三层嵌套与沙箱

**目标**：角色 Agent → Task Agent（`manager` 模式）→ Worker 三层跑通；depth 3 的配额**各自计数**；worker 只写自己目录、不越权。

**前置**：M1/M2 已合入 `main`（`379045c`，44 提交，四套全绿）。

**拆成两段做**，不要混：

| 段 | 内容 | 出口 |
|---|---|---|
| **M3a** | 嵌套能力（三层跑通 + 配额 + 重建） | 三层 fixture 跑通、配额越限被拒、真机跑一次 |
| **M3b** | 沙箱（子目录 + 子策略 + 工具白名单） | worker 越权写被拦、`task_*` 在 worker 里不可用 |

M3a 不依赖 M3b：先让三层**能跑**，再让它**跑得安全**。

## 1. 派发路径（已拍板：**A**，2026-12-01）

| | A. 引擎派发（已拍板 2026-12-01） | B. 真嵌套（原设计 §12.3-1） |
|---|---|---|
| 派发者 | 引擎从**房间会话**调 `startTask`，父子关系只存在于 `events`（`task.spawned.parentTaskId`） | 放开 `bot-tasks.js` 守卫，Task Agent 从**自己的 task 会话**调 `startTask` |
| host 改动 | 0 处 | 至少 4 处（守卫、`callerScopeOf`、`rejectIfTask`、继承 room/workDir/permission） |
| depth 与配额 | 引擎一层算清 | host 与引擎各算一次，有双写风险 |
| 风险 | worker 是普通 task，M1/M2 的收报、重建、丢失检测全部复用 | DSH 任务系统里大量「扁平任务」假设，只有真机能验出来 |
| 代价 | Task Agent 拿不到 DSH 原生子任务 UX（用我们自己的 `worker_spawn` 工具） | 改动面大，且改的是 DS Bot 本体行为 |

**选 A**（2026-12-01 拍板）。理由不是省事，是 M2 已经证明这类 host 假设假 host 验不出来——四条真机 bug 全是「假 host 形状和真 host 不一样」。A 不新增第九条假设，B 会新增一大批。

选 B 的唯一理由是将来要 Task Agent 用 DSH 原生子任务界面；那时可以只把派发路径换掉，事件模型不用动（见 §3）。

## 2. 申请方式（决定）

Task Agent 不直接拥有 `startTask`。引擎在 **task 会话**里注册一个工具：

```js
worker_spawn({ title, brief })   // 只在这些会话里可见
  → 引擎校验 depth / workers.limit / 全局门
  → 追加 task.spawned{ parentTaskId, depth, taskId }
  → adapter 派发，workdir = <runDir>/<node>/workers/<taskId>/
  ← 超限返回结构化拒绝 { code, remaining, limit }，不建会话
```

配套 `worker_list()` 让 manager 看见自己还有几个在跑（只读投影，不是第二真相源）。

**红线**：`worker_spawn` 只存在于引擎 task 会话；Bot 自己的会话里仍然没有（沿用现有 guard 思路）。

## 3. 事件（不改事件表）

复用现有 kind，只加字段：

| kind | 新字段 |
|---|---|
| `task.spawned` | `parentTaskId`（顶层为 null）、`depth`、`mode` |
| `task.reported` | 不变（worker 与 Task 用同一张表） |
| `task.rebuilt` | `generation` 已有，父子都按它重建 |

**不新增任何 kind**——事件表是定稿的，M2 加 `gate.reopened{reason:'revoked'}` 已经是靠复用。选 B 时这张表也不用改，这正是 A→B 可切换的原因。

## 4. 配额三层各自计数（决定）

- 角色 Agent 同时持有 Task ≤ `tasksPerAgent`（默认 20 / 上限 30）
- 每个 Task 的 worker ≤ `workersPerTask`（默认 4 / 上限 8）
- 深度 ≤ `depth`（默认 3，可配到 4）
- 全局同时调模型的轮次 ≤ `globalRunning`（默认 8），超出排队不拒绝（`quota.blocked`）

**计数口径（M3a 定稿）**：

- **占额集合 = `queued | working | lost`**
- **任何 report 即释放**：`ready` / `failed` / `blocked` / `handback` / `attention` 一到，名额立刻还回去
- **`task.lost` 不减名额**，`task.rebuilt` 也不加——一进一出抵消，两边都不动

两条理由：

1. worker 的 report **就是它的终点**——不存在把 worker 变成 `done` 的事件，所以"报告即释放"；如果按"reported 占额度"字面执行，父任务会永远占满名额，一个 worker 都派不出去。
2. lost 的 worker **还等着重建**，此刻若减名额，父任务会在重建前多派一个，重建回来 `+1` 就超过 `workersPerTask`——上限会被自己的恢复机制击穿。

## 5. worker 的结果怎么回到 Task Agent（决定）

worker 完成 → `rt.onTaskEvent` → 引擎 `task.reported` → 引擎向 **Task Agent 的会话**投一条结构化摘要（≤100 词）：`{ taskId, kind, evidence 摘要, artifacts[], 下一步选项 }`。Task Agent 决定继续拆、汇总上报、还是把失败上报给角色 Agent。（这句只在**席位还活着**时成立，席位已结束的走下一条修正。）

**但席位会结束（M3a 真机修正）**：manager 拆完 worker 后回合结束，DS Bot 就把这个 task 结算掉了，那个会话不再是可唤醒的席位——`deliver` 投过去会落到群会话，节点永远等不到交付。所以：

- manager 有活跃 worker（`queued | working | lost`）时，回合结束**不产生** `task.reported`，报告只由「没有活跃 worker 的那一轮」产生；
- 最后一个 worker 报告后，引擎用**同一个引擎 taskId** 重新派一轮 manager（新宿主 task/session），brief 附上全部 worker 摘要，并写明「汇总成节点声明的 `outputs` 并结束回合」；
- 两个 worker 同时报告只续期一次；座位还活着时仍走 `deliver`，不续期；续期轮里又拆新 worker 就再等一轮。

**失败责任**沿用既有规则：worker 失败由派发它的 Task Agent 处置，超时由引擎杀；Task Agent 失败再上溯到角色 Agent。

## 6. 目录与沙箱

- M3a：`workdir = <runDir>/<node>/workers/<taskId>/`；**只靠产物端校验**（引擎只采信落在自己目录并登记到 `meta.json` 的工件）
- M3b：`openTaskPart` 传子目录 + per-task 权限预设 + 工具白名单（worker 不可用的工具：`task_*`、`group_goal`、`ask_user`、`show_browser`、`schedule_*`）

M3b 的判据是**能被拦下来**，不是「提示词让 agent 别这么做」——M2 的教训：软约束等于没有约束。

## 7. 文件归属

| 谁 | 文件 | 内容 |
|---|---|---|
| Chief | `docs/pipeline/M3-PLAN.md` | 本文件、契约、评审、合 main、真机 |
| 开发 | `ds-bot/src/host/engine/core.js` `quota.js` | `parentTaskId`/`depth` 记账、worker 配额与排队、worker 报告回传 effect |
| 开发 | `ds-bot/src/host/engine-adapter.js` | worker 派发、摘要回投、父子重建 |
| 开发 | `ds-bot/src/host/tools.js` | `worker_spawn` / `worker_list` 只在引擎 task 会话可见 |
| 测试 | `ds-bot/test/engine/` `test/integration/` | 三层 fixture、配额越限、worker 丢失重建、回投摘要 |
| 产品 | `docs/pipeline/TECHNICAL-DESIGN.md` | §4.1/§4.2/§12.3 按最终选择改写；M3-PLAN 出口 |

## 8. 出口（M3a）

1. **三层跑通**：角色 Task 拆 2 个 worker 并行 → 汇总 → 节点 passed，`snapshot == replay`。
2. **配额**：worker 超 `workersPerTask` 被拒且**不建会话**；`depth` 超限被拒；全局门排队不拒绝。
3. **重建**：worker 会话丢失 → `task.rebuilt`（generation+1），Task Agent 收到重派结果，不重复派单。
4. **真机跑一次三层**：隔离 `DSH_HOME`，不烧 token（worker 无 DoD、不调模型或用 mock）。
5. 四套全绿（engine / integration / selftest / lint）。

## 9. 已拍板

- 已定：worker 用工具申请、不直接给 `startTask`；事件只加字段；失败责任逐级上溯；M3a/M3b 分两段。
- **已拍板（2026-12-01）**：派发路径取 **A**（引擎派发，不动 `bot-tasks.js` 守卫）。B 只作为将来的备选；真要切，只换派发路径，事件模型不动。
