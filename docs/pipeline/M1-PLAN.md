# M1 计划：adapter 与单 Run 两层

**目标**：在真实的 DS Bot 里跑通一个 Run —— 角色 Agent → Task Agent（`worker` 模式）两层，S0 到 G1 能签、能驳、工件改了能回 open。

**不做**：嵌套（M3）、多 Run（M4）、面板完整版（M2）。

## 1. 文件归属（不重叠，避免互相踩）

| 谁 | 文件 | 内容 |
|---|---|---|
| 开发 | `ds-bot/src/host/pump.js` | 单飞泵：四入口触发、到期定时器 |
| 开发 | `ds-bot/src/host/engine-adapter.js` | effects ↔ 派单/收报/算 hash/渲染 |
| 开发 | `index.js` `tools.js` `channel.js` | 接线：guard 禁 `group_goal`、`goal-control` 发事件、`rt.engines` |
| 测试 | `ds-bot/test/engine/seam.test.js` | `goal-control → adapter` 边界 |
| 测试 | `ds-bot/test/integration/*.test.js` | I1–I5 集成链路，带 fake host |
| 产品 | `tools/*.mjs`（19 个） | DoD 校验脚本 |
| Chief | 分支、契约、评审、推送 | —— |

**core 目录不碰**：`ds-bot/src/host/engine/` 由开发维护，测试只在 `test/engine/` 加断言。

## 2. adapter 接口（定稿）

```js
// ds-bot/src/host/engine-adapter.js
createEngineAdapter({ rt, room, pipeline, dir }) -> {
  start(def),                 // 建 run，返回 runId
  pump(),                     // 单飞；重复调用合并
  onTaskEvent(event),         // rt.onTaskEvent 转进来
  onGoalControl(payload),     // 用户签字 / 驳回
  view(),                     // 面板视图模型（不含 IO）
  dispose()                   // 清定时器、解绑
}
```

红线：

1. adapter 只通过 `journal.commit` 写状态，**绝不直接改 state**
2. `task.completed` 时读 `meta.json` + 算 sha256 → `artifact.registered`；**不上 fs.watch**
3. 签字走 `goal-control` → adapter → `sign()`，core 只比对 hash，不算 hash
4. 卡片数据形状固定：`{ gateId, ask:[{q, ifRejected}], binds[], bound[{path,sha256}], hashPreview }`

## 3. pump 入口（四个，缺一不可）

| 入口 | 触发 |
|---|---|
| `append` 完成 | 同进程直接 pump |
| `rt.onTaskEvent` | `task.completed/failed/interrupted/stopped` |
| `load` | 重启恢复后 pump 一次 |
| timer | **只做到期**：门禁超时提醒、重试退避、卡死检测、排队超时 |

单飞：同一 run 多个 wake 合并成一个循环；effects 跑完再进下一轮，直到没有新 effects。

## 4. DoD 脚本契约（19 个）

- 占位符：`{artifact}` `{dir}` `{needs}`，由引擎替换后执行
- 退出码：`0` 通过 / `1` 不通过 / `2` 无法判定（也算失败，但原因不同）
- 输出：stdout 一行人类可读原因，不打印堆栈
- **硬约束**：不联网、不改仓库、无副作用；只读参数指向的路径
- 脚本不存在 → 引擎报 `DoDScriptMissing`（已实现，不能当通过）

## 5. 出口条件（M1 算完）

- [x] **1. 引擎用例全绿**：`npm run test:engine` **28/28**（26 条契约 + 2 条 seam）
- [x] **2. 集成链路全绿**：`npm run test:integration` **6/6**（I1–I5 + 不注入 `runCheck` 的真实脚本用例）；另 `node tools/selftest.mjs` **34 场景 + 4 条定义一致性**全绿
- [x] **3. 真实 DS Bot 里跑通**：S0 派单 → Task Agent 交 `brief.md` → 引擎执行 `tools/check-brief.mjs` 判 passed → 派发 S1（2026-12-01，隔离实例，见 §6）
- [x] **4. `tools/` 19 个脚本跑过**：19 个注册项全部指向存在的脚本；每个脚本对合法 run 返回 0，对构造的坏数据返回 1/2

## 6. M1 真机验证记录（2026-12-01）

### 6.1 环境

- `DSH_HOME=/tmp/dsh-m1-home`，用官方 web 模板生成 profile，插件以软链接挂入；用户正在用的 DS Bot 全程未动
- 第一轮用仓库自带 mock 模型（不耗 token、不联网），只为验证引擎在真环境里跑得起来
- 第二轮换真实模型：从 DS Bot 的 `.credentials.yaml` 复制凭据（**只复制、从不打印**），provider 定义从桌面 profile 摘出做 overlay
- 第一轮真实 provider 试 `ai-pixel/deepseek-v4-pro`，网关 503「分组 default 下无可用渠道」；换 `deepseek-official/deepseek-flash` 后正常
- 跑完关闭实例，端口不可达

### 6.2 两次运行：先「正确地拒绝」，再「正确地通过」

**第一轮（mock）——拒绝得对。** 事件序列走到 `task.reported` 之后，引擎自己去执行 `tools/check-brief.mjs`，**exit 1**，于是 `DoDNotMet`，节点 `blocked`。mock 模型不会写 `brief.md`，所以 S0 没过——这恰恰证明 DoD 是真在跑，不是走过场。**验证一条主干链路，"正确地拒绝"和"正确地通过"同样是证据。**

**第二轮（真实模型）——通过得对。** 模型读派单 brief，写出「活动报名」的产品 brief（目标 52 字、5 条指标、7 条非目标），落盘 `S0-intake/brief.md`；引擎执行 `tools/check-brief.mjs` → exit 0 → `artifact.registered` → `node.completed` → **S0 passed** → 派发 S1。

```
run.started → node.activated(S0) → task.spawned(S0) → task.reported
→ artifact.registered → node.completed(S0) → node.activated(S1) → task.spawned(S1)
```

`S0-intake passed, owner=产品, artifacts=brief.md`；`S1-product active`。

### 6.3 三个 bug，以及它们为什么在 CI 里永远是绿的

| # | Bug（已修，`2ac5221`） | 真机症状 | 为什么假 host 测不出 |
|---|---|---|---|
| 1 | adapter 用 `botOf("产品")` 按 **id** 查角色**名** | 每次派单失败，报 `unknown agent`，整条链路第一步就断 | 假 host 的查找是按 id 或名字都能命中的宽松实现；形状不同，错误路径不存在 |
| 2 | `groupSessionFor` 返回 `{id, brief}`，adapter 把整个对象当 `sessionId` 往下传 | 派单指向一个非法 session，消息投不进去 | 假 host 同一函数**返回的是字符串**，对象解包这一步在 CI 里从没被执行 |
| 3 | 新建的群没有 `room.seen`，`groupSessionFor` 里 `delete room.seen[id]` 抛 TypeError | 第一个能启动的派单就崩在这 | 假 host 造的 room **自带** `seen`，空值分支永远走不到 |

结论不是「测试写得不好」，而是：**假实现和真实现只要有一处形状不同，那处的错误路径在 CI 里就不存在**。用例写得再多，也测不到一个假实现里压根没有的形状。

### 6.4 流程结论（要写进验收标准）

1. **每个里程碑必须有一次真机跑，否则不算完。** 单元测试和假 host 只能证明「逻辑自洽」，不能证明「接得上」。
2. **假 host 必须忠实镜像真 host 的形状**：返回结构、查找规则、缺省字段都要一样，宁可把真 host 的怪癖照抄进 fake，也不要在 fake 里顺手"修好"它。
3. **真机验证的第一轮可以用 mock**，并且要**以「正确地拒绝」作为通过标准**——这能证明引擎真的在执行 DoD，而不是把 mock 的答案转述一遍。
4. **临时实例必须隔离**：独立 `DSH_HOME`、独立端口、凭据只复制不打印、验证完关闭。真实模型那一轮只在隔离实例里跑。
