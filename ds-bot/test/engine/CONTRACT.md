# `test/engine` 契约与结果（M0）

25 条行为用例（①–㉕）+ X1 静态扫描，全部落在 `ds-bot/test/engine/`，`node --test` 直接跑，不加载 harness。

```sh
npm run test:engine                    # 26 条
node test/engine/coverage.mjs          # §14.1 的表（由测试文件生成）
node test/engine/coverage.mjs --check  # 编号缺失/重复即退出 1
```

**当前结果：26/26 绿**（feat/m0-engine，core 已落地）。

## 一、对接方式（已按实现定型）

| 项 | 实现 |
|---|---|
| 状态入口 | `journal.createJournal({dir, now})` → `load() / commit(state => events) / append(event) / snapshot() / replay() / events()` |
| 纯函数 | `core.{parse,start,ready,activate,report,sign,rebuild,userMessage,deliver,answerAttention,peer,changeArtifact}`，入参 snapshot，出参 `events[]`（数组上挂 `accepted/reason/rebuilt/redeliver/...`） |
| 拒绝 | 两种都在：非法调用 `throw EngineError`（读 `.code`）；gate 机器上报和 peer 预算/环返回 `[node.rejected]` / `[peer.rejected]`（读 `reason`）。`harness.attempt()` 把两者归一成 `{error:{code,reason}}` |
| 启动 | `start` 只出 `run.started`；根节点由 `ready(state)` 取、`activate(state,id)` 起。测试的 `started()` 模拟适配器完成这一步 |
| task id | `节点id#尝试次`（如 `A#1`），由 `activate` 生成；测试用 `w.taskIdOf(nodeId)`，不手写 |
| report | `{nodeId, taskId?, kind, evidence, artifacts, checks, forbidden, review, attention, id?}`；一次覆盖 DoD、闭合、review。带 `id` 时每个事件打 `<id>:<n>`，整批重投一条不写 |
| 事件名 | 测试从 `events.EVENT` 取常量，不手写字符串 |

`harness.js` 是唯一的适配层：import 路径、journal 调用、`nodes/tasks/gates/pairs/escalations` 字段都只在那里出现。改字段只改这一处。

## 二、用例里两处有意的"抬高/绕开"

1. **② 把 `quota.globalRunning` 抬到 20。** 默认全局门是 8，20 个 Task 同时起本来就会被门挡住——那是 ③ 要验的调度行为，不是 ② 要验的丢更新。② 验的是单写者在 20 个并发提交下一条不丢，所以在 fixture 里显式抬高，测试标题里写清。
2. **gate 的 report 不带 taskId。** gate 没有 task；`harness.report()` 对 gate 自动省略，避免测试替实现造一个假任务。

## 三、review 独立性（已由开发定稿）

我先按 §7.4 ③ 在 `graph.js` 补了校验，开发 review 后收窄到 `reviewOf` 并提交 `3a4dae6`：

- `reviewOf` 缺失、指向不存在节点、不在 `needs` 里、指向 gate、或 `reviewer.owner == 被审.owner` → `IllegalGraph`；
- 多 need 的 review 只审一个目标时不被误伤；
- `㉑` 的自审断言原样通过。

## 三之二、report 的 id 与重试

`report(..., {id})` 会给整批事件打 `<id>:<n>`；同一 id 的 report 再交一次，journal 全批判重，seq 与事件数都不变。`⑭` 用 gate 上的越权上报测了这条端到端重试；`②` 仍覆盖 `append`/`commit` 两层的去重。

## 四、反向自检（已做，按变异法）

不重写整套笨引擎，直接打断三条真实分支，确认对应用例单独变红：

| 变异 | 被打断的实现 | 结果 |
|---|---|---|
| 去掉 `journal.commit` 的 id 去重 | 同一批里两条同 id 事件 | 仅 ② 红 |
| 签字不比对已登记 hash | `gates.sign` 的 registered 比较 | 仅 ⑯ 红 |
| 对话不查 pair 预算 | `dialog.peer` 的 pair-limit | 仅 ③ 红 |

第一轮变异时 ②/⑯ 还是绿的——说明原断言没打到真实分支（② 只测了 `append` 的去重、⑯ 的门已 passed 根本走不到 hash 比对）。补强后才出现上表结果。这就是"反向自检不能只写在文档里"的意思。

仍待做：换成完整"读-改-写"笨引擎的整套自检（§14.2 白名单），以及 `goal-control → adapter` 的 seam 测试（M1，与 `onTaskEvent` 一起）。
