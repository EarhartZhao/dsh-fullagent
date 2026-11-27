# MVP 验收测试方案：DAG 编排 + 人工闸门

**范围**：只验 host 侧 L2 改造（`src/host/goals.js` + `goal-control`），不验群聊 UI、不验 Conductor 话术、不验 timer/静默通过（v1.1）。
**判定标准**：`group-goal-dag.test.js` 六条全绿 = MVP 的 host 侧可以做准；任何一条红，对应能力就不许对外说"有了"。

交付物：

- 测试文件：`/Users/mac/.dsh-desktop/bot/workspace/group-goal-dag.test.js`
- 落位：`cp .../group-goal-dag.test.js <repo>/DS-Bot/ds-bot/test/`
- 跑法：

```bash
cd DS-Bot/ds-bot
node --import ./test/harness-resolve.mjs --test --test-timeout=120000 test/group-goal-dag.test.js
# 全量回归（不许因为新用例拖慢/污染别的用例）
npm test
```

**预期状态：现在是全红。** host 还没有 `needs/kind/gate/artifacts`，首跑挂在适配层是设计如此。实现落地后转绿，**不许改断言迁就实现**；如果确实是契约要改，改 §2 的文件和适配层一处即可。

### 0.1 已经跑过：7 条全红，红在契约上

本机仓库还没有 `node_modules`，我在 `/tmp` 复制了 `index.js + src + test 骨架 + link.js`，按 AGENTS.md 的方式（`DSH_HARNESS=<deepseek-harness checkout>`）实跑：

```
✖ ① 并行分支不被串行阻塞 …
✖ ② gate 没签字真拦得住 …
✖ ③a 工件没改 …        ✖ ③b 工件改了 …
✖ ④ 重启后闸门还在 …
✖ ⑤ stale 沿边传播 …
✖ ⑥ 一 Bot 一 active …
ℹ tests 7  pass 0  fail 7
```

7 条全部停在同一个位置：`ToolArgsError: "stages[0].id" is not a declared property (additionalProperties: false)`。也就是测试骨架、`fakeContext`、`createRuntime`、`state.json` 读写这条链路是通的，**唯一缺的就是 host 的新字段**。这既是"红得正确"的证据，也说明 `group_goal` 的 `stages` 参数 schema 必须一起改（`additionalProperties: false` 会在 `execute` 之前就把新字段打回来）。

CI 口径：这份文件先落 **DAG 分支**，不要单独进 `dev/main`——`npm test` 的 glob 是 `test/*.test.js`，红着进主干会挡所有人。实现转绿后随 feature 分支一起合。

---

## 1. 为什么是这六条

六条不是平均分配的：③④⑤ 验"门禁有没有意义"，①⑥ 验"编排是不是真的 DAG"，②验"人是不是唯一签字人"。少一条，下面三种假绿就会混进来：

| 假绿 | 会被哪条挡下 |
|---|---|
| 还是单指针，只是把阶段列表改了个名 | ①（两条根同时 active）、⑤（旁支已过不许被带上） |
| 有 gate 字段，但 agent 调 `pass` 照样能过 | ②（agent pass 必须被拒） |
| 签字存内存 / 只存 `evidence` 字符串 | ③b（改文件后旧签字失效）、④（重启后还在） |

---

## 2. 被测契约（唯一假设面）

测试只认这些字段；实现若改名，**只改测试文件顶部 `API` 与 `node()/gate()` 两个 fixture 工厂**。

```js
// stages[]
{ id, title, acceptance, needs: [], kind: 'task'|'review'|'gate', tasks: [{ bot, task }],
  outputs?: [], binds?: [], rejectTargets?: [], approver?: 'human' }

// goal
active: string[]            // 取代 current；当前处于 active 的节点 id 集合

// stage
status: 'pending'|'active'|'passed'|'stale'
gate: { state: 'open'|'approved'|'rejected', by, at, artifactHash }

// 工具
group_goal.pass / .rework / .task   → 接受 stageId（string），不再只认 stage 序号
goal-control.action = 'approve' | 'reject'
  approve: { goalId, stageId, note }
  reject:  { goalId, stageId, target, note }   // target 必须 ∈ stage.rejectTargets
```

三条测试对实现的硬要求（不是建议）：

1. **`stale` 是一等状态**，不是 `pending` 的别名——测试按 `status === 'stale'` 断言传播。
2. **工件路径相对 `room.workDir` 解析**，`binds` 只绑一个文件时 `gate.artifactHash` 就是该文件 sha256（hex）。
3. **拒绝文案要点名对象**：未就绪要说缺哪个 `needs`；同 bot 冲突要点名 bot 和两个节点 id；gate 被 agent 调 pass 要说清"谁才能签"。测试用正则卡这几个 token。

---

## 3. 六条验收（与测试用例一一对应）

### ① 并行分支不被串行阻塞 —— `test('① …')`

```
S1-a(Writer) → S2-b(Tester)      S3-c(Ops) → S4-d(Chief)
```

断言链：
1. `start` 后 `active = {S1-a, S3-c}`，B/D 是 `pending`——不是"第 1 阶段 current"。
2. 提前 `pass S4-d` → 被拒且点名 `S3-c`。
3. `pass S1-a` → `active = {S2-b, S3-c}`；C 不被推进。
4. `pass S2-b`（此时 C 还 active）→ 成功。**这一条就是"并行不等串行"的证据**：B 的可通过性只由 A 决定。
5. 依次过 C、D，全 passed，`complete` 成功。

失败含义：`pass` 还在用单指针 `current+1`，或 ready 计算没看 `needs`。

### ② gate 没签字真拦得住 —— `test('② …')`

```
S1-product(Writer) → S1-review(Tester, kind:review) → S1-gate(gate, binds:prd.md, rejectTargets:[S1-product]) → S2-build(Ops)
```

断言链：
1. `needs` 未齐 → `pass S1-gate` 被拒，gate 仍是 `pending`，文案点名两个 needs。
2. 前置都过后，gate `active` 且 `gate.state === 'open'`；`active` 里只有 gate，`S2-build` 仍 `pending`。
3. **agent 调 `pass S1-gate` 被拒**：status 不变、state 仍 `open`。文案含 `human|user|sign|approv` 之一。
4. `goal-control approve` → `ok`、`state='approved'`、`by='user'`、`at` 是数字。
5. 再 `pass` gate → `passed`，`S2-build` 变 `active`，且 `assertOneActivePerBot` 通过。
6. 打回：`reject target=S2-build`（不在白名单）→ 报错且状态不变；`reject target=S1-product` → `S1-product` 回 `active`，`S1-review` 变 `stale`，gate 回 `open`，`S2-build` 仍 `pending`。
7. 重跑 product/review、重新 approve、再 pass → 才放行。

失败含义：gate 只是"一个字段"，没有"agent 不可 pass"的判断；或 reject 没有按 `rejectTargets` 路由/没把下游标 stale。

### ③ 工件改了旧签字失效 —— `test('③a')` + `test('③b')`

- **③a（对照）**：`prd.md = v1` → pass product → approve → 断言 `gate.artifactHash === sha256(prd.md)` → pass gate 成功。这条防"为了拦旧签字把所有签字都拦了"。
- **③b（主案）**：approve 后把文件改成 `v2` → `pass gate` 被拒（文案含 artifact/hash/changed/stale/signature 之一）→ gate 回 `open`、仍 `active`、下游 `S2-build` 仍 `pending`、`active` 里只有 gate → 重新 approve → pass 成功、下游启动。

失败含义：签字绑的是 `evidence` 字符串而不是工件内容；或者只在 approve 时算一次、过门时不重算。

> 边界：MVP 只在"进节点 + 过门"两个时点重算，不做 fs.watch。所以"改完文件正在跑的下游不会立刻停"是已知行为，测试不卡；**但"拿旧签字过新工件"必须拦住**，这就是 ③b。

### ④ 重启后闸门还在 —— `test('④ …')`

在同一个 `home` 上开三次 runtime：
1. 第一次：过前置、approve，记录 `by/at`，`dispose`。
2. 第二次（重新 `createRuntime` + `rt.load`）：`gate.state='approved'`、`by='user'`、`at` 与第一次相同、hash 还在；`pass` 可以直接过。→ 状态在 `state.json`，不在内存。
3. 随后 `complete` + `clear`，起新 goal，过前置让 gate 停在 `open`，再 `dispose`。
4. 第三次：gate 仍 `open`；agent `pass` 仍被拒；此时人工 `approve` 仍可用，再 pass 成功。→ 重启不会把未签的门禁"放行"，也不会把签字弄丢。

失败含义：gate 存在 approvals.js 那种内存 pending 里；或 `rt.save()` 没带上 gate。

### ⑤ stale 沿边传播、旁支不受影响、能重跑 —— `test('⑤ …')`

```
S1-a → S2-b → G1(gate) → S3-c → G2(gate)
P-d  → P-e                       （旁支，已全过）
```

在 `G2`（此时 open）`reject target=S1-a`，断言：
- `S1-a` 回 `active`；`S2-b`、`G1`、`S3-c`、`G2` 全部 `stale`（**是 `stale`，不是 `pending`**）。
- `P-d`、`P-e` 仍 `passed`——按边重算子图，不是"回滚整个 goal"。
- `active` 里只有 `S1-a`。

然后重跑：过 a、过 b → **G1 必须重新变 `open` 并要求新签字**（旧 hash 不能复用）→ approve、过 G1、过 c → G2 重新 `open` → approve、过 G2 → 全 passed + `complete`。

失败含义：`revise`/`reject` 还是"替换当前阶段及之后"的线性语义；或 stale 没沿边递归；或重跑时把旧签字留下了。

### ⑥ 一 Bot 一 active —— `test('⑥ …')`

1. `S1-x(Writer)` 与 `S1-y(Writer)` 同为根 → `start` 被拒，文案点名 `Writer`、`S1-x`、`S1-y` 且含 one/active/single 之一；**goal 不被创建**（不能留半个 goal）。
2. 同一 bot 的链式节点 `S1-x → S2-y` → 合法，依次 active。这条是反过度拒绝的对照。
3. 四个不同 owner 的菱形（`D1→D2/D3→D4`）：D1 过 → `active={D2,D3}` 同时并行；每步 `assertOneActivePerBot`（按 `tasks[].botId` 统计，gate 不占 owner）；join 节点必须等两个父都过。

失败含义：约束只写在文档里没有校验；或校验写成了"同 bot 出现在同一 stages 列表里就拒"（会把链式也拒掉）。

---

## 4. 断言与实现位置的对应（红了先看这里）

| 红在哪 | 先查 |
|---|---|
| ① active 只有 S1-a | `startGoal` 初始 ready 计算；`passGoal` 的 `current+1` |
| ② agent 能过 gate | `passGoal` 缺 `kind==='gate'` 分支；`goal-control` 没 approve/reject |
| ③ artifactHash undefined | approve 时没读 `room.workDir` 下 `binds`；`passGoal` 没重算 |
| ④ 重启后 open | gate 没进 `state.json`（存内存/没 save） |
| ⑤ 旁支也被打回 | reject 路由用了线性下标而不是反向可达子图 |
| ⑥ 两个 active 同 bot | `start` 没做静态校验，或运行时没排队 |

## 5. P1 护栏（本文件未写，实现时一并补，避免 MVP 后返工）

- 环检测：`need` 成环 → start 拒绝并给出环路径。
- 未知/自指 `needs` → 拒绝。
- gate 带 `owner`/`tasks` → 拒绝（gate 无人）。
- `review` 节点 `outputs` 文件不存在 → `pass` 被拒（"预审不产出评审文件算未完成"）。
- `approve` 重复调用 → 幂等或明确报错，但不改 `at`。
- `approve/reject` 用旧 `goalId` → `bot/stale`。
- `binds` 文件不存在 → approve 拒绝（不许给不存在的工件签字）。
- 状态机非法迁移（pending → passed 直接跳）→ 拒绝。

## 6. 通过标准（DoD）

1. 六条用例全绿，且 `npm test` 全量绿、`npm run lint` 绿。
2. 反向自检（手工做一次，防止测试空转）：
   - 把 `passGoal` 改回 `current+1` → ① 必红；
   - 删掉 artifact 重算 → ③b 必红；
   - 让 gate 的 agent pass 直接通过 → ② 必红；
   - 把 gate 从 `state.json` 拿掉 → ④ 必红。
3. 测试里**不许**出现 `sleep`、直接改 `room.goal`（重启用例除外）、按实现文案写死整句断言。
4. 面板/UI 另有用例，不以本文件代替。

## 7. 要开发确认的 3 个接口点

1. `pass/rework/task` 用 `stageId`（string）选节点，`stage` 序号保留给旧数据——同意否？
2. `gate.artifactHash` 在 `binds` 单文件时是字符串 sha256；多文件时改成 `{ 路径: sha256 }`——③a 只卡单文件。
3. 同 bot 冲突是**静态校验**（同 owner 两节点必须存在祖先关系）而不是运行时排队——⑥ 第 1 步按这个写死；若改成排队语义，改 ⑥ 一处。
