# M3b 计划：半硬沙箱

**目标**：worker 越权写**被拒绝**，不是被提示词劝阻；引擎任务会话拿不到越权工具。

**前置**：M3a 已合入 `main`（`4852937`，62 提交，四套全绿）。

**判据**（全部机器可验）：

1. worker 写自己目录 → 成功。
2. worker 写 `<node>/`（节点目录，属于 manager）→ 被拒，返回 `FS_SANDBOX_DENIED`，文件未产生。
3. worker 写 run 目录之外的任意路径 → 被拒。
4. 引擎任务会话里 `task_*`、`group_goal`、`ask_user`、`browser_handoff`、`schedule_*`、`request_secret` 一律被拒。
5. worker 没有 `worker_spawn` / `worker_list`；manager 有。
6. manager 写节点目录成功（它是汇总者）。

## 1. DSH 能提供什么（已查证，不是假设）

`@deepseek-ai/dsh-base` 的 cordis 补丁里已经装了：

- `dsh-sandbox-local` + `dsh-sandbox-policy`（mode 默认 `workspace-write`，可用 `DSH_PERMISSION_MODE` 覆盖）
- `dsh-bash-sandbox`（命令族同一套边界）
- `dsh-permission-presets`，三档：`read-only` / `workspace-write` / `danger-full-access`

`dsh-fs-sandbox` 的文档原话：`workspace-write` 把 `writeText`/`editText`/`patchText`/`deleteFile`/`moveFile` 限制在 **session workspace 或平台临时目录**，**读不受限**；拒绝时返回 `FS_SANDBOX_DENIED`。这正是我们要的：worker 能读上游产物，写不出自己的目录。

## 2. 决定：引擎任务一律收紧到 `workspace-write`

- 引擎派发的**每一个** task 会话（manager 与 worker）在 `startTask` 之后由 adapter 设 `workspace-write` preset，**不管 Bot 或群本身配了什么**，包括 Bot 配了 `danger-full-access` 的情况。
- 要放宽必须在 pipeline 节点上显式写 `sandbox: danger-full-access`；默认不给。放行要留痕（事件或日志里有理由），不能默默继承。
- workspace 根就是任务目录：manager = `<runDir>/<node>/`，worker = `<runDir>/<node>/workers/<taskId>/`（M3a 已经这么派了）。
- 这样一来：worker 写 `<node>/S0.md` 会被 DSH 拒；manager 写 `<node>/S0.md` 正常。

**为什么不做「路径字符串检查」**：那是提示词自律的另一种形态，模型换个写法就绕过去了。DSH 的 fence 在工具层统一生效，fs 和 bash 两个族用同一套 policy。

## 3. 工具白名单（决定）

在 `tools.js` 的 guard 里对**引擎任务会话**统一拒：

| 工具 | 理由 |
|---|---|
| `task_*`（含 `task_start`/`task_send`/`task_stop`/`task_list`） | 子任务由引擎派，不许 agent 自己开 |
| `group_goal` | 房间的 goal 是引擎物化视图，方案 A 的 guard 已禁，这里兜底 |
| `ask_user` / `show_view` / `browser_handoff` | 后台会话没有人可问、没有人能接管浏览器 |
| `schedule_*` | 后台任务不能建定时任务 |
| `request_secret` | 凭据只走主会话 |

worker 额外：`worker_spawn` / `worker_list` 不挂载（M3a 已按 mode 判断，这里在 guard 里再兜一层，防止挂载路径回归）。

## 4. 拒绝之后怎么表现（决定）

- 工具返回 `FS_SANDBOX_DENIED`（DSH 原生错误），**不要**包装成"提示"。
- worker 因此任务失败 → `task.reported{failed}`，由 Task Agent 处置（重派或上报），不自动重试同一个越权动作。
- 引擎**不许**把 `FS_SANDBOX_DENIED` 当成"环境问题"忽略——它就是失败。

## 5. 已知边界（写清楚，不假装）

- 只覆盖 fs 与 bash 两个族。其它能写盘的工具（如有）不在 fence 内，靠工具白名单兜。
- `workspace-write` 的读不受限：worker 能读 run 目录之外的任何文件（包括别的项目的）。这是 DSH 的语义，不是我们的漏洞；要收紧读需要另一套机制，M3b 不做。
- M3b 不改 DSH 的 `dsh-base` 配置；依赖它的默认装配。若某个部署把沙箱后端换成了 `fs-local`，fence 会失效而 preset 仍然"设置成功"——**真机验证必须确认越权写真的被拒**，不能只看 preset 名。

## 6. 文件归属

| 谁 | 文件 | 内容 |
|---|---|---|
| 开发 | `ds-bot/src/host/engine-adapter.js` | 派单后设 `workspace-write`；节点级 `sandbox` 覆盖 |
| 开发 | `ds-bot/src/host/tools.js` | 引擎任务会话的工具拒列表 |
| 开发 | `ds-bot/src/host/permissions.js` | 若需要，暴露「按会话设 preset」的入口给 adapter |
| 测试 | `ds-bot/test/integration/` | 白名单拒绝、preset 设置、越权写被拒（fake fs 或真机脚本） |
| 产品 | `docs/pipeline/TECHNICAL-DESIGN.md` `M3-PLAN.md` | §4.3 分版策略落成事实；M3b 出口 |

## 7. 出口

1. 上面 6 条判据全绿（1–3 条必须来自**真机**，因为 fence 是不是真生效只有真机能证明）。
2. 四套全绿（engine / integration / selftest / lint）。
3. 真机跑一次：worker 越权写被拒、写自己目录成功、manager 写节点目录成功。
