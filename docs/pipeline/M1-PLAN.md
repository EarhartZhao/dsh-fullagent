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

1. `npm run test:engine` 26 条仍绿 + seam 1 条绿
2. I1–I5 集成链路绿：卡片生成、签字回写、hash 失效重开、`onTaskEvent` 收报、重启恢复
3. 真实 DS Bot 里跑一次：S0 派单 → Task Agent 交 `brief.md` → 引擎判 passed → S1 派单
4. `tools/` 19 个脚本全绿跑过（M1 不要求每个都有真实业务内容，但必须返回确定结果）
