# dsh-fullagent 架构 v3

一句话：**工作流是一个群，角色 agent 只派活，每个任务由一个 Task Agent 自己带着干。**

## 1. 核心变化

| v2 | v3 |
|---|---|
| Task 是一个数据对象，agent 拆子 agent 干活 | **Task 就是一个子 agent（Task Agent）**，它管这条任务的对话、拆解和验收 |
| 横向对话：agent 之间聊 | **Task Agent 之间聊**，各自有上下文，能协商接口 |
| 子 agent 失败没人认 | **谁派谁负责**，三级上溯 |

## 2. 三层运行时

| 层 | 是什么 | 干什么 | 配额 |
|---|---|---|---|
| Manager | 角色 Agent（产品/UIUX/前端/后端/测试/运维） | 只判断：接不接、派给谁、验收后决定流转 | 同时持有 Task 默认 20 / 上限 30 |
| Task | Task Agent，一个任务一个 | 管这条任务的对话、拆 worker、验收、上报、和别的 Task Agent 协商 | 每 Task 的 worker 默认 4 / 上限 8 |
| Executor | Worker | 真正干活，可再拆一层 | 深度默认 3 层（角色→Task→Worker），可配到 4 |

**每层各自计数**，不是一个全局数字。子层预算从父层剩余里扣，默认拿一半，最少 1。授权只能继承不能提权。

## 3. 流转

引擎算「可流转集合 = 出边 ∪ 回退白名单」，Task Agent 在里面选一个并给理由，引擎校验后落盘：

- 自主：继续完善 / 向下流转 / 向上反馈
- 不失控：去哪都在定义里
- 可审计：`{from, to, by, reason, at}`

## 4. 横向对话

两个 Task 之间要协商接口（前端问后端"这个字段必填吗"），走 **Task Agent ↔ Task Agent**：

- 各自有上下文，不用经角色 agent 转述
- **必须经引擎中转**：引擎限流、记审计、防死循环（A 问 B、B 问 A 的环）
- 对话记录进 `events.jsonl`，不污染 `run.json`

## 5. 失败责任

谁派谁负责，逐级上溯：

| 谁失败 | 谁处置 | 处置手段 |
|---|---|---|
| Worker | Task Agent | 重试 → 换拆法 → 上报角色 agent |
| Task Agent | 角色 Agent | 重新派 Task → 换角色 → 上报 Conductor |
| 角色 Agent | Conductor | 上报人（结构化 attention） |

引擎只管配额和超时，不碰业务语义。

## 6. 完成判定

agent 说"做完了"不算。每个节点在定义里写 DoD，引擎按机器口径验：工件存在且 hash 对得上、必测命令跑过、必填字段齐。验不过只能继续或上报。

## 7. 门禁

预审是节点、gate 只能人签、签字绑 hash、驳回只能选白名单目标、下游 stale。

## 8. 数据模型

```
runs/<runId>/
  run.json       # 定义 + 状态 + 流转记录 + 签字记录 + policyVersion + 配额
  events.jsonl   # 审计：流转、签字、横向对话、子 agent 起停
  <node>/
    工件
    meta.json    # owner(taskAgentId), stage, inputs[], artifacts[{path,sha256}], workers[]
```

群的会话是现场，`run.json` 是事实。两个视图：群聊视图给人读，工作流视图给人看进度。

## 9. 与 DS-Bot 的映射

| DS-Bot | dsh-fullagent |
|---|---|
| 加 Bot（`create_bot`） | 加角色 Agent |
| 建群（`create_group`） | 建工作流（群 + 规则） |
| `task_start` | Task Agent（每个任务一个） |
| 子 agent 再拆 | Worker |
| 群消息 | 现场；不进 run.json |

**不改 `goals.js`**，工作流走自己的引擎。

## 10. 从 dsh-superagent 借的

| 借的 | 落到哪 |
|---|---|
| Mandate 授权：只能缩小 | `Task.mandate` |
| 阶段按"在等什么"命名（7 态） | `node.stage` |
| Attention 结构化（带 id + 确切问题） | `Report.attention` |
| 线程订阅：人补一句话自动到承担者 | **Task Agent 天然就是线程所有者** |
| 交还（handed_back + 理由） | `Report.kind = handback` |
| 槽位 + 给人的额外槽 | 配额里预留 1 个 |
| ack 与 result 分离，100 词上限 | 两段消息 |
| 策略版本化 | `run.policyVersion` |
| 目录隔离 + 后台时限 | `Task.dir` + 时限 |

## 11. 不借的

- Source / Trigger / Eval 事件驱动：他们被外部事件源驱动，我们是人驱动
- admission 三格表：我们只有一个入口，没有名单问题
- 隐藏 worker：我们要现场可见

## 12. 未决

1. Task Agent 回收时机：node 结束即回收，还是保留到 run 结束（保留可复用上下文，但会话会堆）
2. 横向对话的限流与环检测：深度、条数、超时怎么定
3. 群视图与工作流视图：同源两视图，还是工作流视图独立成页
