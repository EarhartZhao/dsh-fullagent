# SDLC 阶段与门禁：产品定义 v1

> 本文只定义两件事：**阶段表（谁做、交付什么、谁审、审什么、打回回哪）** 和 **单入口交互（用户只说一句话，其余异步）**。
> 运行时、编排引擎、持久化由开发侧设计；本文给的是编排层必须满足的**业务契约**。

---

## 0. 三条前置判断

1. **角色 ≠ 阶段。** 6 个角色是 6 个长期 Bot；阶段是 Run 里的任务节点。一个角色跨多个阶段（产品参与 S0/S1/S6，测试从 S1 就进场预审），不要造 8 个 Bot 去对应 8 个阶段。
2. **人到手之前必须已经"机器过一遍 + 同行过一遍"。** 否则人就是在帮 agent 做质检，门禁必然退化成盲批。
3. **门禁不审"过程"，只审"这一版工件能不能放行"。** 决策必须绑定工件哈希；工件一动，签字作废。

---

## 1. 阶段表

列说明：**机器 DoD** = 必须机器可校验，不通过根本到不了人；**预审** = 由另一个 agent 交叉审查（自动，不打扰人）；**人审** = 人工闸门，人只看列出的那几条。

| # | 阶段 | 负责 | 交付工件（唯一、落盘、版本化） | 机器 DoD | 预审（agent 交叉审查） | 人审闸门 | 人只看这几件事 |
|---|---|---|---|---|---|---|---|
| S0 | Intake 受理 | Conductor 主笔，Product 参与 | `brief.md`：目标一句话、成功指标、非目标、约束、风险假设 | 目标 ≤1 句；有非目标；有指标；有 owner | Product 反向复述（我理解对了吗） | **G0 目标确认**（轻量，可并入 G1） | 是不是这件事；不做的是什么 |
| S1 | Product 需求 | Product | `prd.md`、`acceptance.yaml`（每条 Given/When/Then + 唯一 id）、`scope.md` | 每条验收标准可解析、可测、有 id；异常/边界/权限/空态全覆盖；埋点需求写好 | **测试**做「可测性审查」；**UX** 做「流程完整性审查」 | **G1 PRD 签字** | 范围对不对；验收标准是否覆盖你真正在意的；明确不做什么 |
| S2 | UX 设计 | UI/UX | `flows.md`（主路径+异常路径）、`wireframes/`、`design-tokens.json`、`a11y-checklist.md` | 每个 acceptance id 有对应界面/状态；空/错/加载态齐全；token 与组件映射；对比度与键盘路径 | **前端**做「可实现性审查」；**产品**做「验收覆盖审查」 | **G2 设计定稿**（可与 G3 合并为一次方案评审） | 关键路径顺不顺；异常态怎么呈现；是否要砍功能 |
| S3 | Architecture 契约 | 后端（架构职责） | `adr/`、`openapi.yaml`、`schema.sql`/`migrations/`、`nfr.md`、`contract-tests/` | OpenAPI 可校验；错误码统一；鉴权/分页/幂等写明；破坏性变更标记；前端可据 mock 开工 | **前端**做「契约可用性审查」；**运维**做「可部署性审查」（依赖、环境变量、迁移可回滚） | **G3 技术契约** | 数据模型对不对；破坏性变更；依赖与成本；上线风险 |
| S4 | Build 实现 | 前端 + 后端（并行，各自 worktree） | 每个 worktree 一个 PR + `build-report.md`（改了什么/怎么验/风险） | lint、typecheck、单测、契约测试全绿；无新增高危依赖；PR 规模在阈值内 | 前端↔后端契约对齐；**Reviewer**（独立 bot 或测试兼）做代码评审 | 无（人只在 G5 出现） | — |
| S5 | Integrate 联调评审 | Conductor 组织，Reviewer 主审 | `review.md`、合并队列、集成环境 URL | 评审者≠作者；集成环境可访问；冒烟通过 | Reviewer bot 出评审意见 | **G5 合并批准** | diff 规模；风险点；要不要拆小 |
| S6 | Verify 验证 | 测试 | `test-plan.md`、`e2e/`、`defects.md`（分级）、`quality-report.md` | 阻断/严重缺陷=0；E2E 覆盖主路径；性能与安全基线；回归通过 | 产品做「验收逐条对照」（acceptance id 打勾） | **G6 质量门禁** | 剩余缺陷能不能接受；覆盖可不可信（自己抽 2 条点一下） |
| S7 | Release 发布 | 运维 | `release-plan.md`（灰度/开关）、`runbook.md`、`rollback.sh`（演练记录）、`monitoring.md` | 回滚演练留痕；监控告警就绪；kill switch 可用；发布窗口确定 | 测试做回归确认；后端做迁移可逆性确认 | **G7 发布批准** | 窗口；灰度比例；回滚能否 5 分钟内完成 |
| S8 | Operate 观察 | 运维 | `release-report.md`、监控快照、事故单、`changelog.md` | 观察窗内错误率/延迟在阈值内 | 监控指标自动判定 | **G8 上线确认**（可自动+抽检，超阈值才叫人） | 只有超阈值时才问 |
| S9 | Retro 复盘 | Conductor | `retro.md` + 记忆更新（哪些假设错了、哪个门禁该合并） | — | — | 无（异步） | — |

**人工闸门只保留 4–5 个必选：G1 PRD、G2+G3 合并、G5 合并、G6 质量、G7 发布。** G0 轻量、G8 自动抽检。超过 6 个必退化。

### 1.1 退回路由（打回回哪）

三种退回语义必须分开，不能都叫"打回"：

| 语义 | 行为 | 典型场景 |
|---|---|---|
| `rework` 同阶段返工 | 只重做本阶段工件，下游不动 | 文字/图/代码质量问题 |
| `upstream` 回上游 | 指定回到某阶段；该阶段之后所有已批准工件标 `stale`，下游 Stage 回 `pending`，重新过闸（未受影响的产物可复用） | 需求理解错、契约错、设计错 |
| `abort` 终止/重开 | Run 结束，工件留档；新 Run 从 S0 起 | 方向性否定 |

按门禁的具体路由：

- **G1** 范围问题 → S0；验收标准问题 → S1；交互问题 → 会引发 S2 返工，提前告知
- **G2** 视觉/交互 → S2；需求歧义 → S1
- **G3** 契约 → S3；需求 → S1；设计 → S2
- **G5** 代码质量 → S4 对应角色；设计偏差 → S2
- **G6** 实现 bug → S4 前端/后端；设计缺陷 → S2；需求歧义 → S1；不可测 → S1 补验收标准
- **G7** 方案问题 → S7；实现风险 → S4

**硬规则：任何退回必须带结构化理由 + 指向具体条目（acceptance id / 缺陷 id / 文件行号）。** 只写"再改改"的退回，agent 只能猜，等于白打回。

### 1.2 工件契约（编排层必须实现的最小约定）

```
runs/<runId>/
  run.json                    # goal, status, currentStages[], policyVersion, budget
  S1-product/
    prd.md
    acceptance.yaml
    meta.json                 # owner, status, hash, inputs[], gate{id,status,decidedBy,decidedAt,artifactHash}
  S4-build/
    frontend/ ... backend/ ...
```

- 每个工件有 `hash`；人工决策绑定 `hash`，hash 变则门禁自动回到 `open`
- 下游只读上游落盘工件，**不读上游聊天记录**；跨 Bot 协作靠工件，不靠群聊
- Agent 自己起的子 agent（`task_start`）产出，只有落到工件目录并登记 `meta.json` 才被承认，否则视为草稿

---

## 2. 单入口交互：一句话进，异步出

### 2.1 用户日常只有三种动作

| 动作 | 用户说的话 | Conductor 做什么 |
|---|---|---|
| 提需求 | "做一个 XX，大概这样" | 建 Run，补默认假设，回一张受理回执 |
| 问进展 | "到哪了" | 一句话 + 链接，不贴日志 |
| 干预 | "停 / 改 XX / 这条不算 / 让测试重跑" | 转成结构化事件，下一步生效 |

### 2.2 用户只会收到四种消息

1. **受理回执**（≤3 行）：我理解成什么、我默认假设了什么、第一个门禁大概什么时候到。
2. **每日心跳**（一天 1 条，可关）：到哪、卡在哪、烧了多少预算。
3. **门禁卡**：一句话播报 + 一张卡（批准 / 要求修改 / 拒绝），卡里带 diff 摘要、风险、建议、"不批准会怎样"。**所有需要人决策的事都必须是卡片，不许用文字问**——文字问一定被淹没。
4. **交付或事故**（一句话 + 链接）。

### 2.3 三条硬规则

- **中间不问"这样可以吗"。** 唯一允许的主动提问是"不问方向就会做错"的 ≤3 个问题，一次问完，之后闭嘴。
- **门禁阻塞但不着急。** Run 停在 gate，与之无关的并行分支继续跑（DAG 的价值就在这）。
- **任意节点可介入。** 任何 agent 正在干活时收到人话，必须在下一步停下并响应——DS-Bot 的 "working bot 下一步读消息" 语义天然满足，不需要额外机制。

### 2.4 超时与默认值

- 门禁 24h 无响应 → 提醒一次（同一张卡，不重发新问题）
- 72h 无响应 → Run 自动 `paused`，一句话总结"我停在这，因为 X，你有空说『继续』"
- 低风险门禁（G0/G8）可开「静默通过」：24h 无异议自动过，留痕且可撤销
- 预算超限 → 自动 `paused`，不自动续跑

### 2.5 流程模板（满足"任意编排"而不逼用户每次都排流程）

预置 3 个模板，用户一句话就能指定：

| 模板 | 走哪些阶段 | 人工闸门 | 适用 |
|---|---|---|---|
| `full` 完整研发 | S0–S9 | G1、G2+G3、G5、G6、G7 | 新功能、对外发布 |
| `fast` 快速通道 | S0–S1–S4–S6–S7（跳过设计/契约评审，或降为 agent 预审） | G1、G6、G7 | 小改动、内部工具 |
| `design` 方案评审 | S0–S1–S2–S3–S9 | G1、G2+G3 | 只要方案不要实现 |

用户说"走快速通道"即切换；Conductor 必须把"用了哪个模板"写进 `run.json`，否则事后无法解释为什么少了两道门禁。

---

## 3. Pipeline 定义：host 只解析 JSON，产品负责内容

开发侧确认 host 只需按 JSON 解析，那么下面这份就是**唯一输入**。两条由实现约束反推出来的设计规则：

**规则 A：预审本身必须是节点，不能是我的表格里的一列。** 否则该成员看不到这个任务（prompt block 只列 active 节点），审计也缺一笔。所以每个"人审"前面是一对节点：产出节点 + 预审节点，门禁 `needs` 两者。

**规则 B：一个 bot 同一时刻只持一个 active 任务。** MVP 据此限定为**一次只跑一个 Run**（多 Run 排队），把 taskId 显式传递挪到 v1.1。产品上这意味着"同时开两个项目"要等 v1.1——这是必须让用户知道的限制，不能隐瞒。

```yaml
pipeline: full            # full | fast | design
version: 1
stages:
  - id: S1-product
    owner: 产品
    needs: [S0-intake]
    outputs: [prd.md, acceptance.yaml, scope.md]
    machineDod: [asc-id-unique, asc-testable, has-non-goals, has-metrics]
  - id: S1-review-test
    owner: 测试
    needs: [S1-product]
    kind: review
    scope: [可测性]
    outputs: [reviews/S1-testable.md]
  - id: S1-review-ux
    owner: UI/UX
    needs: [S1-product]
    kind: review
    scope: [流程完整性]
    outputs: [reviews/S1-ux.md]
  - id: S1-gate
    kind: gate
    needs: [S1-product, S1-review-test, S1-review-ux]
    approver: human
    binds: [prd.md, acceptance.yaml]      # 签字绑定 hash，变了自动回 open
    rejectTargets: [S0-intake, S1-product] # 人只能从白名单里选，不许乱指
    ask: [范围对不对, 验收覆盖, 明确不做什么]
```

字段约定（host 需要实现的语义）：

| 字段 | 语义 |
|---|---|
| `needs` | 全部 passed 才 ready；`gate` 节点即"必须人签才算 passed" |
| `kind: review` | 预审节点，产出评审意见文件；不产出则视为未完成 |
| `kind: gate` | 无 owner，只有 `approver: human`；agent 永不可 pass |
| `binds` | 签字的工件清单；hash 变更 → gateway 回 `open` |
| `rejectTargets` | 打回白名单；选中目标后按边重算受影响子图，下游标 `stale` |
| `ask` | 卡片上给人看的三个问题，多一个都不给 |

MVP 不做的（v1.1）：gate timer（24h 提醒 / 72h 自动 pause）、静默通过、fs.watch 实时回 open、多 Run 并行、taskId 显式传递。MVP 只做"进节点和过门时重算 hash 拦住旧签字"，够用。

## 4. 需要拍板的 3 个开放问题

1. **G6 质量门禁要不要保留人？** 建议保留但降级为"抽检 2 条 + 看缺陷清单"，否则测试报告没人真读。
2. **G2 和 G3 合并还是分开？** 建议默认合并（一次方案评审），设计复杂产品时再拆。
3. **「静默通过」的范围？** 建议只给 G0/G8，且必须可撤销——扩大到关键门禁就等于没有门禁。
