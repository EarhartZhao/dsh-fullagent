# dsh-fullagent 架构 v2

一句话：**工作流是一个群，agent 是管理者，干活的永远是子 agent。**

## 1. 三个抽象变了

| v1 的想法 | v2 的做法 |
|---|---|
| pipeline 是一份 DAG 定义 | **工作流 = 群（容器）+ 流转规则**；DAG 只是规则的一部分 |
| agent 自己干活 | **agent 只拆解、判断、流转**；活由子 agent 并行干 |
| 引擎把任务派给 bot | 引擎维护规则与判定；**派给 agent 的是 Task，不是活** |

## 2. 核心概念

| 概念 | 是什么 | 边界 |
|---|---|---|
| Agent | 长驻 DSH Session，一个角色 | 只做判断：拆解、验收子 agent 结果、决定继续/流转/上报 |
| Workflow | 一个群 + 一份流转规则 | 成员是哪些 agent、节点与依赖、每节点的 DoD、门禁、可流转边 |
| Run | 工作流的一次执行 | 一个 run 一个群、一个 `runs/<runId>/` |
| Task | 引擎派给 agent 的一件事 | 带 nodeId、输入工件、DoD、可流转集合 |
| Subtask | agent 用 `task_start` 起的子 agent | 并行 N 个；产物必须登记到 `meta.json` 才算数 |
| Report | 子 agent → agent → 引擎 | 三级回传，每级可改判 |
| Gate | 人签 | agent 永远 pass 不了 |
| Artifact | runs/ 里的文件 | 唯一真源，hash 绑签字 |

## 3. 流转模型：可流转集合

引擎不替 agent 做决定，也不让它随便走。每次 agent 交回结果，引擎算出它**现在能去哪**：

```
可流转集合 = 定义里的出边 ∪ 回退目标（白名单）
```

agent 必须从中选一个并给理由，引擎校验合法才落盘。所以：

- **自主**：agent 可以选"继续完善""向下流转""向上反馈"
- **不失控**：去哪都在定义里，不能凭空跳步
- **可审计**：每次流转记 `{from, to, by, reason, at}`

## 4. 为什么可以共用 agent

这是 v2 最有价值的一条推论：**之前"一个 bot 一时刻只能持一个 active 节点"的死结解开了。**

因为 agent 不亲自干活，它只是一个管理者会话；真正占用时间的是子 agent。所以同一个角色 agent 可以同时服务多个工作流（每个 Run 给它一个 Task），并行度由子 agent 提供，不由 agent 数量提供。

代价是**路由必须带 taskId**：agent 报告时必须说明这是哪个 Run 的哪个 Task，否则引擎不知道往哪儿落。

## 5. 完成的判定权在引擎

agent 说"做完了"不算。每个节点在定义里写 DoD，引擎按机器的口径验：

- 工件存在且 hash 对得上
- 必须的测试命令跑过、结果达标
- 必填字段齐（如 acceptance id 唯一、非目标存在）

验不过就只能继续完善或向上反馈，不能流转。

## 6. 门禁

不变：预审是节点、gate 只能人签、签字绑 hash、驳回只能选白名单目标、下游 stale。

## 7. 数据模型

```
runs/<runId>/
  run.json       # 工作流定义 + 状态 + 流转记录 + 签字记录
  events.jsonl   # 只追加的审计流水
  <node>/
    工件
    meta.json    # owner, taskId, status, inputs[], artifacts[{path,sha256}], subtasks[]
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

**不改 `goals.js`**：群目标保持线性，工作流走自己的引擎。以后可以把群目标换成引擎驱动，那是第二步。

## 9. 未决

1. 子 agent 能不能再拆子 agent：建议最多两层，且第二层产物必须由父 agent 登记
2. 并发配额：建议引擎给每个 Task 一个子 agent 上限（防一个 agent 起 20 个烧钱）
3. 子 agent 失败怎么办：重试 N 次 → 换拆法 → 上报，三级，不能静默
4. 群视图与工作流视图的关系：同源两视图，还是工作流视图独立成页
