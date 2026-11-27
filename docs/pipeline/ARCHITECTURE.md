# dsh-fullagent 架构 v2.1

一句话：**工作流是一个群，agent 是管理者，干活的永远是子 agent。**

## 1. 三个抽象

| 原来的想法 | 现在的做法 |
|---|---|
| pipeline 是一份 DAG 定义 | **工作流 = 群（容器）+ 流转规则**；DAG 只是规则的一部分 |
| agent 自己干活 | **agent 只拆解、判断、流转**；活由子 agent 并行干 |
| 引擎把任务派给 bot | 引擎维护规则与判定；**派给 agent 的是 Task，不是活** |

## 2. 核心概念

| 概念 | 是什么 | 边界 |
|---|---|---|
| Agent | 长驻 DSH Session，一个角色 | 只做判断：拆解、验收子 agent 结果、决定继续/流转/上报 |
| Workflow | 一个群 + 一份流转规则 | 成员、节点与依赖、每节点 DoD、门禁、可流转边 |
| Run | 工作流的一次执行 | 一个 run 一个群、一个 `runs/<runId>/` |
| Task | 引擎派给 agent 的一件事 | 带 nodeId、输入工件、DoD、授权、可流转集合 |
| Subtask | agent 用 `task_start` 起的子 agent | 可再拆；产物必须登记到 `meta.json` 才算数 |
| Report | 子 agent → agent → 引擎 | 三级回传，每级可改判 |
| Gate | 人签 | agent 永远 pass 不了 |
| Artifact | runs/ 里的文件 | 唯一真源，hash 绑签字 |

## 3. 流转模型：可流转集合

引擎不替 agent 做决定，也不让它随便走。每次 agent 交回结果，引擎算出它**现在能去哪**：

```
可流转集合 = 定义里的出边 ∪ 回退目标（白名单）
```

agent 必须从中选一个并给理由，引擎校验合法才落盘。所以：

- **自主**：可以选"继续完善""向下流转""向上反馈"
- **不失控**：去哪都在定义里，不能凭空跳步
- **可审计**：每次流转记 `{from, to, by, reason, at}`

## 4. 为什么可以共用 agent

因为 agent 不亲自干活，它只是一个管理者会话；真正占用时间的是子 agent。所以同一个角色 agent 可以同时服务多个工作流（每个 Run 给它一个 Task），并行度由子 agent 提供，不由 agent 数量提供。

代价是**路由必须带 taskId**：agent 报告时必须说明这是哪个 Run 的哪个 Task，否则引擎不知道往哪儿落。

## 5. 完成的判定权在引擎

agent 说"做完了"不算。每个节点在定义里写 DoD，引擎按机器口径验：

- 工件存在且 hash 对得上
- 必须的测试命令跑过、结果达标
- 必填字段齐（如 acceptance id 唯一、非目标存在）

验不过就只能继续完善或向上反馈，不能流转。

## 6. 门禁

预审是节点、gate 只能人签、签字绑 hash、驳回只能选白名单目标、下游 stale。

## 7. 数据模型

```
runs/<runId>/
  run.json       # 工作流定义 + 状态 + 流转记录 + 签字记录 + policyVersion
  events.jsonl   # 只追加的审计流水
  <node>/
    工件
    meta.json    # owner, taskId, stage, inputs[], artifacts[{path,sha256}], subtasks[]
```

群的会话是"现场"，`run.json` 是"事实"。两者渲染成两个视图：群聊视图给人读，工作流视图给人看进度。

## 8. 与 DS-Bot 的映射

| DS-Bot | dsh-fullagent |
|---|---|
| 加 Bot（`create_bot`） | 加 Agent（动态，带角色/skill/MCP/模型） |
| 建群（`create_group`） | 建工作流（群 + 规则） |
| 群目标（线性阶段） | 工作流的流转规则（图 + 门禁 + DoD） |
| `task_start` | 子 agent（Executor 层） |
| 群消息 | 现场；不进 run.json |

**不改 `goals.js`**：群目标保持线性，工作流走自己的引擎。

## 9. 子 agent 的权限与配额（已定）

- **可再拆**：是。默认最多 2 层（agent → 子 agent → 孙 agent），可配 1–3 层。
- **并发**：每个 Task 的直属子 agent 默认 4，上限 8。
- **每层各自计数**：不是一个全局数字。否则一个 agent 用满，别人就没得用。
- **预算共享**：token/时间从父 Task 的预算里扣；子层默认拿父层剩余的一半，最少 1。
- **只能继承不能提权**：子 agent 的授权（目录、工具、配额）只能比父小，不能大。
- **回收**：Task 结束即回收子 agent 的工具与目录；产物只有被父 agent 登记到 meta.json 才算数。
- **到顶必须上报**：深度到顶或配额用尽，只能向上反馈，不许静默改做。

## 10. 从 dsh-superagent 借的 9 条

| 借的 | 他们怎么做 | 我们缺什么 | 落到哪 |
|---|---|---|---|
| Mandate 授权 | Ticket 带 scope 和策略版本，任何人只能缩小 | Task 没写"能给多大范围" | `Task.mandate` |
| 阶段按"在等什么"命名 | person/answer、person/review、blocked、failed、queued、idle、working | 我们的 active 看不出为什么不动 | `node.stage` |
| Attention 结构化 | 必须带 ticket_id + 确切问题，不许从报告自由文本里猜 | 向上反馈现在是自由文本 | `Report.attention` |
| 线程订阅 | 人在原 thread 补一句，自动送到承担者 | 群里补一句没人接，Conductor 得重新理解 | Thread → Task 订阅 |
| 交还（handed_back） | 超出范围就交还并说明理由，由编排器重路由 | 没有"这不该我做"的正规路径 | `Report.kind = handback` |
| 槽位 + 给人的额外槽 | 并发满时人的消息仍能插进来 | 并发一满，你就喊不动它 | 预留 1 个槽给人 |
| ack 与 result 分离 | 先一句"在改 X"，完成再报结果，100 词硬上限 | 现在要么沉默要么一次报一堆 | 两段消息 + 字数上限 |
| 策略版本化 | 规则改了不吊销在跑的授权，只送达 | 改 DoD 时在跑的 run 怎么办没定义 | `run.policyVersion` |
| 目录隔离 + 后台时限 | 每 Ticket 一个目录，后台工作 30 分钟上限 | 子 agent 跑飞没人收 | `Task.dir` + 时限 |

## 11. 不借的 3 条

- **Source / Trigger / Eval 事件驱动模型**：他们被外部事件源（飞书、GitHub）驱动，我们是人驱动的流程，套过来只是多一层抽象。
- **admission 三格表**：他们要在意"谁在这个群里能 @ 我"，我们只有一个入口，不存在名单问题。
- **隐藏 worker**：他们把 worker 对用户藏起来，我们要"现场可见"——群就是现场。

## 12. 未决

1. 群视图与工作流视图：同源两视图，还是工作流视图独立成页
2. 子 agent 失败的三级处置（重试 → 换拆法 → 上报）由谁执行：agent 还是引擎
3. Task 之间要不要允许"横向对话"（前端 agent 直接问后端 agent），还是必须经引擎
