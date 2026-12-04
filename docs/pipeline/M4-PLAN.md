# M4 计划：多 Run、全局门与预算

**状态（2026-12-04）**：已完成。四块能力——host 级全局门 + FIFO、token 熔断含「加预算」、横向对话、多 run 总览——全部进 `main`（`03f98ad`）；事件丢失的最终处置已定论（见 `TECHNICAL-DESIGN.md` §10.3）。出口五条见 §7。

**目标**：一个宿主里同时跑多个 run 时不互相打架；横向对话有预算；token 超支能熔断。

**前置**：main 已含 M1–M3b + 真跑批的 15 个修复（85 提交）；run 收尾在 `feat/m4-lifecycle`（`eebbcba`）。

## 1. 现状（M3b 结束时的真实状态）

| 能力 | 现状 | 缺口 |
|---|---|---|
| 每 run 的全局门 | `state.quota.running`，每个 run 各算 8 | **两个房间各 8 → 实际 16**，不是全局 |
| 排队 | `QUOTA_BLOCKED` 标 `blockedReason=quota`，节点仍 pending，下次 pump 重试 | 没有跨 run 的 FIFO 顺序；`QUOTA_RELEASED` 事件存在但没人发 |
| 横向对话预算 | `dialog.js` 已有 `peer()`：pair 20 / root 6 / hop 8 / task 60，路径与根链校验都在 | **没有入口**：task 会话拿不到发消息的工具 |
| token 预算 | 无 | 完全没做 |
| 多 run 隔离 | 每房间一个 adapter + 一个 run 目录 | 原缺口：面板不按 run 分组、同一宿主没有总览。**已解决**：`engine_overview` 多 run 总览（见 `TECHNICAL-DESIGN.md` §11.5） |

## 2. 全局门：从每 run 改到 host 级（决定）

- **host 持有唯一的在跑计数**（`rt.engineGate`），所有 adapter 在 `activate` 前向它申请名额，任务结束时归还；
- 配置：pipeline 里的 `globalRunning` 降级为「该 run 允许的上限」，host 另有一个总上限，实际生效取两者最小值；host 上限默认 **8**，可按机器核数配；
- 排队：拿不到名额 → `QUOTA_BLOCKED`（节点仍 pending）+ `enqueue` 记录申请时刻；每次 pump 按**申请时刻 FIFO** 重试，不是各 run 抢；
- 释放：任务结束/丢失/重建时归还，并补一条 `QUOTA_RELEASED`（事件表已有，一直没发）；
- **不拒绝**：只排队（沿用现有语义），除非超过 host 上限的 3 倍排队深度，才在面板标红提示。

## 3. token 预算与熔断（决定：先做「可见」，再做「熔断」）

- 数据源：DS Bot 每个 task session 的 token 用量（`run-stats`，需确认可按 session 取）；
- adapter 每轮聚合到 `state.budget = { used, limit }`，面板显示百分比（`panel.head.budget` 已有位置）；
- 阈值：80% 发一条非阻塞汇报；100% **熔断**——run 暂停 + 抛一个 attention（`human_decision`），由人决定加预算还是停；
- **不按 agent 自述的 token 数**：只信宿主的用量记录。

## 4. 横向对话（决定：先接入、后调参）

- core 的 `peer()` 不动；补一个工具 `peer_send({ to, text, path })`，只注册给引擎 task 会话；
- 投递由引擎中转：写 `peer.message` 到 events（审计），再 `rt.deliver` 到目标 task 会话；**不让两个 task 直连**；
- 预算是硬的：超 pair/root/hop/task 任一上限 → `PEER_REJECTED`，并把这次拒绝升级给双方的角色 agent（矩阵里已有 `escalations`）；
- 默认值先不调：pair 20 / root 6 / hop 8 / task 60，等真实项目再说。

## 5. 多 run 的总览

- 面板按 run 分组：每个 run 一行（节点数/在跑/卡住/预算），房间详情里仍是单 run 的五行；
- 不动 `panel()` 的纯函数语义，另加一个 `runsPanel(state[])` 的聚合层。

> 最终形态见 `TECHNICAL-DESIGN.md` §11.5：两段渲染（逐个列 + 折叠一行）、行带 `driven` / `open`、行尾补「待答复 N」、对外是 Main-only 的只读工具 `engine_overview`。本节记录的是当时的计划。

## 6. 文件归属

| 谁 | 文件 | 内容 |
|---|---|---|
| 开发 | `engine-host.js` | `rt.engineGate`：全局计数、FIFO 队列、申请/归还 |
| 开发 | `engine/quota.js` `core.js` | 申请/归还的事件化（`QUOTA_RELEASED` 首次落地） |
| 开发 | `engine-adapter.js` | 申请前拦、结束后还、token 聚合、`peer_send` 工具 |
| 测试 | `test/engine/` `test/integration/` | 两 run 共享门、FIFO、超预算熔断、peer 预算拒绝 |
| 产品 | 设计文档 §4.2/§9/§10、`M4-PLAN.md` | 口径与出口 |

## 7. 出口（已全部满足）

- [x] **1. 两个 run 同时跑，在跑任务数不超过 host 上限**（断言总和不超）：真机 `quota.blocked … reason=host-limit running=8 limit=8` 两次，节点停 pending、不失败。
- [x] **2. 排队按申请时刻 FIFO，先申请的先拿到**：空出一个名额时 D5 在 `running=7 limit=8` 仍排队，名额给了更早申请的 C5。
- [x] **3. peer 消息：正常通、超预算被拒且拒绝落 events、升级给角色 agent**：真机口令进 B 的 turn 1（`user/message` seq 27，夹在 `turn/start` 与 `turn/end` 之间）；越限落 `peer.rejected reason=pair-limit`；`escalations` 含 `owner` 与 `toOwner`，房间一条通知。
- [x] **4. token 80% 通知、100% 熔断（run 暂停 + attention）**：81% 一条汇报；`150034/45000` 暂停并抛 budget attention；手算 343509 与引擎读数完全相等。
- [x] **5. 四套全绿 + 真机跑两个 run 验证总上限**：定稿代码上 engine 65/65、integration 92/92、guard 5/5、selftest 34+5、smoke 141、lint 0。

## 8. 已拍板（2026-12-04）

1. **host 总上限按核数**：`clamp(物理核数, 4, 16)`。本机 8 核（6 性能 + 2 能效）→ **8**，与设计文档的默认值一致；换机器自动跟随。
2. **token 预算直接做成熔断**：数据源用宿主 `session/event` 事件流里 `assistant/message` / `assistant/attempt` 的 `data.usage`，按与 `dsh-token-meter` 同一口径折叠（槽位 `turn+step`、同槽替换不累加、`llm/retry-started` 清槽；只算本 run 各席位），可信、不是 agent 自述；80% 发非阻塞汇报，100% **暂停 run + 抛 attention**，由人决定加预算还是停。注意熔断能停调度、停不了在跑回合，实际用量可能过冲，见 `TECHNICAL-DESIGN` §4.6。
