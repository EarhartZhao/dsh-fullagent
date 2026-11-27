# dsh-fullagent 架构

一句话：**确定性引擎推进流程，LLM 只做判断，工件走文件系统，agent 是长驻会话。**

## 1. 四层

```
用户（唯一对话入口：提需求 / 问进展 / 干预）
   │
接入层   Conductor Bot —— 受理、播报、把干预转成事件；不做技术判断
   │
编排层   Pipeline Engine（无状态纯函数库）+ Gate Service + Artifact Index
   │
运行时层 角色 Bot × N（产品/UIUX/前端/后端/测试/运维/Reviewer）
         └ task_start 子会话（产物必须登记才被承认）
   │
产物层   runs/<runId>/<node>/ 工件 + meta.json + sha256
```

## 2. 组件职责

| 组件 | 是什么 | 管什么 | 不管什么 |
|---|---|---|---|
| Conductor | 一个长驻 Bot，唯一入口 | 建 Run、回进展、推门禁卡、把"停/改/这条不算"转成事件 | 技术判断、拆任务、写代码 |
| Pipeline Engine | 无状态纯函数库 | 图、ready 计算、状态迁移、hash 校验、stale 传播 | IO、LLM、UI、派单 |
| Gate Service | 引擎的签字入口 | 校验 binds 的 hash、记录 decision、通知 | 决定该不该批 |
| Artifact Index | runs/ 的索引 | 路径、sha256、产出节点、时间 | 内容语义 |
| Adapter | DS-Bot 插件薄层 | 引擎事件 ↔ 群消息/派单；报告 ↔ 引擎输入；面板渲染 | 任何流程语义 |
| 角色 Bot | 长驻 DSH Session | 自己阶段的产出、自己的 skills/MCP/工具 | 别的阶段、流程推进 |

**关键边界：引擎不认识 DSH，adapter 不认识流程语义。** 换 runtime 只换 adapter。

## 3. 一次派工的数据流

```mermaid
sequenceDiagram
  participant U as 用户
  participant C as Conductor
  participant E as Engine
  participant B as 角色 Bot
  participant A as runs/ 工件

  U->>C: "做一个 XX"
  C->>E: start(run) 建图
  E-->>C: ready = [S0-intake]
  C->>B: 派单（群 @ + 任务文本）
  B->>A: 写 brief.md + meta.json
  B-->>C: 报告（一句话 + 工件路径）
  C->>E: pass(S0, evidence, artifacts)
  E-->>C: ready = [S1-product, ...]
  Note over E: 到 gate 时不再 ready，等签字
```

## 4. 门禁状态机

```mermaid
stateDiagram-v2
  [*] --> pending: 上游未完成
  pending --> open: needs 全 passed
  open --> signed: 人签字（绑 hash）
  open --> rejected: 人驳回（选白名单目标）
  signed --> open: 工件 hash 变了
  rejected --> pending: 目标重做，下游 stale
  signed --> [*]: 下游 ready
```

规则：gate 节点 agent 永远 pass 不了；拒签只能在 `rejectTargets` 白名单里选；签字记录 `{by, at, bound:[{path,sha256}]}`。

## 5. 引擎接口（6 个纯函数，无 IO）

```js
parse(def)                    // pipeline 定义 → 校验过的图（环、悬空 needs、一 bot 多 active）
ready(state)                  // → 可派发的节点 id[]
start(def, runId)             // → 初始 state
pass(state, nodeId, {evidence, artifacts})   // → 新 state；gate 直接抛错
sign(state, gateId, {decision, note, rejectTarget})  // → 新 state；校验 hash
status(state)                 // → 面板视图模型（波次、等你签、stale）
```

纯函数意味着：**那 7 条验收测试可以脱离 DSH 秒跑**。这也是选 C 而不是改 `goals.js` 的理由。

## 6. 数据模型

```
runs/<runId>/
  run.json          # 图定义 + 状态 + 签字记录 + 模板名 + policyVersion
  events.jsonl      # 只追加的审计流水
  S1-product/
    prd.md
    acceptance.yaml
    meta.json       # owner, status, inputs[], artifacts[{path,sha256}], gate{...}
  S4-build/frontend/ ...
```

**唯一真源是 `run.json` + 工件文件本身**；host 只做内存镜像，写回时落盘。`meta.json` 是节点自述，`run.json` 是全局事实。

## 7. 状态真源与一致性

- 写：adapter 收到报告 → 重算 hash → 读 `run.json` → 引擎算新 state → 原子写（tmp + rename）。
- 读：面板与 Conductor 都读 `run.json`，不读内存缓存。
- 冲突：`run.json` 带 `revision`，写前比对，不一致就重读重算（乐观锁）。
- 回放：`events.jsonl` 足以重建任意时刻的 state。

## 8. 干预路径

| 用户说 | Conductor 转成 | 引擎动作 |
|---|---|---|
| 停 | `pause(run)` | 不再派单，保留现场 |
| 改 XX | `revise(run, patch)` | 受影响子图 stale，重新过闸 |
| 这条不算 | `reject(gate, target, reason)` | 目标 + 后代 stale |
| 让测试重跑 | `pass` 撤回 → 节点回 pending | 只重跑该节点 |

任何 Bot 干活时收到人话，下一步就停：这是 DSH 的 working-bot 读消息语义，不用另造。

## 9. 与 DS-Bot 的边界

DS-Bot 提供：长驻 Session、工具与权限、skill/MCP 按 Bot 挂、群聊与派单、审批通道、面板 seat。
dsh-fullagent 新增：Engine、Gate Service、Artifact Index、Conductor 的行为约定、pipeline 定义。

**不改 `goals.js`。** 群目标保持线性，pipeline 走自己的引擎和面板——两者可以共存，也可以以后把群目标换成引擎驱动。

## 10. 未决

1. 多 Run 并行（要解决"一 bot 一 active 节点"）
2. 子 agent 产物的承认边界（只认登记到 meta.json 的）
3. Conductor 要不要 Main Bot 权限（能 `create_bot` 动态加角色）
