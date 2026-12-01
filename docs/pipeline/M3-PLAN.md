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

## 8. 出口（M3a，已满足）

- [x] **1. 三层跑通**：角色 Task 拆 2 个 worker 并行 → 汇总 → 节点 passed，`snapshot == replay`。
- [x] **2. 配额**：worker 超 `workersPerTask` 被拒且**不建会话**；`depth` 超限被拒；全局门排队不拒绝。
- [x] **3. 重建**：worker 会话丢失 → `task.rebuilt`（generation+1），Task Agent 收到重派结果，不重复派单。
- [x] **4. 真机跑一次三层**：隔离 `DSH_HOME`，不烧 token。**两条路径都验过**——座位还活着（`deliver`）与座位已结束（续期），见 §9。
- [x] **5. 四套全绿**（engine / integration / selftest / lint）。

> **收口复跑**（`feat/m3-nested`）：`test:engine` 43/43、`test:integration` 39/39、`tools/selftest` 34 场景 + 5 条定义一致性、`smoke-pipeline` 25 节点 21 波 141 事件、`lint` 0 error、`coverage --check` 26/26。

这些数字只会增不会减，少了就是回归——和 M2 一样，它是有用的锚，不是装饰。

## 9. 真机验证记录（M3a）

### 9.1 环境

- 隔离 `DSH_HOME=/tmp/dsh-m1-home`，profile `m1`，插件软链本仓库；端口 3096，用完已关闭。
- 不碰在用的 DS Bot。

### 9.2 pipeline

单节点 `S0-manager`：`mode: manager`、owner 产品、`outputs: [S0.md]`、无 DoD；`workersPerTask: 2`、`depth: 3`。

### 9.3 路径一：座位还活着（`deliver`）

10 条事件：

```
run.started → node.activated(S0-manager) → task.spawned(S0-manager#1, depth 1)
→ task.spawned(#w1, depth 2) → task.spawned(#w2, depth 2)
→ task.reported(#w1 ready) → task.reported(#w2 ready)
→ task.reported(S0-manager#1 ready) → artifact.registered(S0.md) → node.completed
```

worker 各自在 `workers/<taskId>/` 写了 `part-user.md`、`part-goal.md`；manager 汇总出 `S0.md`；节点 `passed`，面板显示「没有进行中的节点」。

### 9.4 路径二：座位已结束（续期）

manager 先结束回合（日志 `engine: manager S0-manager#1 waits for 2 worker(s): …`，manager 没有 `task.reported`）→ 两个 worker 回报 → 引擎续期：**同一引擎 taskId 的宿主任务从 `k_8c1534` 换成 `k_688984`** → 续期轮汇总出 `S0.md` → 之后 10 条事件与路径一的后半段相同 → 节点 `passed`。全程 manager 只有一条 `task.reported`。

### 9.5 真机抓到、CI 全绿也漏掉的三个问题

| # | 现象 | 为什么 CI 全绿还是漏 |
|---|---|---|
| 1 | manager brief 没有 `worker_spawn` 指令，模型只自己写文件 | brief 由引擎拼，测试只断言摘要投递，从不断言 brief 里有没有工具指令；fixture 里的 worker 是直接造的，不经过模型 |
| 2 | manager 回合结束被当成交付 → `ArtifactClosureBroken`（引擎没有"等 worker"这个状态） | fake host 的 `emitTask` 不会真的结束宿主 task，**"回合边界"在测试里不存在** |
| 3 | 续期后旧席位靠 `title` 兜底仍能反查回来 → 旧席位的迟到 `task.completed` 冒充新席位的交付 | 真 host 每条事件都带 `title`，两轮标题完全相同；假 host 的事件不带 `title`，也没有"被顶掉的旧席位还会发事件"这件事 |

### 9.6 顺带修掉的两处

- **没有文件夹的群能起引擎**：run 目录落进 DSH 数据目录，派单被宿主拒 → 改为 `engine-start` 直接拒绝并说明原因，`recoverEngines` 跳过这类群。
- **派单期间的日志噪音**：标题兜底在映射还没建立时误报「未知宿主任务」，两轮真机共刷 15 行 → 派单期间记 `dispatching`，该阶段不打这条日志；`retired` 那条保留（是真异常）。

## 10. 已拍板

- 已定：worker 用工具申请、不直接给 `startTask`；事件只加字段；失败责任逐级上溯；M3a/M3b 分两段。
- **已拍板（2026-12-01）**：派发路径取 **A**（引擎派发，不动 `bot-tasks.js` 守卫）。B 只作为将来的备选；真要切，只换派发路径，事件模型不动。

## 11. M3b

M3a（嵌套、配额、续期）已完成并合入 `main`；**沙箱是独立的 M3b**，计划见 [M3B-PLAN.md](M3B-PLAN.md)。

两段的出口不要混：M3a 的判据是"三层能跑"，M3b 的判据是"越权写真的被拒、越权工具拿不到"，后者在 `M3B-PLAN` §"判据"里。M3b 的出口清单等真机验证后再勾。
