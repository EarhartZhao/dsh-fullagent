# dsh-fullagent 技术设计 v1.1

**状态**：待拍板　**读者**：实现者、评审者
**上游**：[ARCHITECTURE.md](ARCHITECTURE.md)、[SDLC-阶段与门禁-产品定义-v1.md](SDLC-阶段与门禁-产品定义-v1.md)、[DoD二分与面板-产品定义-v1.md](DoD二分与面板-产品定义-v1.md)

**v1.1 修订依据**：可验证性评审（31 条规则 → ✅11 / ⚠️4 / ❌16）、host 对照核查（5 处漏点、驱动循环不可挂 turn 钩子）、DoD 与面板补丁（review 三校验、8 个 blockedReason、4 项 DoD 缺口）。

---

## 0. 一句话

**工作流是一个群；角色 Agent 只派活；每个任务由一个 Task Agent 自己带着干；状态只有一个写者，靠事件日志重算；进度靠事件泵推进，不靠轮询。**

---

## 1. 目标与非目标

### 1.1 目标

| # | 目标 | 验收方式 |
|---|---|---|
| G1 | 可动态加角色 Agent | 加一个角色不改代码，下个 Run 能派活 |
| G2 | 可建工作流 | 建群 + 定义，跑通一遍 |
| G3 | 任务对话由 Task Agent 拥有 | 人在群里补一句，落到该 Task Agent |
| G4 | 子 agent 并行、可再拆 | 同 Task 内 4 并行；M3 起嵌套三层 |
| G5 | 关键节点人签，签的是工件 hash | 工件改了旧签字自动失效（**用例 ⑮ 必须绿**） |
| G6 | 完成由引擎判，不认自述 | 无工件的"完成"被拒 |
| G7 | 单入口 | 用户不需要知道 run/节点/agent |
| G8 | 汇报不阻塞 | 通知发了不等回应，流程继续 |

### 1.2 非目标（v1）

- 多 Run 并行（**v1.1，见 M4**）
- 跨机分布式
- 让 agent 定义 DoD 或放行 gate
- 替代 DS-Bot 原生群目标（二选一，见 §12.1）
- 支持非 DSH runtime（core 不 import DSH 留口子）

---

## 2. 术语

| 术语 | 含义 | 代码名 |
|---|---|---|
| Conductor | 唯一入口，建 Run、播报、转干预 | `conductor` |
| 角色 Agent | 长驻角色，只判断不干活 | `agent` |
| Task Agent | 一任务一个，管对话与拆解 | `task` |
| Worker | 真正干活，可再拆 | `worker` |
| Run | 一次执行，一个群，一个目录 | `run` |
| 节点 | 工作流一步 | `node` |
| 门禁 | 必须人签的节点 | `node.kind = gate` |
| 工件 | 落盘产物 + sha256 | `artifact` |
| DoD | 机器可验的完成条件 | `dod` |
| 事件 | 只追加的事实 | `event` |
| 泵 | 消费 effects 的单飞循环 | `pump` |

**模式术语（v1.1 修正）**：Task Agent 有两种模式，必须写清，否则 M1 与最终形态会打架。

| 模式 | 谁干活 | 用在 |
|---|---|---|
| `manager` | 拆 worker，自己不写文件 | M3 起（嵌套可用后） |
| `worker` | 自己干活，不拆 | M1–M2（嵌套被 DSH 硬禁） |

---

## 3. 架构

```
用户 ──需求/干预──▶ Conductor ──▶ 引擎 ──派 Task──▶ 角色 Agent
  ▲                    │            │                   │
  └──汇报/门禁卡───────┘            │                   ▼
                                   │              Task Agent
                      Gate Service │                   │
                     Artifact Index│                   ▼
                                   └────────────  Worker ×N
                                              │
                                          runs/<runId>/
```

| 层 | 组件 | 能做 | 不能做 |
|---|---|---|---|
| 接入 | Conductor | 建 Run、播报、转事件 | 技术判断、拆任务、写代码 |
| 编排 | Engine | 图、状态、可流转集合、DoD、配额 | IO、LLM、UI、派单 |
| 编排 | Gate Service | 校验 hash、记录签字、通知 | 决定该不该批 |
| 编排 | Artifact Index | 路径、sha256、产出者 | 理解内容 |
| 编排 | **Pump** | 消费 effects、单飞、唤醒 | 判断语义 |
| 运行时 | 角色/Task/Worker | 拆解、执行、验收、上报 | 改状态、跳步、代签 |
| 产物 | runs/ | 工件事实 | —— |

**边界**：core 不认识 DSH，adapter 不认识流程语义。

---

## 4. 运行时

### 4.1 三层与两种模式

| 层 | 实例 | 职责 | 生命周期 |
|---|---|---|---|
| Manager | 角色 Agent | 接 Task、验收、决定流转 | 长驻，跨 Run 复用 |
| Task | Task Agent | `manager` 模式：管对话、验收（**P2 起模式只影响 brief 措辞，不再决定能否拆 worker**）；`worker` 模式：自己干 | 随节点建，随节点结束回收 |
| Executor | Worker | 干活 | 随拆解建，Task 结束回收 |

> **v1 现实（M3 起）**：DSH 层仍然硬拒 task 内开 task（`bot-tasks.js:357-358`），但**嵌套不由 host 承担**：worker 由**引擎从房间会话派发**，父子关系只存在于事件（`task.spawned.parentTaskId`）。节点 `mode` 字段仍是 `worker` / `manager`，不是两套代码。

**P2 起**：能否拆 worker 由节点 `kind === 'work'` 决定，`review` / `gate` 一律拒绝；`mode` 不再决定权限。代码里若还按 `mode === 'manager'` 判，就是旧口径。

### 4.2 配额

| 配额 | 默认 | 上限 | 范围 |
|---|---|---|---|
| 角色 Agent 同时持有 Task `T` | 20 | 30 | 每角色 |
| 每 Task 的 Worker `W` | 4 | 8 | 每 Task |
| 深度 `D` | **2**（P2 起） | 4 | 节点席位 1 → 子 agent 2 → 再拆拒；显式写 `depth: 3` 仍尊重 |
| 全局同时调模型的轮次 | `clamp(物理核数, 4, 16)`（本机 8） | —— | **host 级**，所有 run 共享；超出按申请时刻 FIFO 排队 |
| 每 Run token 预算 | 按项目定 | —— | 超支熔断（§4.6） |

**host 级全局门（M4 修掉）**：pipeline 里的 `globalRunning` 降级为「该 run 自己的上限」，实际生效 = `min(run 上限, host 上限)`；host 上限默认 `clamp(物理核数, 4, 16)`，可由 `engineHost` 的 options 覆盖。M3b 之前这个门是**每 run 各算一份**——两个房间各 8 就是实际 16，跟"全局 8"不是一回事。host 进程重启后计数归零，但必须从「各 run 当前在跑的任务数」重建初始值，否则重启瞬间就会超限。

**任务线（P1）**：宿主同时运行的**任务线**默认 **3** 条（`install({ maxLines })` 可覆盖）；**3 是并发任务线数，不是总任务数**。

- `run.started` 有可选 `line`（缺省 = runId）与 `ownerBot`（缺省 `null`）；旧 run 缺这两个字段时按 `line = runId` 解释。
- 超出时**排队不拒绝**：run 仍 `running`，节点停 pending，落 `quota.blocked{reason:'line-limit'}`；排队按 run `startedAt` FIFO；**不新增 run 状态、不新增事件 kind**。
- 线名额只在「本进程在驱动它」或「它有非门禁节点要席位」时持有；否则让位——这样停在门禁、没人驱动的旧线不会锁死宿主。

**子 agent 也占宿主名额（P2）**：key 是 `(runId, workerTaskId)`。

- 名额不够时**先落 `task.spawned`**（task `queued` + `blockedReason='quota'`）、再写一条 `quota.blocked{taskId, reason:'host-limit'}`，**只推迟建会话**；拿到名额写 `QUOTA_RELEASED{taskId}` 清标记。这样重启不丢活，且与节点排队语义一致。
- 归还路径六条：task report / `task.lost`（**丢失即重建时名额直接交接，不经过门**）/ 节点 stale / run 收尾 / `dispose()` / 重启 adopt。

**宿主配额的环境变量**：

| 变量 | 作用 | 取值顺序 / 非法值 |
|---|---|---|
| `DSH_BOT_ENGINE_RUNNING` | 宿主在跑 agent 会话上限 | `options.globalRunning` → 本变量 → `clamp(物理核数, 4, 16)`；`''` / 空白 / 非数字 / `0` / 负数 / `NaN` 一律回落默认，**绝不算成 0 或 NaN** |

**会话总数公式**（v1.1 修正：原文的 606/1626 只在特定假设下成立）：

```
N = R × (1 + T + T·W + T·W·C)      // C = 每个 worker 再拆几个，深度 4 才需要
depth 2: N = R × (1 + T)
depth 3: N = R × (1 + T + T·W)
```

| 假设 | 结果 |
|---|---|
| R=6, T=20, W=4, depth 3 | **606** |
| R=6, T=30, W=8, depth 3 | **1,626**（原文写"上限"，实为 depth-3 上限） |
| R=6, T=30, W=8, C=4, depth 4 | **7,386** |
| R=6, T=30, W=8, C=8, depth 4 | **13,146** |

**所以：**① 1626 必须标 depth-3；② R 是可变的（G1 支持动态加角色），公式不能写死 6；③ 全局门按"同时调模型的轮次"计，不按会话数——大部分会话在等事件，不占模型。

### 4.3 权限与沙箱

| 项 | 是否隔离 | 依据 |
|---|---|---|
| 嵌套 task | 硬拒 | `bot-tasks.js:357-358` |
| `task_*` 工具 | 硬拒 | `bot-tasks.js:1275` |
| `ask_user`/`show_view`/`browser_handoff`/`schedule` | 硬拒 | `tools.js:933/982/1366` |
| skill / MCP / packs | 全继承 | —— |
| shell / 文件工具 | 全继承 | —— |
| 权限预设 | 全继承 | `permissions.js:37-40` |
| 路径 | 仅显式传 workdir 时校验 | `bot-tasks.js:378-384` |

表中「嵌套 task 硬拒」仍是事实；**M3 起由引擎绕开**——worker 由房间会话派发，不需要 DSH 的嵌套能力（见 §12.6）。

**DSH 这一层实际提供了什么（已查证，不是假设）**：base 已装 `dsh-sandbox-local` + `dsh-sandbox-policy`（默认 mode `workspace-write`）+ `dsh-permission-presets`（`read-only` / `workspace-write` / `danger-full-access` 三档）。`dsh-fs-sandbox` 的语义是**写受限、读不受限**：`writeText`/`editText`/`patchText`/`deleteFile`/`moveFile` 被限制在 **session workspace 或平台临时目录**内，拒绝返回 `FS_SANDBOX_DENIED`；`dsh-bash-sandbox` 用同一套边界。

**结论**：M1–M2 里"只能缩小不能提权"确实是提示词自律；**M3b 起，引擎派发的任务会话是真 fence**（见 §4.5），而 Bot 自己的会话不受这套约束。

**分版策略（v1.1 消除矛盾）**：

| 版本 | 隔离手段 |
|---|---|
| **M1–M2** | 软隔离 + **产物端校验**：引擎只采信落在 `runs/<runId>/<node>/` 且登记到 `meta.json` 的工件；写到别处的产出不算数 |
| **M3** | M3a 嵌套走引擎派发；M3b 引擎任务强制 `workspace-write`，工具白名单兜底 |

注意 `workspace-write` 是**写**沙箱，读与 memory 仍共享。

**已知边界（不假装）**：只覆盖 fs 与 bash 两个族；读不受限（worker 能读 run 目录之外的文件，这是 DSH 的语义，不是漏洞）；若部署把后端换成 `fs-local`，preset 会「设置成功」但 fence 失效——所以**真机必须验「越权写真的被拒」，不能只看 preset 名**；而且验证**不能放在 `/tmp` 下**——那里是平台临时目录，本来就允许写，测出来的会是「临时目录可写」而不是 fence（M3b 第一次真机就踩了）。

### 4.4 会话与目录

- Task Agent：一个 Session + `runs/<runId>/<node>/`
- Worker：一个 Session + 子目录
- Session 丢失 ≠ 数据丢失：状态以事件为准（§5.4）

### 4.5 引擎任务的沙箱（M3b）

**引擎派发的每一个 task 会话（manager 与 worker）在 `startTask` 之后强制设 `workspace-write` preset，不管 Bot 或群本身配了什么**——包括 Bot 配了 `danger-full-access` 的情况。要放宽必须在 pipeline 节点上显式写 `sandbox: danger-full-access`，并且放行要留痕（日志或事件里有理由），不能默默继承。

1. **workspace 根 = 任务目录**：manager = `<runDir>/<node>/`，worker = `<runDir>/<node>/workers/<taskId>/`。于是 worker 写 `<node>/S0.md` 被 DSH 拒，manager 写它正常（它是汇总者）。M3a 真机上 worker 写 `workers/<taskId>/` 成功而宿主 cwd 是 harness 目录，这是「按 session workspace 生效」的旁证；**越权写被拒要到 M3b 真机才验**（见 §4.3 已知边界）。
2. **为什么不做"路径字符串检查"**：那是提示词自律的另一种形态，模型换个写法就绕过去了。DSH 的 fence 在工具层统一生效，fs 与 bash 两个族同一套 policy。
3. **工具白名单**：引擎任务会话统一拒 `task_*`、`group_goal`、`ask_user`、`show_view`、`browser_handoff`、`schedule_*`、`request_secret`；worker 额外不挂 `worker_spawn` / `worker_list`（manager 仍有）。Bot 自己的会话不受这条影响。
4. **拒绝之后**：返回 DSH 原生的 `FS_SANDBOX_DENIED`，**不包装成"提示"**；worker 因此失败 → `task.reported{failed}`，由 Task Agent 处置，不自动重试同一个越权动作。引擎**不许**把它当"环境问题"忽略——它就是失败。

### 4.6 token 预算与熔断（M4）

- **数据源**：宿主 `session/event` 事件流里 `assistant/message` / `assistant/attempt` 的 `data.usage`，按**与 `dsh-token-meter` 同一口径**折叠——槽位 = `turn+step`，同槽重复样本**替换不累加**，`llm/retry-started` 清掉该槽；只累加本 run 各席位的会话。**只信宿主，不信 agent 自述**；没有样本的席位算未知，不设 `state.budget`、面板不出预算段，**不编数字**。
- **为什么不用 `sessionProjections`**：`sessionProjections.snapshot()` 与 `tokenMeter.measure()` 对一个引擎任务会话只看到建会话前缀（实测 `seq=8`），读到 0；而这条事件流在 `turn/end` **之前**就能收到带 `usage` 的样本（实测 `seq=19/27/35`，`turn/end` 在 `seq=38`）。
- **limit**：pipeline 的 `budget.tokens`；没配就不限。
- **80%**：发一条非阻塞汇报，**只发一次**（按 `used` 单调递增判）。
- **100%**：`pause(state)` + `attention.raised{reason:'budget', options:['raise the budget','stop the run']}`，由人决定加预算还是停；已暂停后不重复抛。
- **面板**：`panel.head.budget` 填真实比例；为 `null` 时不显示预算段。

#### 「加预算」的语义（已拍板：字面翻倍）

对 `reason === 'budget'` 的 attention，答复该问题自己的选项 `raise the budget` 时：

- `limit = 旧 limit × 2`，**自动 resume**；
- 清掉「已熔断过」的标记，使新 limit 到 100% 时**还会再抛**一条新的 budget attention（问题 id 每次不同）；
- 记审计事件 `budget.raised`；
- `apply` 时**同时**更新 `state.budget.limit` 与 `state.pipeline.budget.tokens`——只改前者的话下一轮阈值判断仍按旧值，等于没加；
- 事件顺序：`attention.answered → budget.raised → run.resumed`。

**结构化拒绝**（**不写任何事件**，问题保持未答复、可再来一次）：不是 `paused`、该问题已答复过（幂等，不重复翻倍）、答复不是该问题的选项、没有 `limit`。

**`stop the run`**：只记录答复，**不恢复、不改 limit**。

**字面翻倍的已知代价（真机实测，不美化）**：「翻倍」按**旧 limit** 翻，而暂停那一刻还有回合在跑、还会继续花钱，所以恢复时 `used` 可能已经远超翻倍后的 limit，于是**立刻再抛一条**，需要连点几次才能继续。实测一例：`limit = 20000`，暂停时 `used = 36341`；翻到 40000 后 `used` 涨到 `111480`，连点 4 次（20000 → 40000 → 80000 → 160000 → 320000）才真正跑起来。这是**字面翻倍的已知代价**（已确认按字面翻倍），不是缺陷；想少点几次就把 limit 设宽些。

**熔断精度与固有过冲（如实记录）**：

- 按宿主事件流的真实用量累加，熔断**能停调度，不能停已经派发出去的回合**；
- 因此实际用量可能超过 limit，超出量级是「**每个在跑席位各自再跑完一轮**」，与在跑席位数量相关；
- 真机实测一例：`limit = 45000`，在 `150034` 时暂停，最终 `343509`（**763%**）——原因是暂停那一刻还有回合在跑、样本陆续到达；
- 所以 token 预算的定位是**成本熔断阀**，不是**精确配额**；要更紧就把 limit 设在预期花费的下方。

### 4.7 席位的上下文与记忆（P5）

**席位只拿 brief，不继承构建方的任何上下文——包括记忆。** 角色 agent 在**自己的聊天里**有记忆，那是它自己的对话；它派出去的席位不带走。

**判据**：`rt.isEngineSeat(id)`——**创建时标记 `memoryless` 优先，dispatch 映射兜底**。标记持久化在 `bot.tasks[]`，重建索引（`indexSessions`）**必须带上**——漏了这一步，重启窗口里席位就会重新长出记忆。

**席位不注入任何记忆**：

- 系统提示的记忆段为空；
- `agent/pre-step` 不产生群记忆快照、变更播报、召回；
- 不挂 `bot_recall` / `bot_remember` / `bot_forget`；
- 不挂 `read_group_chat`（`read_own_chat` 保留——那是它自己的对话历史）。

**两道防线**：

1. **不挂载**是主防线；
2. **工具本体 execute 里用同一判据守卫**是第二道——实测过：标记丢了、工具挂上了，就能从席位里读出房间内容。

**不许一刀切**：角色 agent 自己的聊天与后台任务**仍然有记忆**。

**`parts.js` fork 分支的边界**：它服务的是「Bot 自己在默认目录起的后台任务」；引擎席位**永远传节点目录、不走这个分支**。不要在不先决定这条边界的前提下把 fork 改成新会话——那会同时改掉非席位后台任务的语义。

**验证方法的教训**：问模型「你有没有某能力」，得到的是它对问题的**模仿**（它会顺着你的问法编）。必须让它**真调用一次**看结果——P5 用例就是这么写的。

---

## 5. 状态（事件溯源）

### 5.1 事件表（v1 全集，命名定稿）

**命名以本文档为准，测试代码按此改（字符串常量，改动很小）。**

| kind | 写入方 | 说明 |
|---|---|---|
| `run.started` | conductor | 建 Run |
| `run.paused` / `run.resumed` | conductor | 暂停/恢复 |
| `run.completed` / `run.failed` | engine | 终态 |
| `node.activated` | engine | 可派发 |
| `node.completed` | engine | DoD 全过 |
| `node.rejected` | engine | 非法上报（如 gate 被 pass），带 reason |
| `node.stale` | engine | 上游变更 |
| `task.spawned` | engine | 建 Task Agent |
| `task.reported` | task | 带 kind / evidence / attention |
| `task.lost` | adapter | 会话消失 |
| `task.rebuilt` | engine | 重建动作（generation+1） |
| `artifact.registered` | adapter | 工件 + sha256 |
| `artifact.changed` | adapter | hash 变化 |
| `gate.opened` | gate service | 待签 |
| `gate.signed` | gate service | 签字 + bound |
| `gate.rejected` | gate service | 驳回 + target + reason.code |
| `gate.reopened` | gate service | hash 失配；**撤销签字也走此 kind**（`reason: 'revoked'`，payload 带 `by`/`note`/`at`），不新增事件 |
| `peer.message` | engine | 横向对话 |
| `peer.rejected` | engine | 横向对话被拒（pair / root / hop / task 超预算、环、路径非法、目标无席位），带 `reason`；同时升级给双方角色 Agent |
| `peer.closed` | engine | 对话结束（预算/达成） |
| `quota.blocked` / `quota.released` | engine | 排队 |
| `attention.raised` | task | 结构化提问 |
| `attention.answered` | conductor | 人已答复 |
| `budget.raised` | conductor | 「加预算」生效：`{ attentionId, nodeId, from, to, at }`；fold 时同时把 `state.budget.limit` 与 `state.pipeline.budget.tokens` 换成 `to`。与 `attention.answered`、`run.resumed` 按此顺序连续落盘 |

`peer.rejected` 从 **M4 起才真正落盘**：此前 `dialog.js` 已经在发这个事件，但 `events.js` 的枚举里缺常量，落盘的 `kind` 是 `undefined`（碰巧还能命中折叠）。补常量是修 bug，不是新增事件。

### 5.2 单写者

**引擎是 `run.json` 的唯一写者**；agent 只能 `append(event)`，读只读 snapshot。

依据：20 并发在"读-改-写"实现下实测丢 19 条（`seq 2 !== 21`），预算被击穿（收 20 条、上限 6）。

### 5.3 三条红线

1. `snapshot(events) == replay(events)`，任何时刻成立
2. `append` 的「查重 → 查预算 → 分配 seq → 落盘」必须在**不可 await 的临界区**（用 `appendFileSync`）；一旦 `await` 再改内存就复刻丢更新
3. 事件 id 去重也在同一临界区内，不能先查后写

派生字段只能来自事件 payload，不能用派生时的 wall clock 或 session 句柄。

### 5.4 重建

1. adapter 检测 session 不存在 → `task.lost`
2. 引擎发 `task.rebuilt`（`generation + 1`）
3. adapter 起新 Session
4. **补投未送达的 inbox**——只投未送达

**顺序必须是「先起会话、再补投」**（v1.1 修正，原文未定）。反过来的话，会话起不来时消息已被标记送达，永久丢失。

**两条红线**：

- 重复重建若重投已送达消息，人补的"改成 X"会执行两遍
- `task.rebuilt` **不动 workers 配额**（否则反复 rebuild 可反复拿 worker）

---

## 6. 引擎 core

### 6.1 边界（硬要求，由用例 X1 静态扫描保证）

`src/host/engine/core.js`：

- 不 import `@deepseek-ai/*`
- 不直接调 `Date.now()` / `randomUUID()`
- 不读文件

`now` / `ids` / `journal` 注入。core 只返回 **effects**，adapter 执行。

理由：20 并发只有在脱离 LLM 会话时才是确定性的。

### 6.2 API（纯函数，形态定稿）

```js
parse(def)                                  // 定义 → 图；环/悬空 needs/同 owner 无祖先/DoD 未注册 → 抛错
start(def, {now, id, policyVersion})        // → events[]
ready(snapshot)                             // → nodeId[]
activate(snapshot, nodeId)                  // → events[]
report(snapshot, {nodeId, taskId, kind, evidence, artifacts, review, attention})
  // kind: ready | blocked | failed | handback | attention
  // review: {checklist:[{id, status, evidence}]}   // kind=review 节点的产物，结构化 YAML
  // 一次 report 必须同时覆盖：DoD(machine+forbidden) · 工件闭合(outputs == artifacts) · review 三校验
  // → events[] | error
sign(snapshot, {gateId, decision, note, rejectTarget, reasonCode, bound}) // core 只比对 hash
rebuild(snapshot, {taskId})                 // → events[] + redeliver[]
peer(snapshot, {from, to, path, text})      // → events[] | BudgetExceeded
snapshot(events)                            // → state
replay(events)                              // 与 snapshot 必须等价
```

**形态定稿**：全部纯函数，入参 snapshot + 输入，出参 events。测试里的"有状态对象"版本要改。

### 6.3 effects

```js
{ dispatch:[{taskId, node, agentId, mode}],
  notify:[{to:'user', level, text}],
  openGate:[{gateId, ask, binds, ifRejected}],
  enqueue:[{nodeId, reason}],
  redeliver:[{taskId, messages}],
  killSession:[{taskId}] }
```

### 6.4 错误模型

| 错误 | 触发 | 处理 |
|---|---|---|
| `GateNotSignable` | agent 试图 pass gate | 拒 + `node.rejected` |
| `IllegalTransition` | 目标不在可流转集合 | 拒 + 返回可选集合 |
| `DoDNotMet` | 机器校验不过 | 拒 + 缺哪项 |
| `DoDUnregistered` | `dod.machine` 的 id 不在注册表 | **定义错误**，拒绝启动 |
| `DoDScriptMissing` | 注册表指向的脚本 ENOENT | 判**失败**，绝不当通过 |
| `ForbiddenUnregistered` | `dod.forbidden` 的规则不在注册表 | **定义错误**，拒绝启动 |
| `ArtifactClosureBroken` | `outputs` ≠ `meta.json.artifacts` | 拒 |
| `ForbiddenHit` | 命中 `dod.forbidden` | 拒 + 命中项 |
| `BudgetExceeded` | 对话/配额/token | 升级给角色 Agent |
| `StaleArtifact` | 签字绑定 hash 变了 | gate 回 open，下游 stale |

---

## 7. 工作流定义

### 7.1 形态

YAML 落在 `<projectRoot>/.dsh/pipeline/<name>.yaml`，随代码进 git。

```yaml
pipeline: product-full
version: 1
quota: { tasksPerAgent: 20, workersPerTask: 4, depth: 3 }
gates: [G1, G2G3, G6, G7]
dodRegistry:                       # v1.1 新增：DoD 条目必须注册
  check-acceptance:
    cmd: "node tools/check-acceptance.mjs {artifact}"
    expectExit: 0
    timeoutMs: 60000
    onFail: "验收条目缺失或不可解析"
forbiddenRegistry:                # 负面规则同样必须注册
  no-secret:            { scan: "diff", pattern: "secret|token|api[_-]?key", onHit: "block" }
  no-new-high-risk-dep: { scan: "package", onHit: "block" }
  no-lockfile-change:   { scan: "diff", pattern: "package-lock\.json|pnpm-lock\.yaml", onHit: "block" }
  no-upstream-mutation: { scan: "artifact-hash", against: "signed", onHit: "block" }
  no-write-outside-node:{ scan: "paths", root: "runs/<runId>/<node>", onHit: "block" }
nodes:
  - id: S1-product
    owner: 产品
    needs: [S0-intake]
    mode: worker                   # M1-M2；M3 起可改 manager
    outputs: [prd.md, acceptance.yaml, scope.md]
    dod:
      machine: [check-acceptance, file:prd.md]
      forbidden:
        - rule: no-secret
        - rule: no-new-high-risk-dep
    policyVersion: 1               # DoD 版本化，run 创建时快照
  - id: S1-review-test
    owner: 测试
    needs: [S1-product]
    kind: review
    checklistFrom: pipeline        # 清单由定义给，不由 agent 想
    checklist: [acceptance-parseable, error-states-covered, permission-defined]
    outputs: [reviews/S1-testable.yaml]   # 结构化：{checklist:[{id,status,evidence}]}
  - id: S1-gate
    kind: gate
    needs: [S1-product, S1-review-test]
    approver: human
    binds: [prd.md, acceptance.yaml]
    rejectTargets: [S0-intake, S1-product]
    ask:
      - q: 范围对不对
      - q: 验收覆盖够不够
      - q: 明确不做什么
        ifRejected: "不签 = S1 之后全部返工，已投入的 S2 设计作废"   # v1.1 必填
```

### 7.2 节点 kind

| kind | owner | 产出 | agent 能否 pass | 用途 |
|---|---|---|---|---|
| `work` | 有 | 是 | 能（DoD 全过） | 正常步骤 |
| `review` | 有 | 是 | 能（三校验全过） | 预审，给 gate 供证据 |
| `gate` | **无** | 否 | **永远不能** | 人签 |

### 7.3 DoD（v1.1 补四项）

**只有机器可验一类**，三类分流：能写成返回 0/1 的命令或 schema → `dod.machine`；机器验不了但决定投钱/上线 → `gate.ask`；都不是 → 删掉。

| # | 补充 | 规则 |
|---|---|---|
| 1 | **DoD 注册表** | `dod.machine` 的条目必须在 `dodRegistry` 里注册（cmd + expectExit + timeout + onFail）。只写名字没实现 = **定义错误**，拒绝启动，不许静默跳过 |
| 2 | **负面清单 + 独立注册表** | `dod.forbidden` 的规则同样要注册（`forbiddenRegistry`），未注册 = 定义错误。内置五条：`no-secret`、`no-new-high-risk-dep`、`no-lockfile-change`、`no-upstream-mutation`、`no-write-outside-node`。**所有 work 节点默认挂 `no-upstream-mutation`**（防止改了已签字工件、签字记录还绑着旧版） |
| 3 | **工件闭合** | `outputs` 必须与 `meta.json.artifacts` **完全相等**；多出未登记工件即失败（防"隐藏工件"绕开 DoD） |
| 4 | **DoD 版本化** | DoD 与阈值进 `policyVersion`，run 创建时快照；改 DoD 不追改在跑的 run。`run.json` **现在就要留字段**，后加会动所有 payload |
| 5 | **脚本缺失即失败** | `dodRegistry` 指向的脚本不存在（ENOENT）判**失败**，不是通过。否则开工第一天所有 DoD 都是绿的，比没写更危险 |

### 7.4 review 节点三校验（v1.1 新增）

缺一条即失败：

| # | 校验 | 规则 |
|---|---|---|
| ① | **清单闭合** | checklist 由 pipeline 定义提供（`checklistFrom: pipeline`），agent 逐项给结论；少一项失败，不许出整体性结论 |
| ② | **证据必填** | `pass` 必须带 `file:line` 或「命令 + exit code」；无证据的 pass 一律判失败 |
| ③ | **独立性** | reviewer ≠ 被审节点 owner；**开了 `review.selfReview` 且 owner 相同时允许自审**（见下「角色自审」） |

**`review.passed` 只表示"清单跑完了"，不表示"没问题"。** 所以 fail 处置写死：

- 第 1 轮 fail → 被审节点 `changes_requested`，自动返工
- **连续 2 轮 fail → 升级为 `gate.ask`**，交给人裁

不写这条，两个 agent 会互相踢到天亮。

#### 角色自审（P3）

**定义层**（pipeline 级）：

```yaml
review:
  selfReview: false     # 缺省 false；旧定义行为一字不变
  sampleSize: 3         # 缺省 3；这是下限，不是上限
```

**什么叫自审**：`pipeline.review.selfReview === true` **且** 评审节点与被评审节点 **owner 相同**。开了开关但换了人 → **不算自审**，不要求抽样、不打自审标记（换人审本来就有对抗性）。

**required 公式（写清算术）**：

```
required = min(清单条数, max(3, sampleSize, ceil(清单条数 × 20%)))
```

`min(清单条数, …)` 不能省：清单只有 1–2 条时要求抽 3 条，按 id 去重**根本抽不出来**，会把评审锁死。验算：

| 清单条数 | sampleSize | required |
|---|---|---|
| 1 | 3 | 1 |
| 2 | 3 | 2 |
| 3 | 3 | 3 |
| 10 | 1 | 3 |
| 20 | 3 | 4 |
| 20 | 6 | 6 |

**`sampled` 形状**：`{ id, artifact, evidence }` 三键齐全；`id` 必须**逐字命中**该评审 checklist 的一条（否则拒绝）；按 id 去重；section 解析**位置无关**——遇到下一个顶级键即停，与 checklist 同一规则。

**拒绝**：`ReviewSampleMissing`，details 分三种：

| 情况 | details |
|---|---|
| 条数不够 | `{ required, got, missing }`，`missing` 是**全部没抽到的** checklist id |
| id 不在清单 | `{ id, allowed }` |
| 条目缺键或 evidence 不合格 | `{ index, field }` |

失败**不写任何事件**。

**机器校验不放松**：DoD / forbidden / 工件闭合 / hash / checklist 全部照旧；抽样是**额外门槛**，不是替代。

**门禁留痕**：`gate.signed` 带 `selfReview: [{ nodeId, sampled }]`；**未签字的卡片上就有**（人签字那一刻要能看出这是自审）；`view().gates[].decision.selfReview` 同名。**事件 kind 集合不变。**

**recheck 兼容**：`ReviewSampleMissing` 进 recheck / harvest 的 expected 表——是**结构化拒绝**而不是抛异常，人补抽样后 recheck 即可，不必 rework 整条链。

**两条设计约束（实现修过的真缺口，不是流水账）**：

- `state.nodes` 的快照**必须携带 `reviewOf`**（此前只在冻结定义里有），否则自审判据永远判不出来；
- 评审 YAML 的 section 解析**必须位置无关**（遇下一个顶级键即停），否则模型在 `sampled` 后面多写一个 `findings:` 段就把解析带偏。

### 7.5 可流转集合

```
可流转集合 = 出边 ∪ 回退白名单
```

Task Agent 从中选一个并给理由，引擎校验后落盘。跳步、越级、凭空新增节点一律非法（用例 ⑧⑱）。

### 7.6 四个硬门禁

| 门禁 | 位置 | 判据 |
|---|---|---|
| G1 | PRD 之后 | 范围 + 对外承诺 |
| G2+G3 | 设计+契约之后（合并） | 不可逆 + 定义实现范围 |
| G6 | 验证之后 | 缺陷可接受度只能人判 |
| G7 | 发布之前 | 不可逆 + 对外 |

**G5 降为可选、默认关**：回滚一次 merge 便宜，不满足"不可逆"；代码质量靠评审 + CI。

---

## 8. 门禁

### 8.1 签字与 hash

1. gate 变 open（needs 全过）
2. Gate Service 对 `binds` 每个文件算 sha256
3. 人签：`{by, at, note, bound:[{path, sha256}]}`；本次签字涉及的评审里有自审时，附 `selfReview: [{nodeId, sampled}]`（§7.4）
4. 之后再进此 gate 或过门时重算；**hash 不一致 → gate 回 open，下游 stale**
5. **被 stale 波及的下游 gate 不算「待签」。** 只有**签名失效**（hash 变）或**被撤销**（§8.7）的门禁自己回 `open`、可重签；作为下游被波及的 gate 一律回 `closed` 并清 `openedAt`——它等的是上游，不是人。否则撤销 G1 之后 G2 也会被算成"等你签"，面板显示「等你处理 2」（M2 真机抓到）。

core 只比对，不计算。

### 8.2 驳回

- 只能从 `rejectTargets` 选
- 目标及传递后代 → stale，清 decision
- **必须带 `reason.code` + 指向具体条目**（v1.1 新增，见 §8.5）
- "再改改"等于没驳回，拒收
- 驳回造成的 stale 同样适用 §8.1 第 5 条：被波及的下游 gate 回 `closed`，要等上游重跑并再次激活才会重新 `open`

### 8.3 gate 拒绝机器上报

`task.reported` / `node.updated` 打到 gate 节点上必须被拒，留 `node.rejected` 审计，状态不动（用例 ⑩㉔）。

### 8.4 等待期间工件变更

| 情况 | 处理 |
|---|---|
| 签之前被改 | 卡片置 `changed: true`，对应工件 `bound[].changed: true`，文案加"工件已变更，请重新确认"；用户**仍可签**，签的是**当前** hash（core 比对，卡片不算 hash） |
| 签之后被改 | gate 回 open，通知签字人"你签的那版被改了" + diff 摘要，下游 stale，**恰好一条**通知 |

**基线是 `gate.opened` 时的 `baseline`，不是卡片渲染时的当前 hash**——否则永远判定"没变"。
**合批**：同一 gate 连续变更只发一条通知（记 `lastNotifiedHash`），不逐次弹窗。不允许静默沿用旧签字。

### 8.5 `gate.ask` 必填「不批准的后果」（v1.1 新增）

人不知道后果就没法签，只会点"通过"——这是门禁退化成盲批的最短路径，比多加几道门禁重要。

`ask[].ifRejected` 必填，一句话说清"不签会怎样"（返工到哪、作废什么、延误多少）。

### 8.6 驳回理由码 `reason.code`

| code | 用在哪 |
|---|---|
| `scope` | 范围不对 |
| `acceptance-missing` | 验收缺项 |
| `design-conflict` | 设计与需求冲突 |
| `contract-break` | 契约破坏性变更 |
| `quality` | 质量不达标 |
| `risk` | 风险不可接受 |
| `wrong-target` | 选错了打回对象 |

自由文本是**补充**，不是替代。

### 8.7 撤销签字（回滚，M2 新增）

**不新增事件 kind**，复用 `gate.reopened` 并带 `reason: 'revoked'`：

```json
{ "kind": "gate.reopened", "gateId": "G1", "reason": "revoked", "by": "human", "note": "…", "at": "…" }
```

1. **只能撤已签的 gate**（`gate.state === 'signed'`）；open 的 gate 没有签字可撤，抛 `IllegalTransition`，状态不动。
2. `note` **必填**，沿用驳回的 `WEAK_NOTE` 拒收规则——撤销和驳回一样是重大动作，必须留原因。
3. 撤销后：gate 回 `open`，`gate.decision` 置空，gate 节点及其**全部后代** stale（复用 `staleDownstream`），由 pump 重新派发。
4. 通知**一次**，带被置为 stale 的节点数，不逐节点刷屏。
5. 历史 `gate.signed` 事件**不删除**（事件溯源天然保留），`run.json` 重算后 gate 是 open。

入口：`onGoalControl({ action: 'revoke' | 'gate-revoke', gateId, note })`。

### 8.8 门禁超时提醒（M2 新增）

- `gateTimeoutMs` 默认 **6h**，设 `0` 关闭。
- `gate.opened` 到点提醒**一次**：含 gateId、已等多久、`ask` 条数、**被它挡住的节点数**。
- 只提醒一次，不翻倍轰炸；签 / 驳 / 撤后清除该 gate 的提醒状态。
- gate 一旦被 stale / `closed`，超时提醒**随之作废**——不给一个签不了的 gate 排提醒。
- 到期处理进 pump 的 `timer` 分支——M1 里 gate 到点没有分支，等于静默丢弃。

---

## 9. 横向对话

### 9.1 消息与因果链

Task Agent 之间必须经引擎中转（限流、审计、防死循环）。

`path` 语义定稿：**task id 链**（不是消息 id）。

- `path[0]` = 发起协商的 task
- 逐段边必须在日志里**真实存在**
- `path.at(-1) === from`
- **只有 `to ∈ path` 才算环**；reply 不参与环判定

> 只校验 `to ∈ path` 等于信任调用方，伪造一条短 path 就能绕开环检测；必须同时校验真实边链。

### 9.2 预算

| 预算 | 默认 | 超限 |
|---|---|---|
| 单链最大轮数（root 链） | 6 | 升级角色 Agent |
| 每对 Task 每日消息 | 20 | 拒绝，提示走角色 Agent |
| 单次跨跳（hop） | 8 | 同上 |
| 每 Task 每日对话总数 | 60 | 同上 |

以上是 `dialog.js` 里 `peer()` 的**已实现默认值**（pair 20 / root 6 / hop 8 / task 60）。

M4 起补上入口（`peer_send`，挂在**每个**引擎席位：node / worker / manager）：

- **参数** `{ to, text, path, kind? }`：`to` 是目标引擎 task id；`path` 是因果链（最旧在前，最后一个是自己）；`kind` 可选——`path` 只有 1 个 id 默认 `request`，否则 `reply`。
- **投递**由**引擎中转**，不直连对方会话：接受时落一条 `peer.message`（审计），再投一次到目标席位；投递失败只记日志、不回滚事件（消息已入账）。
- **拒绝码**：`pair-limit` / `root-limit` / `hop-limit` / `task-limit` / `cycle` / `path-invalid` / `unknown-task` / `no-session`。返回 `{ ok:false, code, error:'PEER_REJECTED', reason, message }`，**不投递**，并落一条 `peer.rejected`。
- **防环在工具入口判**：`path` 里重复出现同一个 task id → `cycle`。`core.peer()` 本身仍允许链来回走（契约用例依赖它），不要在 core 里加严。
- **升级**：`state.escalations` **每条链一条**，同时含发起方 `owner` 与目标方 `toOwner`；房间再发**一条**非阻塞通知（按"新升级出现"判，只发一次）。
- 目标 task 存在但本进程没有它的席位 → `no-session` 拒绝并升级，不许静默丢。

**是否允许横向对话由 `dialog.peerToPeer` 控制，缺省关**（§9.4）；关时 `peer_send` 直接返回 `peer-to-peer-disabled`，不投递。

#### 投递方式（真机修正）

- **目标回合正在跑** → 用 `steer: true`（DSH 专门用来切进正在跑的回合的那一门），消息落在**当轮**里。
- **目标空闲** → 仍用 follow-up（下一回合注入）。

**为什么不能只用 follow-up**：任务席位往往一轮就答完并结算，下一回合那条消息会被 DSH 的 inbox splice 丢掉——**目标从头到尾没收到**。真机证据：B 的 turn 2 里 `agent/inbox/spliced` 把队列里那 1 条 `removedCount: 1` 掉，第二回合 22ms 就结束，消息从未被读到。

审计与口径不变：先落 `peer.message` 再投一次；投递失败只记日志、不回滚事件。

**真机验证口径**：验证「收到了」必须看**目标会话里那条 `user/message`**——真机上它夹在 `turn/start`（seq 6）与 `turn/end`（seq 46）之间、seq 27，当轮推理直接引用了口令。**不能只看产物内容**：产物可能是 agent 自己从 `events.jsonl` 抄的，第一次真机验证就踩过这个坑——brief 把口令写在公共位置，B 去读 `events.jsonl` 后写进产物，`b2.md` 里虽然有话，却不是投递来的。

### 9.3 升级

`BudgetExceeded` 是信号不是错误：两个 Task 谈不拢 → 角色 Agent 裁决 → 裁不了上 Conductor → 再上人（走 §11）。

---

### 9.4 角色边界：Task 间对话默认关（P6）

`dialog.peerToPeer` 缺省 **false**；非 boolean 是定义错误 `IllegalGraph{field:'peerToPeer', value}`（**不带 `dialog.` 前缀**，便于人按字段名直接找）。

- 默认拒绝：`reason:'peer-to-peer-disabled'`，落 `peer.rejected`，**不落 `peer.message`、不投递、不计 `dialogs`**；升级照旧走 §9.3。
- 派单 brief 里写明「本 run 禁用横向对话，去报告给你的任务线」——否则 agent 会反复尝试发消息。

**破坏性变更**：`peer_send` 从默认可用变成默认拒绝，**正在跑的旧 run 也受影响**（冻结定义没有该字段 = 关）。要恢复必须在定义里显式写 `dialog.peerToPeer: true`。见 §21。



## 10. 失败、恢复与责任

### 10.1 责任阶梯

| 谁失败 | 谁处置 | 手段 |
|---|---|---|
| Worker | Task Agent | 重试 → 换拆法 → 上报 |
| Task Agent | 角色 Agent | 重建 → 重派 → 换角色 → 上报 |
| 角色 Agent | Conductor | 上报人 |

引擎只管配额和超时。

### 10.2 重试

- 同一步骤最多 3 次，退避 30s / 2min / 10min
- 3 次失败 → 换拆法（新 Task Agent）
- 再失败 → 上报，附三次错误摘要（不是日志）

### 10.3 卡死与丢失

| 现象 | 判定 | 动作 |
|---|---|---|
| session 不存在 | `task.lost` | 重建 |
| 有 session 但 N 分钟无事件 | 卡死 | 上报 + 面板转红 |
| 正在跑长命令 | 正常 | 不打扰 |

后台工作单轮上限 30 分钟（对齐 superagent），超时杀作业记 `blocked`。

**「干完不报」审计结论（M4 定论）**

放在这一节，是因为审计的产出不是新机制，而是**把责任划清**：哪些等待宿主能判、哪些它不能判、兜底必须落在哪一层。§10.3 本来就是"卡死判定与兜底"的归属地。

1. 任务结算有 9 个等待点；每个等待点都有对应的唤醒事件，没有「醒来也没人管」的门。
2. 只有两种等待可能永不成立：后台任务不退出、Bot 间对话无回复——属于外部世界不前进，不是事件丢失。
3. 对这两种，宿主不做判断；引擎以「10 分钟无事件 + 无文件变化 + 无在跑回合」判为卡死，先按磁盘收成，再考虑重派。
4. 有后台任务在跑的席位**永不重派**（可以是收成），避免杀掉活着的 agent。
5. `not settled: <gate>` 诊断日志作为长期观测项保留；若真出现丢事件，日志会直接指出卡在哪一道门。

**边界（这次审计最重要的产出）**：命题「干完活的 task 不会永久停在未结算」在**引擎层成立、宿主层不成立**——宿主没有权力替 agent 判断「它等的那件事永远不会发生」，所以兜底必须在引擎侧。这条不写清，后人会再把责任推给 `bot-tasks`。

配套事实：本次审计**没有改 `bot-tasks.js` 一行**；同时修掉了兜底里的一处误伤——卡死扫描原先不看 `runningJobs`，会把仍在等后台 job 的席位当卡死重派，现在改为「有在跑 job 只允许收成、绝不重派」。

---

## 11. 交付、打断与面板

### 11.1 三个通道

| 通道 | 会响 | 触发 | 出口 |
|---|---|---|---|
| 打断 | 是 | 门禁 / 事故 / 需要决定或授权 | 主 agent 会话 |
| 汇报 | 否 | 里程碑、结果可评审 | 主 agent 会话，不需回应 |
| 面板 | 否 | 一切状态 | 工作流视图 |

**汇报不阻塞**：发了不等回应，流程照跑。

### 11.2 每条消息

1. 删掉检验：删掉这句，人还能不能理解结果、做该做的动作
2. 100 词上限（含链接）
3. 没有可做的动作 → 进面板
4. 两段式：受理"在改 X"（≤20 字）→ 结果 + 链接；中间沉默
5. 送达即事实：记 `{delivered_at, retried}`

### 11.3 `blockedReason` 八个枚举（v1.1 定稿）

| 枚举 | 含义 | 谁造成 |
|---|---|---|
| `human_gate` | 等人签 | gate |
| `human_decision` | 等人做决定/授权；**人打断的席位也用它**（配 `interrupted` 标记，见 §11.6） | task / conductor |
| `upstream` | 上游未完成 | 依赖 |
| `failed` | 执行失败待处置 | task |
| `blocked_external` | 外部阻塞，自救不了 | 外部 |
| `quota` | 配额排队 | 引擎 |
| `stalled` | 超时无进展 | 任务本身 |
| `running` | 正常在跑 | —— |

`done` / `stale` **不进枚举**，只进计数。枚举由引擎从事件重算，agent 不许自报。

**分组映射：**

| 面板组 | 枚举 |
|---|---|
| 1 等你处理 | `human_gate` + `human_decision` |
| 2 失败待处置 | `failed` + `blocked_external` |
| 3 上游卡住（只显根因） | `upstream` |
| 4 配额排队 | `quota` |
| 5 超时无进展 | `stalled` |
| 只出数字 | `running` |

### 11.4 面板（M2 定稿）

纯函数 `panel(state, { now })`，无 fs、无时钟、无 IO；`view().panel` 直接用它。面板是**投影**，每次从 journal 重算，不是第二个真相源。

```js
panel(state, { now }) -> {
  head: { human: 2, blocked: 3, quota: 1, running: 9, workers: 1, interrupted: 0, budget: 0.41 | null },
  line: '等你处理 2 · 卡住 3 · 配额排队 1 · 在跑 9 · 预算 41%',
  groups: [{ id, title, count, tone, items: [{ nodeId, reason, waitingMs, downstream, at }] }],
  folds: [{ root: 'G1', blockedCount: 4, items: [nodeId…] }]
}
```

| 规则 | 内容 |
|---|---|
| 分组 | `human` = `human_gate` + `human_decision`；`failed` = `failed` + `blocked_external`；`upstream` / `quota` / `stalled` 各自成组；`running` 只出数字 |
| 文案 | `line` 固定顺序、固定分隔符 ` · `；`human == 0` 的组不出现；`budget == null` 时不出预算段（**不编造数字**） |
| 排序 | 组内按 `waitingMs × (1 + downstream)` 降序，同分按 `nodeId` 字典序，保证可复现 |
| 折叠 | `upstream` 同一根因只留一行，写"挡了 N 个"；`folds[].blockedCount` 是它挡住的节点数 |
| tone | 含 `human_gate\|human_decision\|failed` → `red`；只有 `blocked_external\|quota\|stalled` → `yellow`；仅 `running` → `gray` |
| 子 agent | `head.workers` 是子 agent 排队数；行文本带 `子agent排队 N`，只在 `N > 0` 时出现 |
| 人打断 | `head.interrupted` 是被人打断的席位数；行文本带 `人打断 N`，与 agent 自己报的 blocked 分开计数 |
| 等待时长 | `apply()` 在节点**每次状态变化**时写 `node.blockedAt = entry.at`（journal 给每条事件补 `at`，真机一定有）；`waitingMs = now - node.blockedAt`。节点**没有任何自己的时间戳**时 `blockedAt` 缺失，`waitingMs` 出 `null` 并排在组尾——**不许拿 `state.updatedAt` 或当前时间兜底**，那等于编造（真机已确认） |

**验收**：20-Task fixture 断言 `line`、折叠数、排序、`tone`；闭眼测试 5 秒内说出"只有 G3 卡着，签了它 4 个节点会起来"。

### 11.5 多 run 总览（宿主级，M4 定稿）

宿主的 `rt.engineRuns()` 之上是一个只读工具 **`engine_overview`**（无参数，返回 `{ text, rows }`）。

**谁能用**：

- 挂给**主 Bot（Main Bots）**的会话；
- 引擎任务会话里**拒绝**；非主 Bot 可见但**拒绝**——与 `create_bot` 这类 Main-only 工具同一约定；
- 空宿主返回「没有进行中的 run」，不是报错；
- **只读**：不触发 pump、不改任何状态。

**数据层不丢信息**：`rows` 返回**全部** run，每行带：

- `driven`：本进程是否在驱动，取自 adapter 的 active 标记——**只有派单成功或收到该 run 事件才为真**；
- `open`：该 run 未答复 attention 的条数；
- `taskLine`：任务线 id（P1，缺省 = runId）；
- `panelLine`：给人看的行标签；
- `ownerBot`：这条线的发起 Bot（缺省 `null`）；
- `queued` / `queuePosition`：是否在等任务线名额、排第几位；
- `workers`：子 agent 排队数。

**`taskLine` 与 `panelLine` 是两个字段**——早期那个一物二用的 `line` 已删除。

**渲染（`text`）分两段**：

1. **逐个列**：`status === 'running'`、或 `open > 0`（不论状态）、或 `blocked > 0` 的 run；
2. **折叠一行**：其余全部 → `另有 N 个已结束或未驱动的 run`（`N = 0` 时不出现）。

细则：

- `running` 且 `driven === false` 显示 `进行中（本进程未驱动）`；
- 头部摘要按**全部** run 计数，不是按列出来的那几行；
- 行尾补充：`open > 0` 且该 run 自己的摘要里**没有**体现「等你处理」时，补 `· 待答复 N`；已体现就不重复——同一件事不说两遍；
- 排队中的 run 行文本带 `任务线排队（第 N 位）`。

真机示例（该 run 已暂停、预算耗尽，节点已 passed 所以单 run 面板的 `human` 是 0）：

```
…：已暂停 · 预算 100% · 待答复 1
```

**为什么折叠**：开机 `recoverEngines()` 会把每个有 run 目录的房间恢复成 engine，历史 run 会一直累积。不折叠的话总览会随使用时长无限增长，变成"终身档案"而不是"现在该看什么"。真机一例：25 个 run 折成 6 行，其中 20 条历史折成 1 行。

**一句实话**：本进程没在驱动的 run，即使节点停在 active，也不会被本进程推进——所以标成「本进程未驱动」，**不许让它看起来像正在跑**。

### 11.6 引擎级打断与席位可见性（P4）

#### 打断单个席位

入口：`goal-control { action:'interrupt', taskId, note? }`。**停掉该 task、节点转 blocked，run 继续**——人再用 `retry` / `recheck` 接手，不需要杀整条线。

- **不新增事件 kind**：复用 `task.reported{reportKind:'blocked'}` + `node.rejected{release:true}`。语义本来就是「任务报告自己阻塞 + 节点拒收并释放名额」，人打断只是给了不同的 reason/evidence，没必要造第三种终止。
- 节点 `blockedReason='human_decision'`，面板归「等你处理」组。

**可辨识性（三处留痕，不许靠推断）**：

| 位置 | 内容 |
|---|---|
| `task.reported.reason` | `interrupted by the user at <ISO> (task <id>): <note>` |
| 事件 `evidence` | `{ interruptedBy:'human', at, taskId, note }` |
| 节点与任务 | `interrupted: { by:'human', at }` |

面板：`head.interrupted` 与 `line` 里的「人打断 N」。

**人打断的 blocked 与 agent 自己报的 blocked 必须分得开**：前者进「等你处理」（`human_decision`），后者进「失败待处置」（`failed`）。这不是文案差异，是分组差异。

**拒绝**：未知 task → `bot/not-found`；已结束 / 已 blocked / 第二次打断 → `IllegalTransition`。三种都**零事件**、名额不变。

**打断 worker**：worker blocked、节点仍 `active`、父任务恰好一次 relay、worker 名额归还。

**打断后 `retry`**：新 task、`attempt+1`、重新拿名额；旧 task 带 `interrupted` 留档。

#### 席位可见性（方向 A）

`view().tasks[]` 增：`sessionId`、`lastEventAt`、`lastText`、`interrupted`。

- `lastText`：最近一条 assistant 文本，空白折叠成单行，≤240 字符（超出带 `…`）；**没说话是 `null`**，不许空串冒充；
- `room.engine.tasks[]` 与 `view()` **一致**；
- **硬边界**：只有摘要，**不含 messages / events 全文**——房间不许变成日志流。

**为什么选 A 而不是「按 taskId 拉最近 N 条」**：后者要新开拉取入口和第二套权限判断，而 A 三个字段就能回答「这个席位刚说了什么」；更要紧的是一旦能点开看全文，人就会要求「能不能在里面回话」，那会把「不能插话」的门重新打开。A 守住摘要边界，代价是看不到全文——看全文去该 Bot 的任务面板，那里本来就是原文。

**设计约束：席位一说话就刷新房间投影**，不要等下一个引擎事件。原因：长回合里可能几分钟没有引擎事件，`room.engine` 若只跟着引擎事件重建，房间会一直停在派单那一刻，用户看到的「他在干嘛」会一直空白（P4 真机抓到：`recordSaid` 改了 `said`/`heard` 却不 `sync()`）。刷新只对本 run 自己的席位生效——监听器能看到宿主里所有会话，不能为无关流量重建房间视图。

#### 不能插话（已加断言）

发给席位会话的消息被重定向到房间（无房间则到 Bot 自己的 chat），**席位收不到**。已有集成用例钉住「消息真实投递到哪个会话」，防止以后随手改 `ownThreadTarget` 把门打开。

### 11.7 工作流页面（P8）

**位置**：DS Bot 设置页新增一组 `Workflows`（导航从 9 组变 10 组，在 `Team` 之后、`Connect` 之前；单页组，不渲染 anchors）。数据走**现有** `api/bot` 轮询（1.5s；隐藏窗口 10s；`revision` 未变即短路）——**不新增轮询、不做 websocket**。

**数据通道**：`state` 新增 `engineRuns`（= `rt.engineRuns().rows`，空宿主是空数组）；节点级明细本来就在 `room.engine` 里（客户端只剥 `log/seen/paused/sessions/segments/parts`）。

**v1 只读画什么**（自上而下）：

1. 任务线列表：状态、排队位次、`taskLine`、`ownerBot`、预算；
2. 节点网格：状态色、`blockedReason`、`attempt`、`interrupted`；
3. 门禁卡：`ask`、`bound`、`selfReview`；
4. 席位摘要：`lastText`（页面截断 220 字符，全文放 `title`）。

**第 2 步：四个动作**

- 签门禁 / 打断 / 重试走既有 `goal-control`；**停线 / 清理走新增薄端点** `engine-stop` / `engine-clean`——它们只转调 `rt.engineStop` / `rt.engineClean`，**不写第二套逻辑**。
- **服务端是唯一权威**：客户端只发请求、不做权限判断；拒绝原样显示 `code — message`，只进页内错误条，列表与节点网格仍可用。
- **签名送界面上的 `bound`**：不缓存、不自己算；打开确认前先 refresh（确认块读的是**最新 roster**，不是打开那一刻的旧数据）。hash 变了服务端 `StaleArtifact` 拒、页面刷新卡片。
- **危险动作内联两步确认**（签 / 打断 / 停线 / 清理 apply），确认块写明「将要发生什么」。
- 清理先 dry-run 出清单（候选 kind/字节 + `skipped` 的「不会删」+ 回收站占用），apply 再确认一次，成功后**自动重跑 dry-run**。

**第 3 步：房间内嵌进度条**

- **位置**：房间视图**输入框上方那条 dock**（不是 header——避免撑高头部、压住第一条消息）；样式走既有 `--bt-*` 变量。
- **共享投影**：新增 `src/client/workflow-lines.js` 作为唯一判断——`lineProgress({row, room})` 返回 `{state, tone, passed, total, running, blocked, waiting, queued, position, budget, interrupted, parts}`，`lineStateText` / `lineTone` / 词表 / `visibleSeats` 都在这里；**完整页与进度条都调它**，页面里原来那份本地判断已删除。目的很直接：**条与页不许各说各话**。
- **只有该画才画**：无 engine / `status === 'created'` / 无 runId → **返回 `null`，不渲染**。原因：拿不到节点、门禁、席位的行，只能凭 row 自己编出一行「运行中 3 个节点」——**那等于凭空造一条线，比不显示更糟**。
- **降级**：`room.engine` 缺 `progress` / `tasks` / `panel` 任一 → 不抛，只画有的部分。
- **点击**：`actions.openSettings('workflows', room.id)`，复用现有路由，**不新造导航**。
- **文案**：无新增文案键，复用已有词条。

**鉴权（有意的取舍）**：`engine-stop` / `engine-clean` 进 remote 本机专用名单（远程调用 `bot/refused`，只能在电脑窗口做）；**`goal-control` 不锁本机**——锁了会一并封掉手机端的暂停 / 停止能力。

**构建纪律**：`client.js` 是**提交进仓库**的构建产物，改 `src/client` 必须 `npm run build`；`test/client-bundle.test.js` 逐字节比对，stale 会在测试里红（并写着 `run npm run build`）。DSH 不给这份 bundle 做 HMR，改完要刷新页面。

**风险**：页面渲染异常被 `PageBoundary` 挡住，只坏那一页；请求失败走既有拒绝与诊断路径，不拖垮主界面。

---

## 12. 与 DS-Bot 集成

### 12.1 房间归属：方案 A

`goalDrive` 只在 `room.goal.status === 'active'` 时有动作；冲突不是函数，是**一个房间只能有一个驱动者**。四个咬合点：群 prompt 注入（`groups.js:883`）、每轮与 turn 结束的 `goalDrive`/`goalSettled`（`groups.js:1899`、`turns.js:1014/1141/1564`）、goal relay 与引擎派工共用 room 队列、UI 只有一个 `room.goal` 槽（`client/header.js:105`、`details-drawer.js:210`）。

**选 A**：`room.goal` 扩成引擎的物化视图，复用 `goal-control` 的签字与面板。**配套两件事必须同时做**：

- `tools.js` 的 guard 里按房间禁掉 `group_goal`（否则 agent 仍能改物化视图）
- `channel.js` 的 `goal-control` 改成**发事件**，不再直接改 `room.goal`

不做这两条，方案 A 就退化成双写。

### 12.2 驱动循环：单飞泵（v1.1 新增，原文档缺失）

**不能挂在 turn 钩子上做主驱动。** 现有 turn 钩子只覆盖 `groupOwners`（`turns.js:1564`），Task Session 是 `chatOwners`，收不到；`groups.js:1899` 只在群 round 结束时跑，Task 在后台跑完不产生 round。挂在 turn 上，任务完成了引擎也不知道。

**结构：事件驱动 + 一个泵。**

```
append(event) ──┐
onTaskEvent   ──┼──▶ pump() 单飞 ──▶ 执行 effects ──▶ 若产生新 events 再 pump
load          ──┤
timer(deadline)─┘
```

| 触发 | 说明 |
|---|---|
| `append` 完成 | 同进程内直接 pump |
| `rt.onTaskEvent` | `task.completed/failed/interrupted/stopped`（`bot-tasks.js:68-86`），带 taskId/sessionId/summary |
| `load` | 恢复：`reconcileTasksAfterRestart` 后 pump 一次 |
| timer | **只做到期类**：门禁超时、重试退避、卡死检测、排队超时。单个 unref `setTimeout` 到最近 deadline，不要 1s 轮询 |

**`pump()` 三条要求：**

1. **单飞**：同一 run 多个 wake 只跑一个循环，其余合并
2. **可重入合并**：effects 执行完再进下一轮，直到没有新 effects
3. **不放进 `goalDrive`，不与 `goalSettled` 复用**——那会把引擎重新绑回 `goals.js`

群 round 结束可以额外 `wake()`，但只能作**补充**。冷启动、排队释放、门禁等签这三种情况，靠 round 信号会全部停住。

### 12.3 要改的 host 点（v1.1 登记，11 条；M3 起逐条标现状）

表不删——它是"哪些假设依赖 DS Bot 本体"的登记簿。选 A 之后大部分不再需要，但记录本身就是资产。

| # | 位置 | 改什么 | 为什么 | 现状 |
|---|---|---|---|---|
| 1 | `bot-tasks.js:357-358` | 放开"父是 task"的守卫 | 三层嵌套今天被硬禁 | **M3 不做**（选 A：worker 从房间会话派发，不放开守卫） |
| 2 | `bot-tasks.js` startTask | 从 `rt.taskBySession(parentSessionId)` 继承 `roomId`/`workDir`/`permission`/mandate；`depth` 由 host 从父任务推导 | task session 的 `groupOwner` 是 undefined，不继承就会丢掉群的 room 与权限 | **已做**（M1） |
| 3 | `bot-tasks.js:1263-1265` | `callerScopeOf` 支持 task session | 现在对 task 直接返回 undefined，`task_send/stop/list` 全废 | **M3 不做**（选 A：Task Agent 用 `worker_spawn`，不需要 `task_*`） |
| 4 | `bot-tasks.js:1275` | `rejectIfTask` 条件放开 | 同上 | **M3 不做**（同上） |
| 5 | `openTaskPart` 之前 | 配额排队 | 建完 Session 再排就已经付了 fork 成本 | **已做**（M1） |
| 6 | `parts.js:2187 openTaskPart` | 传子目录 + 子策略（在 `applyPermission` 前生效） | 只改 `permissions.js` 一处不够 | **M3b** |
| 7 | `permissions.js` | 新增 per-task override（`setPreset` 现在是模块内部函数） | 子会话默认全继承父权限 | **M3b** |
| 8 | `tools.js` guard | 按房间禁 `group_goal`；子 agent 工具白名单走 `restrict/guard` | 方案 A 的前提 + 软隔离兜底 | **已做**（M1/M2） |
| 9 | `channel.js:545 goal-control` | 改为发事件，不直接改 `room.goal` | 否则双写 | **已做**（M2） |
| 10 | 新增 `rt.engines` | engine 实例 + `run↔room↔taskId` 映射的生命周期 | 现在没有归属 | **已做**（M1） |
| 11 | 新增 adapter 接 `rt.onTaskEvent` + `reconcileTasksAfterRestart` | 任务完成/失败/中断的入口，重启恢复 | 没有它"谁调 report"没有答案 | **已做**（M1） |

`turns.js` **不改**——明确不作为驱动入口。

**为什么选 A（引擎派发）而不是 B（真嵌套）**：M2 已经证明，凡是"假 host 形状与真 host 不一致"的地方，CI 全绿也会漏——四个真机 bug 全是这一类。A 不新增这类假设：worker 就是普通 task，走已经验过的派发/收报/重建路径；B 要在 DSH 的任务系统里再放开一批"扁平任务"假设，而这些假设只有真机能验。选 B 的唯一理由是将来要 Task Agent 用 DSH 原生的子任务界面；那时只换派发路径，事件模型不动（§12.6）。

### 12.4 adapter 职责

| 职责 | 说明 |
|---|---|
| 派单 | effects.dispatch → 群消息 / `startTask` |
| 收报 | `onTaskEvent` → `task.reported` |
| 算 hash | **固定在 `task.completed` 时**读 `meta.json` + 算 sha256 → `artifact.registered`；签字时复核一次。**不上 fs.watch** |
| 渲染 | snapshot → 面板 / 门禁卡 |
| 投递 | 推送、送达确认、重试 |
| 检测丢失 | session 不存在 → `task.lost` |
| 驱动 | 持有单飞 pump |
| 启动入口 | HTTP `engine-start` 接受可选 `line` / `ownerBot`，trim 后透传；空白当没传；非字符串或超 200 字符**结构化拒绝且不建 adapter** |

### 12.5 seam 测试

只保留一条 `goal-control → adapter` 的边界测试。其余全部下沉 `test/engine/`。不要在 `group_goal` 和引擎各留一套——两套实现必然漂移。

### 12.6 嵌套派发（方案 A，M3a）

**DSH 仍不允许 task 内开 task，我们不放开它**：worker 由引擎从**房间会话**派发，父子关系只存在事件里（`task.spawned.parentTaskId`）。M1/M2 的收报、重建、丢失检测、配额全部复用，不建第二套。

1. **申请入口**：Task Agent 不直接拥有 `startTask`，用 `worker_spawn({ title, brief })`；该工具**只在引擎驱动的 task 会话里可见**（Bot 自己的会话里没有）。另有 `worker_list()` 只读投影，返回自己的 worker 与剩余名额——不是第二真相源。**P2 起允许条件是节点 `kind === 'work'`；`review` / `gate` 拒绝；`mode` 只影响 brief 措辞，不再决定权限。**
2. **深度**：`quota.depth` **缺省 2**（P2 起）；`depth = parent.depth + 1`，要求 `<= quota.depth`；越限 `DepthExceeded`，一条事件都不写。**显式写 `depth: 3` 仍尊重**——`parse()` 把缺省烘进冻结定义，只改缺省才不会让旧 run 的重放结果变化。
3. **名额**：每个 Task 的 worker 上限 `workersPerTask`，达上限 `WorkerLimitExceeded`，同样不写事件。占额集合 = `queued | working | lost`；**任何 report（ready/failed/blocked/handback/attention）即释放**；`task.lost` **不减**、`task.rebuilt` **不加**（一进一出抵消）。
   - 报告即释放：worker 的 report 就是它的终点，没有事件会把 worker 变成 `done`；按"reported 占额"执行会让父任务永远满额。
   - lost 不释放：它还等着重建，此刻减额会让父任务多派一个，重建回来 `+1` 就击穿上限。
4. **taskId**：`${parentTaskId}#w<n>`，n 为该父任务已派过的 worker 数 + 1——**重放同一序列必须得到同一批 id**（事件溯源的要求）。
5. **事件**：只加字段不加 kind——`task.spawned{ taskId, parentTaskId, nodeId, owner, depth, mode: 'worker', workersLimit }`。
6. **结果回投**：worker 完成 → `onTaskEvent` → `task.reported` → `effects()` 给出 `relay`（≤100 词：taskId、kind、工件路径、失败原因）。**投递规则见下「manager 续期」**——不能一律 `deliver` 到父会话。
7. **责任与节点状态**：worker 失败由派发它的 Task Agent 处置，超时由引擎杀；节点状态机不变——worker 的 report **不**直接改节点状态，节点只认自己那个 task 的 report。
8. **目录**：`workdir = <runDir>/<node>/workers/<taskId>/`；M3a 只靠产物端校验，沙箱是 M3b。

#### manager 续期（席位结束 ≠ 交付，M3a 真机修正）

1. **语义**：manager 有活跃 worker（`queued | working | lost`）时，回合结束**不产生** `task.reported`；报告只由「没有活跃 worker 的那一轮」产生。一个 worker 都没拆的 manager 照常报告。
2. **续期**：最后一个 worker 报告后，引擎用**同一个引擎 `taskId`** 重新派一轮 manager（新宿主 task/session），brief 附上所有 worker 摘要，并写明「现在把它们汇总成节点声明的 `outputs` 并结束回合」。新的宿主 task/session 写回 `dispatched`，并重新 `attachWorkerTools`（它还是 manager）。
3. **去重**：两个 worker 几乎同时报告时**只续期一次**（判据：活跃子任务为 0 且本轮未派过）；续期轮开始前不重复派。
4. **座位还活着**（manager 没有结束回合）时，worker 报告仍走 `deliver` 投到父会话，不续期。
5. **循环**：续期轮里 manager 又拆了新 worker，就再等一轮；depth 与名额仍由 core 兜住，不额外加限制。
6. **为什么不能靠「同一会话再投一条消息」**：DS Bot 的 task 在回合结束时就结算了，那个会话不再是可唤醒的席位。真机证据：events 只到 worker 的 `task.reported`，manager 没有任何 report，relay 投过去落到了**群会话**——节点永远等不到交付。

### 12.7 `engine_start` 工具（P6）

与 `channel.js` 的 HTTP `engine-start` **共用 `startEngineRun()` 一条通路**——两个入口不许各写一套校验。

- **谁能用**：Main Bot only；引擎席位拒绝；非 Main 返回一句说明。
- **必填**：`room`、`pipeline`（**已解析的对象，不读 YAML**）、`brief`（**必填**）。
- **可选**：`line` / `ownerBot`，口径与 HTTP 相同（trim；空白按缺省；非字符串或超 200 字符结构化拒绝）。
- 拒绝时**必须点出是哪个参数不对**。
- 成功返回 `{ ok, runId, line, roomId, queued, queuePosition }`；**任务线满仍成功创建**，`queued: true`（排队不是失败）。

---

## 13. 成本模型

### 13.1 会话数与 token（v1.1 补量级）

| 场景 | 会话数 | 每会话 token | 单波合计 |
|---|---|---|---|
| 摘要渲染（目标形态） | 606 | 2–4k | **1.2–2.4M** |
| 现状 fork（父历史全带） | 606 | ~20k | **12.1M** |
| fork + 长报告 | 606 | ~100k | **60M** |

**差 25–50 倍。** 这是"摘要渲染替代 fork"的量化理由——不是优化，是能不能跑得起的差别。

### 13.2 摘要渲染要写什么

Task Agent 的初始上下文只含：节点目标、上游工件清单（路径 + 一句话）、DoD 条目、可流转集合、最近 3 条相关事件。**不含**父会话历史、不含其他节点的对话。

### 13.3 控制手段

| 手段 | 作用点 | 效果 |
|---|---|---|
| 全局轮次门（8 起） | 引擎调度 | 压峰值 |
| 每 Run token 预算 + 熔断 | 引擎 | 超支暂停并上报 |
| 摘要渲染替代 fork | adapter | 25–50 倍 |
| `task.rebuilt` 不重放 | 引擎 | 避免二次放大 |
| 对话预算（§9.2） | 引擎 | 防无穷聊 |

---

## 14. 验收

### 14.1 用例清单（25 条）

**覆盖表必须由测试文件生成，不许手写。** v1.1 之前 §14.1 的表与测试文件不是同一份（表里 ⑧⑨⑩⑪ 没有实现，文件里 ②④⑤⑥⑦ 不在表里），这是流程错误，不是笔误。

| 组 | 编号 | 覆盖 |
|---|---|---|
| 状态与并发 | ①②③⑫ | 单写者、20 并发不丢、预算不击穿、并发对话按 pair 计数 |
| 重建 | ④⑤⑥⑦ | 只投未送达、不动 workers、lost、重建身份 |
| 图与流转 | ⑧⑨⑩⑪⑱ | 非法跳步、DoD 不过、gate 拒 pass、stale 传播、非法图 |
| 越权 | ⑬⑭㉔ | 伪造短 path、gate 拒机器上报、非法流转 |
| **工件与门禁** | **⑮⑯⑰** | **hash 签字/过门重算、hash 失效重开、工件闭合**（原文一条没有） |
| **DoD** | **⑲⑳㉑** | 注册表缺失即启动失败、forbidden 命中、review 三校验 |
| **重建窗口** | **㉒㉓** | 重建期间到达的消息、重复重建不重投 |
| core 边界 | **X1** | 静态扫描：不 import DSH、不调 now/uuid、不读文件 |
| 对话 | ㉕ | 预算、升级 |

### 14.2 反向自检（白名单固定）

把引擎换成"读-改-写"朴素实现：

- **允许绿**：②⑥⑦⑧
- **必须红**：①③④⑤⑨⑩⑪⑫⑬⑭⑮–㉕、X1

不固定名单，换一版 buggy 实现凑出别的绿也算通过。

### 14.3 集成验收（补足）

| # | 链路 | 断言 |
|---|---|---|
| I1 | 引擎 → 门禁卡 → 用户 | 卡片含 ask + ifRejected + hash 前 12 位 |
| I2 | 用户签字 → Gate Service → 事件 | 事件带 bound，状态转 passed |
| I3 | 工件改动 → 重算 → 重开 | 已签 gate 回 open，下游 stale，通知签字人 |
| I4 | 任务完成 → `onTaskEvent` → `task.reported` | 一条 seam 测试 |
| I5 | 重启 → `rt.engines` 恢复 → pump | 状态与重启前一致 |

### 14.4 端到端

一个真实小项目跑 S0→S7：至少一次门禁驳回、一次工件被改导致签字失效、一次 Task Agent 被杀后重建。

### 14.5 面板

20-Task run 闭眼测试（§11.4）。

---

## 15. 里程碑

| 阶段 | 内容 | 出口 |
|---|---|---|
| **M0** | core：事件、图、状态、配额、对话、DoD 注册表 | ⑮–㉑ 先写成红，再全绿；core 边界静态扫描通过 |
| **M1** | adapter + 单 Run 两层（`worker` 模式） | 一个真实任务跑完，`snapshot == replay`，I4 绿 |
| **M2** | 门禁 + hash + 面板 | 四门禁可签/驳/回滚，I1–I3 绿 |
| **M3** | 嵌套（`manager` 模式，引擎派发）+ 沙箱 | 三层跑通；不动 host 守卫（方案 A） |
| **M4** | 多 Run 排队、对话预算调优（v1.1） | 两个 Run 排队不互相饿死 |

M1 前不改 `goals.js`（除方案 A 的只读适配）。

---

## 16. 风险

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | 三层嵌套被硬禁 | 高 | 方案 A：引擎从房间会话派发，不动 host 守卫（§12.6） |
| R2 | 子 agent 权限软隔离 | 中 | 产物端校验兜底；M3 沙箱 |
| R3 | 606 会话 token 成本 | 高 | 全局门 + 预算熔断 + 摘要渲染 |
| R4 | 方案 A 动 `goals.js` | 中 | 先只读适配；guard 禁 `group_goal` |
| R5 | fork 放大 25–50 倍 | 高 | §13.1 已量化，M1 前必须改 |
| R6 | DSH 升级破坏 hook | 中 | 锁版本；改点集中登记 §12.3 |
| R7 | 门禁长期无人签 | 中 | 超时提醒；可暂停不阻塞其他分支 |
| R8 | 覆盖表与测试漂移 | 中 | 覆盖表由测试生成 |
| R9 | 事件命名/API 形态二义 | 中 | §5.1、§6.2 已定稿，测试按此改 |

**已知技术债（如实登记，先不修）**：task 状态**没有** `queued → working` 的迁移——引擎里只有读 `'working'` 的地方、没有写它的地方，所以面板上"正在跑的任务"显示的仍是 `queued`。这是 M1 遗留，修它要动状态机和一批断言，单独收。

---

## 17. 已拍板

**2026-11-30 确认**：房间归属 **A**；全局轮次门 **8**；**G5 可选默认关**；**MVP 两层、嵌套进 M3**；事件命名以文档为准；`path` 用 task id 链。

| # | 问题 | 结论 |
|---|---|---|
| 1 | 房间归属 A / B | **A** |
| 2 | 全局轮次门初值 8 / 12 / 16 | 先 8，压测后调 |
| 3 | G5 是否可选默认关 | **可选默认关** |
| 4 | MVP 是否接受两层 | **接受**（嵌套进 M3） |
| 5 | 深度默认 3 / 4 | 3，上限 4（**P2 已改缺省为 2**，见下） |
| 6 | 事件命名以文档为准、测试改名 | **是**（改动是字符串常量） |
| 7 | `path` 用 task id 链 | **是** |

**2026-12-04 修正（P2）**：子 agent 深度**缺省 2**（节点席位 1 → 子 agent 2 → 再拆拒），上限仍是 4；**显式写 `depth: 3` 仍尊重**——`parse()` 把缺省烘进冻结定义，只改缺省才不会让旧 run 的重放结果变化。

---

## 18. 代码结构

```
ds-bot/src/host/engine/
  core.js       // 纯函数：图、状态、配额、对话、DoD
  graph.js      // 解析 + 校验（环、悬空、DoD 注册、同 owner 祖先）
  events.js     // 事件类型 + seq 分配（同步临界区）
  gates.js      // 签字、hash 比对、stale 传播
  dialog.js     // path 校验、预算、环检测
  quota.js      // 三层配额 + 全局门
  pump.js       // 单飞泵：消费 effects、deadline 定时器
ds-bot/src/host/engine-adapter.js  // effects → 群消息 / startTask / 面板 / onTaskEvent
ds-bot/test/engine/                // 25 条用例 + 覆盖表生成
.dsh/pipeline/<name>.yaml          // 工作流定义 + dodRegistry
runs/<runId>/                      // events.jsonl / run.json / <node>/工件 + meta.json
```

---

## 19. 上下文与压缩

### 19.1 先确认：压缩不是我们要发明的

DS-Bot 已经有 `parts.js` + `steward.js` 一整套：上下文到阈值时写 **checkpoint**（就地压缩），或切新 part（`[Handoff · part N]`），旧记录仍可用 `read_own_chat` 检索。checkpoint 的 prompt 已经把要求写死：

- 逐条保留结果，附编号/名称与标识符**原样**（完整路径、数字）
- 决策 + 理由；被拒的方案也要记，避免再提
- 用户给的约束、偏好、纠正
- 未完成的请求（用用户原话）+ 下一步
- 精确数据：名字、数字、日期、路径、命令、错误原文
- 不编造，宁可漏也不要猜；新消息覆盖旧消息

**关键事实：人和其它 Bot 发的消息逐字保留，只压缩 agent 自己的推理。** 所以用户意图不会因为压缩而失真——变形风险只在 agent 的中间推理上。

### 19.2 四层记忆

| 层 | 内容 | 压缩策略 | 存在哪 |
|---|---|---|---|
| **L0 硬约束** | 用户原始指令、gate 决策、接口契约、DoD、命名规范 | **永不压缩**，每轮重注入 | `constraints.md`（人可见、可改） |
| **L1 状态** | 节点状态、已完成工件、待办、blockedReason | **机器渲染，不经 LLM** | `snapshot.md` ← `run.json` |
| **L2 对话** | agent 推理、工具输出 | 压成 checkpoint | DSH part |
| **L3 原文** | 全部事件、原始输出 | 不压缩，按需检索 | `events.jsonl` / `read_own_chat` |

原则一句话：**摘要只压 L2，L0 永不进摘要。**

### 19.3 何时压

| 时机 | 动作 |
|---|---|
| 上下文 > 60% 窗口 | 软压缩（checkpoint 就地） |
| > 85% | 硬切换（新 part / handoff），旧 part 只读 |
| **节点结束** | 主动 checkpoint（天然分段点） |
| 每轮开始 | 注入 L0 + L1（几十行，固定成本） |

节点边界是最好的压缩点：一个节点本来就是一个交付单元，跨节点没有必须保留的推理。

### 19.4 正确性五道保险

| # | 保险 | 挡住什么 |
|---|---|---|
| 1 | **人话逐字保留**（DSH 自带） | 用户意图被改写 |
| 2 | **L0 每轮重注入** | 约束靠摘要间接传递而丢失 |
| 3 | **L1 机器渲染** | agent 自述状态失真 |
| 4 | **引用可回溯**：摘要里每条事实带 `ref`（事件 seq / 工件路径） | 摘要编造，抽查即露 |
| 5 | **压缩后自检（rehydrate check）** | 摘要整体跑偏 |

**rehydrate check 的五个问题**：任务是什么 / 做到哪 / 什么不能动 / 卡在哪 / 下一步是什么。

校验方式用**列表相等**，不用文本相似度：已完成节点集合、DoD 条目、约束条数必须与 `run.json` 逐项一致。不一致 → 重压，或直接切新 part（别在坏摘要上继续）。

### 19.5 对任务执行的影响

**结论：压缩影响效率，不影响正确性。**

因为正确性锚在三个地方，不在上下文里：

| 锚 | 机制 | 压缩后 |
|---|---|---|
| 流转 | 必须过引擎校验可流转集合 | 忘了也去不了不该去的节点 |
| 完成 | DoD 机器重算 | 忘了也过不了关 |
| 版本 | 工件 hash 绑签字 | 忘了也不会把旧版当新版 |

压缩最坏的后果是**重复劳动**和**风格漂移**，不是错误交付。前者靠 L1 状态 + "已 passed 节点不可重开"；后者靠 L0 约束 + 关键决策进 `constraints.md`。

### 19.6 我们还要补的四件事

1. **`constraints.md`**：从用户消息与 gate 决策自动提取硬约束，人可编辑；每轮注入。
2. **`snapshot.md` 渲染器**：`run.json` → 固定格式几十行，纯机器生成。
3. **rehydrate check**：五问 + 列表相等，失败重压。
4. **压缩阈值接线**：DS-Bot 已有 `checkRatio`/`checkTokens` 配置，接到我们的 60%/85% 上，不要另写一套。

---

## 20. 宿主运维：查 / 停 / 清（P7）

三个工具都是 **Main-only**、引擎席位拒绝、非法参数点名字段。

### 20.1 查：`engine_overview{inventory:true}`

不新增 `engine_status`；`inventory` 缺省不出现该字段，**旧返回一字不变**。

返回：`runs`（total/running/paused/finished/queued）、`dirs`（total/cleanable/live/unreadable/bytes）、`trash: {count, bytes}`、`emptyRooms`、`cleanable[]`（roomId/runId/line/status/kind/bytes/lastTouchedAt）、`skipped[]`、`sessions`。

`trash{count,bytes}` 是重点：P7 之前，回收站占了多少**没有任何一处能看见**，全靠人工 `ls`。

### 20.2 停：`engine_stop{runId|line|roomId, reason?}`

复用 `core.failRun`（落 `run.failed`，**不新增事件 kind**）；只写那一条 run 的 journal；停完 `pump()`，名额当轮归还。

已结束的线拒绝时**要指路**，不能只说不行：`That line is completed; a finished line cannot be stopped. To remove its run directory use engine_clean.`

### 20.3 清：`engine_clean{apply?, olderThanMs?, roomId?}`

- **默认 dry-run**，`apply: true` 才动；
- **只移不删**：进 `<engineRoot>/.trash/<name>-<ts>/`，返回 `moved[]` 与**可照做的 `restore`** 说明；
- **永不删**：`running` / `paused` / driven / unreadable；
- 已结束的 run 先 `closeEngine` dispose 再移；
- `.trash` **自己不出现在候选里**；
- `rt.warn` 汇总 + 每条明细；
- **不新增事件 kind**——宿主运维不是 run 事件。

### 20.4 一条教训

**「挂到 `rt` 上」的路径 fake host 覆盖不到**：fake host 的 `rt` 是同一个对象，`import` 函数直接调与「当方法挂在 `rt` 上调」是两条不同的路。P7 真机两次翻车都不是逻辑错，是挂载错（一次没挂上、一次挂上但没绑 `rt`）。

所以：新增宿主方法要加进**挂载完整性表**（逐个 `typeof === 'function'`），ops 函数要有「经 `rt.xxx()` 调用」的断言。这和 M2 的 `rt.engineOf` 被覆盖是同一类问题——都是「接口在、但走不到」。

---

## 21. 破坏性变更

判定口径：**只要「旧定义 + 新代码」的行为会变，就算破坏性变更**，必须登记在这张表里，不能只写进某一节的说明。

| 版本 | 变更 | 影响 | 恢复方式 |
|---|---|---|---|
| P6 | `peer_send` 从默认可用变为默认拒绝（`dialog.peerToPeer` 缺省 `false`） | **正在跑的旧 run 也受影响**：冻结定义里没有该字段 = 关；跨任务横聊会直接拿到 `peer-to-peer-disabled` | 在定义里显式写 `dialog.peerToPeer: true` |
