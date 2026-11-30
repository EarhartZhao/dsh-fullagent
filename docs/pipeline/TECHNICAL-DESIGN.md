# dsh-fullagent 技术设计 v1

**状态**：待评审　**读者**：实现者、评审者　**上游**：[ARCHITECTURE.md](ARCHITECTURE.md)、[SDLC-阶段与门禁-产品定义-v1.md](SDLC-阶段与门禁-产品定义-v1.md)、[DoD二分与面板-产品定义-v1.md](DoD二分与面板-产品定义-v1.md)

---

## 0. 一句话

**工作流是一个群；角色 Agent 只派活；每个任务由一个 Task Agent 自己带着干；状态只有一个写者，靠事件日志重算。**

---

## 1. 目标与非目标

### 1.1 目标

| # | 目标 | 验收方式 |
|---|---|---|
| G1 | 可动态加角色 Agent，像 DS-Bot 加 Bot | 加一个角色，不改代码，下个 Run 就能派活 |
| G2 | 可建工作流，像 DS-Bot 建群 | 建一个群 + 一份定义，跑通一遍 |
| G3 | 每个任务的对话由 Task Agent 拥有 | 人在群里补一句，落到该 Task Agent |
| G4 | 子 agent 并行、可再拆 | 同一 Task 内 4 个 worker 并行；嵌套到 3 层 |
| G5 | 关键节点必须人签，签的是工件 hash | 工件改了，旧签字自动失效 |
| G6 | 完成与否由引擎判，不认 agent 自述 | 无工件的"完成"被拒 |
| G7 | 单入口：只跟 Conductor 对话 | 用户消息不需要知道 run/节点/agent 的存在 |
| G8 | 汇报不阻塞：通知发了不等回应 | 里程碑推送后流程继续 |

### 1.2 非目标（v1 明确不做）

- 多 Run 并行（v1 一次跑一个 Run，其余排队）
- 跨机器分布式执行
- 让 agent 自己定义 DoD 或自己决定放行 gate
- 替代 DS-Bot 的原生群目标（二者选一，见 §12）
- 支持非 DSH 的 agent runtime（但 core 不 import DSH，留了口子）

---

## 2. 术语

| 术语 | 含义 | 代码里叫什么 |
|---|---|---|
| Conductor | 唯一入口 Bot，建 Run、播报、转干预 | `conductor` |
| 角色 Agent | 长驻角色（产品/前端/…），只判断不干活 | `agent` |
| Task Agent | 一个任务一个，管这条任务的对话与拆解 | `task` |
| Worker | 真正干活的子 agent，可再拆 | `worker` |
| Workflow | 群 + 流转规则 | `workflow` |
| Run | 一次执行，一个群，一个目录 | `run` |
| 节点 | 工作流里的一个步骤 | `node` |
| 门禁 | 必须人签的节点 | `node.kind = gate` |
| 工件 | 落盘产物 + sha256 | `artifact` |
| DoD | 机器可验的完成条件 | `node.dod` |
| 事件 | 只追加的事实记录 | `event` |

---

## 3. 总体架构

```
用户 ──需求/干预──▶ Conductor ──▶ 工作流引擎 ──派 Task──▶ 角色 Agent
  ▲                    │                │                      │
  └────汇报/门禁卡─────┘                │                      ▼
                                       │                 Task Agent
                          Gate Service │                      │
                          Artifact Index│                      ▼
                                       └─────────────────  Worker ×N
                                                    │
                                                runs/<runId>/
```

五层职责：

| 层 | 组件 | 能做什么 | 明确不能做什么 |
|---|---|---|---|
| 接入 | Conductor | 建 Run、播报、把干预转事件 | 技术判断、拆任务、写代码 |
| 编排 | Engine | 图、状态、可流转集合、DoD 判定、配额 | IO、LLM、UI、派单 |
| 编排 | Gate Service | 校验 hash、记录签字、通知 | 决定该不该批 |
| 编排 | Artifact Index | 路径、sha256、产出者 | 理解内容语义 |
| 运行时 | 角色/Task/Worker | 拆解、执行、验收、上报 | 改状态、跳步、代签 |
| 产物 | runs/ | 工件事实 | —— |

**核心边界**：engine core 不认识 DSH，adapter 不认识流程语义。换 runtime 只换 adapter。

---

## 4. 运行时模型

### 4.1 三层

| 层 | 实例 | 职责 | 生命周期 |
|---|---|---|---|
| Manager | 角色 Agent | 接 Task、验收、决定流转 | 长驻，跨 Run 复用 |
| Task | Task Agent（每任务一个） | 管对话、拆 worker、验收、横向协商、上报 | 随节点创建，随节点结束回收 |
| Executor | Worker | 干活 | 随拆解创建，Task 结束即回收 |

> **v1 现实**：DSH 目前**硬禁止** task 内再开 task（`bot-tasks.js:357-358` 拒绝父会话是 task 的调用），三层里的第三层（Task→Worker）今天起不来。要支持必须改 host（见 §12.3）。**MVP 先按两层跑**（角色 Agent → Task Agent，Task Agent 自己干活），嵌套作为 v1.1，接口先留好。

### 4.2 配额

三层各自计数，**另加一道全局门**：

| 配额 | 默认 | 上限 | 说明 |
|---|---|---|---|
| 角色 Agent 同时持有 Task | 20 | 30 | 每角色 |
| 每个 Task 的 Worker | 4 | 8 | 每 Task |
| 深度 | 3 | 4 | 角色 → Task → Worker → 孙 |
| **全局同时 running 的模型轮次** | **待压测（初值 8–16）** | —— | 超出排队，不拒绝 |
| 每 Run token 预算 | 按项目定 | —— | 超支熔断，暂停并上报 |

**为什么必须有全局门**：默认配额下理论并发会话数是 `6 × (1 + 20 + 80) = 606`（上限配置 1626）。DSH 自己没有任何按会话数排队的调度器，`startTask` 建完会话直接开跑。真正卡住的是模型供应商的并发/TPM，不是 DSH。所以全局门只能我们做，且必须做在 host 侧。

**排队语义**：超限不拒绝，进 `queued`，面板显示"配额排队 N"。

### 4.3 权限与沙箱（半硬隔离的真相）

`task_start` 的真实继承情况（已核）：

| 项 | 是否隔离 | 依据 |
|---|---|---|
| 嵌套 task | 硬拒 | `bot-tasks.js:357-358` |
| `task_*` 工具 | 硬拒 | `bot-tasks.js:1275` |
| `ask_user` / `show_view` / `browser_handoff` / `schedule` | 硬拒 | `tools.js:933/982/1366` |
| skill / MCP / packs | **全继承** | —— |
| shell / 文件工具 | **全继承** | —— |
| 权限预设 | **全继承** | `permissions.js:37-40`（`room.permission ?? bot.permission`） |
| 路径 | 仅在显式传 `workdir` 时校验落在群目录内 | `bot-tasks.js:378-384` |

结论：**所谓"子 agent 只能缩小不能提权"目前是提示词自律，不是硬隔离。** 父是 `danger-full-access`，子就是 `danger-full-access`。

**可做且不需要改 DSH 的半硬隔离**：

1. 子 Session 目录设到允许的子目录
2. `permissionPresets.set(sessionId, 'workspace-write')`（现成 `setPreset`）
3. 工具白名单：`agent.ctx.tools.restrict({ deny })` + `ctx.tools.guard`

注意：`workspace-write` 是**写**沙箱，不是读隔离；memory 仍然共享。

**MVP 折中**：承认软隔离，靠**产物端校验**兜底——引擎只认登记在 `meta.json` 且落在 `runs/<runId>/` 下的工件，子 agent 写到别处的产出不采信。v1.1 再上路径沙箱。

### 4.4 会话与目录

- 每个 Task Agent：一个 DSH Session + 一个目录 `runs/<runId>/<node>/`
- 每个 Worker：一个 DSH Session（若嵌套开启）+ 自己子目录
- Session 丢失不等于数据丢失：状态以事件为准（§5.4 重建）

---

## 5. 状态模型（事件溯源）

### 5.1 事件日志

`runs/<runId>/events.jsonl`，只追加，一行一事件：

```json
{"seq":1,"at":"...","kind":"run.created","by":"conductor","payload":{...}}
{"seq":2,"at":"...","kind":"node.activated","by":"engine","payload":{"node":"S1"}}
{"seq":3,"at":"...","kind":"task.spawned","by":"engine","payload":{"node":"S1","taskId":"t-3"}}
{"seq":4,"at":"...","kind":"artifact.registered","by":"adapter","payload":{"node":"S1","path":"prd.md","sha256":"..."}}
{"seq":5,"at":"...","kind":"task.reported","by":"task:t-3","payload":{"node":"S1","kind":"ready"}}
{"seq":6,"at":"...","kind":"gate.signed","by":"human","payload":{"gate":"G1","bound":[...]}}
```

事件类型（v1 全集）：

| kind | 由谁写 | 说明 |
|---|---|---|
| `run.created` / `run.paused` / `run.completed` | conductor | 生命周期 |
| `node.activated` / `node.rejected` / `node.stale` | engine | 节点状态 |
| `task.spawned` / `task.reported` / `task.lost` | engine / task | 任务生命周期 |
| `agent.lost` | adapter | 会话消失（不含重建语义） |
| `rebuild` | engine | 重建动作本身，单独记账 |
| `artifact.registered` / `artifact.changed` | adapter | 工件与 hash |
| `gate.signed` / `gate.rejected` / `gate.reopened` | gate service | 签字 |
| `dialog.sent` / `dialog.closed` | engine | 横向对话 |
| `quota.blocked` | engine | 排队 |

### 5.2 单写者

**引擎是 `run.json` 的唯一写者。** agent 只能 `append(event)`，读永远读 snapshot。

这不是风格问题，是测试证明的：20 个并发提交在"读-改-写"实现下丢了 19 条（`seq 2 !== 21`），预算被击穿（收 20 条、上限 6）。

### 5.3 三条红线

1. **`snapshot(state) == replay(events)`**，任何时刻成立。
2. **`append` 的「查重 → 查预算 → 分配 seq → 落盘」必须在一个不可 await 的临界区里**。最省事是同步写（`appendFileSync`）；一旦 `await appendFile` 再改内存，就复刻丢更新。
3. **事件 id 去重也必须在这个临界区里**，不能"先查后写"。

派生字段（状态、计数、blockedReason）**只能来自事件 payload**，不能用派生时的 wall clock 或 session 句柄。

### 5.4 重建

Task Agent 的会话会因上下文满、崩溃、回收而消失。重建协议：

1. 触发：adapter 检测到 session 不存在（或 `agent.lost`）
2. 引擎发 `rebuild` 事件，`generation + 1`
3. 起新 Session，把 `snapshot` 渲染成上下文（不是重放全部事件）
4. **补投未送达的 inbox 消息**——只投未送达的

**红线**：`rebuild` 是写步骤，不是无副作用的重算。重复重建若重投已送达消息，人补的"改成 X"会被执行两遍。

**`rebuild` 不动 `workers` 配额**：只做 generation+1、换 session、补投。清零重算会变成"反复 rebuild 反复拿 worker"的洗白漏洞。

---

## 6. 引擎 core

### 6.1 边界（硬要求）

`src/host/engine/core.js`：

- **不 import `@deepseek-ai/*`**
- **不直接调用 `Date.now()` / `randomUUID()`**
- **不读文件**

`now` / `ids` / `journal` 全部注入。会话、文件 hash、群消息都在 adapter。core 只返回 **effects**（要发哪些消息、要开哪个 gate、要不要排队），adapter 去执行。

理由只有一个但足够：**20 并发只有在脱离 LLM 会话时才是确定性的**；写进 session 回调，大半用例不可测，进不了 CI。

### 6.2 API

```js
parse(def)                       // 定义 → 校验过的图；环、悬空 needs、同 owner 无祖先关系 → 抛错
start(def, {now, id})            // → 初始 events[]
ready(snapshot)                  // → 可派发节点 id[]
activate(snapshot, nodeId)       // → 事件
report(snapshot, {nodeId, taskId, kind, evidence, artifacts, attention}) 
sign(snapshot, {gateId, decision, note, rejectTarget, bound})  // core 只比对 hash，不计算
rebuild(snapshot, {taskId})      // → 事件（generation+1、补投清单）
dialog(snapshot, {from, to, path, text, budget})  // → 事件或 budgetExceeded
snapshot(events)                 // → 状态
replay(events)                   // 与 snapshot 必须等价
```

### 6.3 effects

core 不直接做事，只返回动作清单，由 adapter 翻译：

```js
{ dispatch: [{taskId, node, agentId, brief}],
  notify:   [{to:'user', level:'gate'|'incident'|'milestone', text}],
  openGate: [{gateId, ask, binds}],
  enqueue:  [{nodeId, reason:'quota'}],
  requeue:  [{nodeId}] }
```

### 6.4 错误模型

| 错误 | 含义 | 处理 |
|---|---|---|
| `GateNotSignable` | agent 试图 pass gate | 拒绝 + `node.rejected` 审计 |
| `IllegalTransition` | 目标不在可流转集合 | 拒绝 + 返回可选集合 |
| `DoDNotMet` | 机器校验不过 | 拒绝流转，返回缺哪项 |
| `BudgetExceeded` | 对话/配额/token 超限 | 升级给角色 Agent |
| `StaleArtifact` | 签字绑定的 hash 变了 | gate 回 open，下游 stale |

---

## 7. 工作流定义

### 7.1 形态

一份 YAML，落在 `<projectRoot>/.dsh/pipeline/<name>.yaml`，随代码进 git。

```yaml
pipeline: product-full
version: 1
quota:
  tasksPerAgent: 20      # 上限 30
  workersPerTask: 4      # 上限 8
  depth: 3               # 上限 4
gates: [G1, G2G3, G6, G7]
nodes:
  - id: S1-product
    owner: 产品
    needs: [S0-intake]
    outputs: [prd.md, acceptance.yaml, scope.md]
    dod:
      machine:
        - cmd: "node tools/check-acceptance.mjs acceptance.yaml"
        - file: prd.md
        - assert: "acceptanceCount >= 1"

  - id: S1-review-test          # 预审，不带 gate
    owner: 测试
    needs: [S1-product]
    kind: review
    outputs: [reviews/S1-testable.md]
    dod:
      machine:
        - file: reviews/S1-testable.md
        - assert: "untestableItems != null"   # 必须给出"不可测条目"清单

  - id: S1-gate
    kind: gate
    needs: [S1-product, S1-review-test]
    approver: human
    binds: [prd.md, acceptance.yaml]
    rejectTargets: [S0-intake, S1-product]
    ask: [范围对不对, 验收覆盖够不够, 明确不做什么]
```

### 7.2 节点 kind

| kind | owner | 产出 | 能否被 agent pass | 用途 |
|---|---|---|---|---|
| `work` | 有 | 是 | 能（DoD 全过） | 正常步骤 |
| `review` | 有 | 是（评审意见） | 能 | 预审，给 gate 提供证据 |
| `gate` | **无** | 否 | **永远不能** | 人签 |

### 7.3 DoD 只有一类：机器可验

产品结论（已采纳）：**不存在"human DoD"**。三类分流：

1. **能写成返回 0/1 的命令或 schema 校验** → `dod.machine`
2. **机器验不了、但决定要不要继续投钱/上线** → `gate.ask`，人签
3. **两者都不是** → 删掉。那只是描述，不是验收

反例与翻译示范：

| 模糊说法 | 翻译成 |
|---|---|
| 验收覆盖完整 | 每条 acceptance 被至少一个测试节点引用，引用数=0 即失败 |
| 关键路径没断点 | 每个 acceptance id 有界面映射，且图可达性通过 |
| 剩余缺陷可接受 | 缺陷计数由机器出，人只看数字决定收不收 |

**为什么不留 human DoD**：它一定会挂到预审节点上，而预审节点是 agent——结果变成 agent 替人做判断，人只是盖章。

### 7.4 可流转集合

```
可流转集合 = 定义里的出边 ∪ 回退白名单（rejectTargets 的反向）
```

Task Agent 从中选一个并给理由，引擎校验后落盘。**跳步、越级、凭空新增节点一律非法。**

### 7.5 四个硬门禁

用四条判据推：① 不可逆或回滚成本高于返工；② 这一版定义后面全部工作的范围；③ 错误只能靠人发现；④ 有对外承诺。

| 门禁 | 位置 | 判据命中 |
|---|---|---|
| **G1** | PRD 之后 | ② 范围、④ 对客户的承诺 |
| **G2+G3** | 设计+契约之后（合并一次） | ① 数据模型不可逆、② 契约定义实现范围 |
| **G6** | 验证之后 | ③ 剩余缺陷可接受度只能人判、④ 上线承诺 |
| **G7** | 发布之前 | ① 发布不可逆、④ 对外 |

**G5（合并前）降为可选、默认关**：回滚一次 merge 很便宜，不满足 ①；代码质量靠 agent 评审 + CI 就够。

---

## 8. 门禁

### 8.1 签字与 hash

1. gate 变 `open`（needs 全 passed）
2. Gate Service 对 `binds` 里每个文件算 sha256
3. 人签：写入 `{by, at, note, bound:[{path, sha256}]}`
4. 之后再进这个 gate 或过门时重算，**hash 不一致 → gate 回 open，下游全部 stale**

core 只比对 hash，不计算——计算在 adapter/校验脚本。

### 8.2 驳回

- 只能从 `rejectTargets` 白名单里选，不许乱指
- 选中目标及其传递后代 → `stale`，已签的 gate 清掉 decision
- 必须带结构化理由 + 指向具体条目（acceptance id / 缺陷 id / 行号）
- "再改改"等于没驳回，拒收

### 8.3 gate 拒绝机器上报

`task.reported` 和 `node.updated` 打到 gate 节点上必须被拒，并留 `node.rejected` 审计，状态不动。这条是 core 用例，不是 adapter 的事。

### 8.4 等待期间的工件变更

gate 等人签可能等几天。期间上游工件被改：

| 情况 | 处理 |
|---|---|
| 签之前被改 | 重算 hash，卡片上标注"工件已变更，请重新确认" |
| 签之后被改 | gate 回 open，通知已签人"你签的那版被改了"，附 diff 摘要 |

**不允许静默沿用旧签字。**

---

## 9. 横向对话

### 9.1 消息与因果链

Task Agent 之间的对话**必须经引擎中转**，理由三个：限流、审计、防死循环。

每条对话带 `path`（因果链）：

- `path[0]` 是根消息 id
- 逐段边必须在日志里真实存在
- `path.at(-1) === from`
- **只有 `to ∈ path` 才算环**；reply 不参与环判定

> 只校验 `to ∈ path` 等于信任调用方——必须额外校验"这条链是真实边链"，否则伪造一条短 path 就能绕开环检测。

### 9.2 预算

| 预算 | 默认 | 超限 |
|---|---|---|
| 单条对话链最大轮数 | 6 | 强制升级给角色 Agent |
| 每对 Task 每日消息数 | 20 | 拒绝，提示走角色 Agent |
| 每 Task 每日对话总数 | 60 | 同上 |

### 9.3 升级

`BudgetExceeded` 不是错误，是信号：两个 Task 谈不拢，交给角色 Agent 裁决；角色 Agent 也裁不了，上 Conductor，再上人（走 §11 的决定通道）。

---

## 10. 失败、恢复与责任

### 10.1 责任阶梯

| 谁失败 | 谁处置 | 手段 |
|---|---|---|
| Worker | Task Agent | 重试 → 换拆法 → 上报 |
| Task Agent | 角色 Agent | 重建 → 重派 → 换角色 → 上报 |
| 角色 Agent | Conductor | 上报人（结构化 attention） |

引擎只管配额和超时，不碰业务语义。

### 10.2 重试策略

- 同一步骤最多 3 次，退避 30s / 2min / 10min
- 3 次失败 → 换拆法（新 Task Agent）
- 换拆法再失败 → 上报，附三次的错误摘要（不是日志）
- 重试计入配额，不计入"失败次数"的语义以外的东西

### 10.3 卡死检测

`task.lost` / `agent.lost` 与"卡死"不同：

| 现象 | 判定 | 动作 |
|---|---|---|
| session 不存在 | `agent.lost` | 重建 |
| 有 session 但 N 分钟无事件 | 卡死 | 上报 + 面板转红 |
| 有 session 正在跑长命令 | 正常 | 不打扰（后台任务有时限） |

后台工作单轮上限定为 30 分钟（对齐 superagent）；超时杀作业并记为 `blocked`。

---

## 11. 交付、打断与面板

### 11.1 三个通道

| 通道 | 会响 | 触发条件 | 出口 |
|---|---|---|---|
| **打断** | 是 | 门禁到点 / 事故 / 需要决定或授权 | 主 agent 会话 |
| **汇报** | 否 | 里程碑完成、结果可评审 | 主 agent 会话，不需要回应 |
| **面板** | 否 | 一切状态 | 工作流视图 |

用户结论：**汇报不阻塞**——发了不等回应，流程照跑。阻塞入口只有门禁。

### 11.2 每条消息的规矩

1. **删掉检验**：删掉这一句，人还能不能理解结果、做该做的动作？不能就删。
2. **100 词上限**（含链接）。
3. **有没有可做的动作**？没有就进面板，不单独发。
4. **两段式**：受理时一句"在改 X"（≤20 字），完成时一句结果 + 链接；中间沉默。
5. **送达即事实**：排队不等于送达，记 `{delivered_at, retried}`。

### 11.3 面板

**首屏硬约束：≤5 行。**

```
等你签 2 · 卡住 3 · 配额排队 1 · 在跑 9 · 预算 41%
```

顺序按人能处理的速度：等你签 → 失败待处置 → 上游卡住（折叠）→ 配额排队 → 超时无进展。"正常在跑"只出数字，不占行。

- **`blockedReason` 是枚举，由引擎从事件重算**，agent 不许自报
- 同一根因的节点**不单列**，折成一行"挡了 4 个"，点开看名单
- "等你签"按 **等待时长 × 下游节点数** 排序
- 颜色三档：红（要你动手）/ 黄（要关注）/ 灰（正常）

**验收方法**：拿真实 20-Task run 做闭眼测试——打开 5 秒内能说出"现在只有 G3 卡着，签了它 4 个节点会起来"，否则是折叠规则错了，不是 UI 问题。

---

## 12. 与 DS-Bot 集成

### 12.1 房间归属：两条路，选 A

`goalDrive` 只在 `room.goal.status === 'active'` 时有动作，不会凭空运行；冲突不是函数，是**一个房间只能有一个驱动者**。四个咬合点：

1. 群 prompt 注入（`groups.js:883`）
2. 每轮 + 每次 turn 结束都调 `goalDrive` / `goalSettled`（`groups.js:1899`、`turns.js:1014/1141/1564`）
3. goal relay 和引擎派工共用同一个 room Session 队列
4. UI 只有一个 `room.goal` 槽（`client/header.js:105`、`details-drawer.js:210`）

| 方案 | 做法 | 代价 | 结论 |
|---|---|---|---|
| **A（推荐）** | `room.goal` 扩成引擎的物化视图，复用 `goal-control` 的签字与面板；禁用 agent 的 `group_goal`，保证 host 唯一写者 | 要改 goals.js 的数据结构 | 签字 UI 和面板白拿 |
| B | 工作流房间禁原生 goal，引擎自建 run.json、面板、驱动器 | 两套状态机、两套 UI、两个签字入口 | 不推荐 |

**不能两套都开**：`post.goal` 失效判定（`groups.js:1751`）和 `goalRevision` 会抢同一条队列。

### 12.2 需要改的 host 点（不是配置，是代码）

| # | 位置 | 改什么 | 为什么 |
|---|---|---|---|
| 1 | `bot-tasks.js:357-358` | 放开"父是 task"的守卫，传 `depth` / `parentTaskId` | 三层嵌套今天被硬禁 |
| 2 | `bot-tasks.js:1275` | 嵌套时允许受限的 `task_*` | 否则 Task 无法拆 Worker |
| 3 | `bot-tasks.js` | 子 agent 加全局配额与排队 | 目前无任何并发上限 |
| 4 | `permissions.js` | 子会话改 `workspace-write` + 目录限定 | 现在全继承父权限 |
| 5 | `goals.js` | 采用方案 A 时：`goal` 结构与引擎对齐 | 避免两套状态机 |
| 6 | `tools.js` | 子 agent 工具白名单走 `restrict/guard` | 目前只靠 prompt |

### 12.3 adapter 职责

| 职责 | 说明 |
|---|---|
| 派单 | 把 `effects.dispatch` 翻译成群消息 / 建 Session |
| 收报 | 把 Task Agent 的报告翻译成 `task.reported` 事件 |
| 算 hash | 工件落盘后算 sha256，发 `artifact.registered` |
| 渲染 | 把 `snapshot` 渲染成面板与门禁卡 |
| 投递 | 推送、送达确认、重试 |
| 检测丢失 | session 消失时发 `agent.lost` |

adapter **不判断流程语义**，也不修改状态。

### 12.4 seam 测试

只保留**一条** DS-Bot 边界的 seam 测试：`goal-control` → adapter 事件。其余全部下沉到 `test/engine/`，用 `node --test` 直接跑，不加载 harness。

> 不要在 `group_goal` 和引擎各留一套用例——两套实现必然漂移。

---

## 13. 成本模型

### 13.1 会话数

默认配额下理论并发：`6 角色 × (1 + 20 Task + 80 Worker) = 606` 个会话；全开上限 1626。

### 13.2 token 放大

`startTask` 默认走 `sessionController.fork`（`parts.js:2196`），**父会话完整历史会带进子会话**。子会话数一多，token 随会话数近似线性放大——这是比会话数更贵的一项。

**对策**：Task Agent 的初始上下文不用 fork，改用 `snapshot` 渲染的摘要（节点目标、上游工件清单、DoD、可流转集合）。实验证明不了收益之前，先用摘要。

### 13.3 控制手段

| 手段 | 作用点 | 效果 |
|---|---|---|
| 全局轮次门（8–16） | 引擎调度 | 压住峰值并发 |
| 每 Run token 预算 + 熔断 | 引擎 | 超支暂停并上报 |
| 摘要渲染替代 fork | adapter | 大幅降低单会话 token |
| rebuild 不重放 | 引擎 | 避免重建时的二次放大 |
| 对话预算（§9.2） | 引擎 | 防 agent 之间无穷聊 |

---

## 14. 验收标准

### 14.1 引擎契约（14 条）

`test/engine/engine.contract.test.js`，`node --test` 直接跑，不加载 harness。

| # | 覆盖 |
|---|---|
| ① | 单写者：`snapshot == replay` |
| ② | 20 并发提交不丢更新（`seq` 连续） |
| ③ | 预算在并发下不被击穿 |
| ④ | rebuild 只投未送达 |
| ⑤ | rebuild 不改 workers |
| ⑥ | 环检测：真实链成环才判环 |
| ⑦ | 扇出不误判（A→B、A→C、B→C） |
| ⑧ | 非法跳步被拒 |
| ⑨ | DoD 不过不能流转 |
| ⑩ | gate 拒绝 pass |
| ⑪ | stale 按边传播 |
| ⑫ | 并发对话按 pair 计数 |
| ⑬ | 伪造短 `path` 绕环被拒 |
| ⑭ | gate 拒绝机器上报并留 `node.rejected` |

### 14.2 反向自检

把引擎换成"读-改-写"的朴素实现，**必须红**。当前结果：朴素实现 10 红 / 4 绿，说明断言有牙。

### 14.3 seam 测试

`goal-control → adapter` 一条，只验边界翻译，不重复引擎语义。

### 14.4 端到端

拿一个真实小项目跑 S0→S7：至少一次门禁驳回、一次工件被改导致签字失效、一次 Task Agent 会话被杀后重建。

### 14.5 面板

20-Task run 闭眼测试（§11.3）。

---

## 15. 里程碑

| 阶段 | 内容 | 出口条件 |
|---|---|---|
| **M0** | engine core：事件、图、状态、配额、对话 | 14 条契约全绿 |
| **M1** | adapter + 单 Run 两层跑通（角色 → Task，Task 自己干活） | 一个真实任务跑完，状态可回放 |
| **M2** | 门禁 + hash + 面板 | 四个硬门禁可签、可驳、可回滚 |
| **M3** | 嵌套（Task → Worker）+ 权限沙箱 | 改 host 五处，嵌套三层跑通 |
| **M4** | 多 Run 排队、对话预算调优 | 两个 Run 同时排队不互相饿死 |

M1 之前不改 `goals.js`（除方案 A 的只读适配）。

---

## 16. 风险登记

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | 三层嵌套被 DSH 硬禁 | 高 | M3 改 host；MVP 用两层 |
| R2 | 子 agent 权限是软隔离 | 中 | 产物端校验兜底；M3 加沙箱 |
| R3 | 606 会话的 token 成本 | 高 | 全局门 + 预算熔断 + 摘要渲染 |
| R4 | 方案 A 要动 goals.js | 中 | 先只读适配，写操作仍归 host |
| R5 | 上下文 fork 放大 | 高 | 摘要渲染替代 fork |
| R6 | DSH 升级破坏 hook 点 | 中 | 锁版本，改点集中登记在 §12.2 |
| R7 | gate 长期无人签，流程僵死 | 中 | 超时提醒 + 可暂停不阻塞其他分支 |

---

## 17. 待拍板

| # | 问题 | 选项 | 建议 |
|---|---|---|---|
| 1 | 房间归属 | A（room.goal 作物化视图）/ B（禁原生 goal） | **A**，签字 UI 和面板白拿 |
| 2 | 全局门初值 | 8 / 12 / 16 | 先 8，压测后调 |
| 3 | G5 合并前门禁 | 必需 / 可选默认关 | **可选默认关** |
| 4 | MVP 是否接受两层 | 接受嵌套延后 / 等 M3 一起上 | **接受延后** |
| 5 | 路径深度 | 3 / 4 | 默认 3，配置可到 4 |

---

## 18. 代码结构

```
ds-bot/src/host/engine/
  core.js        // 纯函数：图、状态、配额、对话、DoD
  graph.js       // 解析与校验
  events.js      // 事件类型与 seq 分配（同步临界区）
  gates.js       // 签字、hash 比对、stale 传播
  dialog.js      // path 校验、预算、环检测
  quota.js       // 三层配额 + 全局门
ds-bot/src/host/engine-adapter.js   // effects → 群消息 / Session / 面板
ds-bot/test/engine/                 // 14 条契约 + seam
.dsh/pipeline/<name>.yaml           // 工作流定义
runs/<runId>/                       // 事件、工件、meta.json
```
