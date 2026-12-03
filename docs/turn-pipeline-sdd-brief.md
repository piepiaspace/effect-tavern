# 分段回合管线、原子落盘与可重入 Effect 编排 · SDD 与深模块设计契约（Issue #308）

2026-12-03 定稿，基于主干 `9f62e781`（已合入 Effect `4.2.0`、`#293` 类型化错误与 `diagnose`、`#294` 全链路品牌化 ID、`#295` `TavernApi` 声明式 HTTP 契约与 `Scope`/`Clock` 生命周期、`#306` 纯值 `Assembly` / `TurnMemoCore` 与双层有界缓存）。作为解决 [#308](https://github.com/piepiaspace/effect-tavern/issues/308) 生产联调暴露的「后置阶段报错销毁已生成正文」、「前置/后置硬编码串行阻塞」、「`stop()` 在 `check`/`polish` 阶段失灵」、「`Log.Store` 与 `Logbook` 落盘分裂」及「单阶段不可独立重入」的统一架构设计与验收契约。

**核心定论：坚守「`narrate` 正文即核心资产，后续阶段皆为对已落盘节点的增量演进」、「只持久化阶段结果（`committed | failed | skipped`），绝不落盘过程态 `pending`」、「点 `Stop` 即刻停下整轮，绝不猜测用户意图擅自多跑请求」与「单步干净迁移（SQLite `user_version` `v17 → v18`）、零双轨兼容」四大不变量；将目前耦合在 1869 行 `session.ts`、`server/src/turn.ts` 与 `logbook.ts` 中的过程式脚本收敛为职责正交的 Effect v4 深模块——实现正文产出即原子落盘（节点 + 调用链同批入库）、`lookup`/`direct` 显式降级而 `decide` 守住规则边界、`check` 纯裁决 + 兄弟版本自动重写（保护初稿不被误杀）、解除 `record`/`passage` 对后续输入的硬锁，以及正流程与单阶段重入共享同一套 Reducer 提交与子树折叠原语。**

---

## 0. 根因诊断：五个浅层接缝与硬编码病灶（Shallow Modules & Hardcoded Seams）

多模型路由在真实卡片联调中（如主力大模型跑 `narrate`、轻量或审查更严的模型跑 `lookup` / `check` / `polish` / `record`）暴露的整轮打回与卡死，表面上是 `Log.add` 位置偏后，深层根因则是**请求生命周期与持久化落盘被硬编码拆散在五个泄漏内部状态的接缝中**：

| 浅层接缝 | 现状病灶（Hardcoding & Information Leakage） | 生产级联后果（丢字 / 丢 Trace / 死锁 / 桥接放大） |
| --- | --- | --- |
| **1. 巨型过程式 `turn()` 与复制粘贴的重入逻辑**<br/>（[`runtime/src/session.ts`](../packages/runtime/src/session.ts)） | 500 行的 `turn()` 用十几个可变 `let` 变量硬编码串联 9 个阶段；`Log.add` 卡在 `check(+rewrite)` 与 `polish` 之后（连玩家手改稿 `edit` 也要先过 `check` 才 `Log.add`）；重入逻辑另起炉灶手写 `settleRecord`、`pass`、`demand` 三套状态机。 | `polish` 或 `check`（含自动重写）一旦被上游风控拒绝、超时或报 `NoModel`/`ConnectionError`，**整轮直接回滚，已流式写完的数千字正文（或玩家手改稿）灰飞烟灭**；`check` 误判触发原地重写还会永久销毁初稿；`theater` 自动触发也漏捕了 `NoModel` / `ConnectionError`。 |
| **2. 节点落盘与 Inspector 调用链落盘分裂**<br/>（[`sqlite.ts`](../packages/server/src/sqlite.ts) ↔ [`logbook.ts`](../packages/server/src/logbook.ts) ↔ [`sqlite-calls.ts`](../packages/server/src/sqlite-calls.ts)） | `Log.Store` 仅写 `node` 与 `story` 表；而 `call` 表（`GET /nodes/:id/trace` 数据源）竟塞在终端日志观察器 `logbook.ts` 中靠嗅探 `e.node` 或硬编码 `action.kind === "retryRecord" \|\| action.kind === "demand"` 触发，且包在吞错的 `safe()` 内。 | ① 任何已产出正文却在 `Log.add` 前报错的回合因 `node === undefined` 导致 `lookup`/`narrate`/`polish` 请求在 Inspector 中**全部丢失**（注：0 字即失败的回合无节点可挂，本来就只留存于 `turns.jsonl`）；② `settleRecord` 启动时为写随机 `settlementAttempt` UUID 先做一次冗余 `UPDATE node`，叠加每次 `Log.amend` 与 `storyCalls.add` 各自拆批，单轮产生 **8～12 次独立同步 SQLite `batch()`**。 |
| **3. 四套互不兼容的中断取消机制与越权续跑**<br/>（[`server/src/turn.ts`](../packages/server/src/turn.ts) ↔ [`session.ts`](../packages/runtime/src/session.ts) ↔ [`composer.tsx`](../packages/client/src/composer.tsx)） | 首字前靠 `Fiber.interrupt(r.fiber)`；`narrate` 流式中靠 `r.halt`（`Deferred`）；`record/theater/passage` 靠 `session.ts` 内三个手工 `Map<NodeId, Deferred>`（`attempts / afterScene / transitions`）；`demand` 因 `r.node` 未赋值误走 `"withdrawn"`。 | ① `narrate` 吐字后进入 `check` 或 `polish` 时，`r.narrating === true` 且 `r.phase !== "record"`，点 `stop()` 只会 resolve 无人监听的 `r.halt` **沦为空操作**（迫使 `composer.tsx:38` 写死 `!settling(phase())` 隐藏停止按钮）；② `narrate` 中途点停后服务端仍擅自继续发 `record` 与 `theater` 请求消耗 Token 并占住会话锁。 |
| **4. 过程态入库、碎片状态字段与破坏性润色**<br/>（[`journal.ts`](../packages/runtime/src/journal.ts) ↔ [`projection.ts`](../packages/runtime/src/projection.ts)） | `Turn` 落盘过程态 `settlementStatus: "pending"`（违背 `journal.ts` 只存确定性产出的原则，崩溃即遗留幽灵 `pending`），且 `passage` 报错直接覆盖 `settlementError`、`TimelineNode` 把 `passageStatus` 强塞进 `settlementStatus`；`polish` 原地覆盖 `reply` 不留原稿。 | 前置降级（`lookup`/`direct`）与 `check`/`polish`/`theater` 失败在节点上无迹可寻；`polish` 一旦改坏句子无法还原，改禁词表或换模型后也无法基于未润色原稿幂等重润；`end: "stopped"` 同时混用玩家主动停止与上游异常截断。 |
| **5. 硬锁后续回合与专用动作词汇膨胀**<br/>（`session.ts` ↔ `api.ts` ↔ `client/src/turn.ts`） | 祖先链上任一节点 `record` 或 `passage` 为 `pending/failed` 即硬拒绝 `act` 与 `demand`，前端锁死输入框；`committed/skipped` 终态禁止重跑 `record`；动作协议专设 `retryRecord / skipRecord / demand`。 | 模型抽风导致 `record` 失败时，玩家被迫手动点「跳过」才能继续打字；事后修好路由也无法回头补算历史轮次的世界状态（尽管 `derived.ts` + `world.ts` 原本具备纯函数重折叠能力）。 |

```mermaid
flowchart LR
  subgraph Before["现状：串行全回滚、四套取消原语与分裂落盘"]
    P1["lookup / decide / direct<br/>(任一报错 → 整轮挂死)"] --> N1["narrate 流式写完正文<br/>(content-filter/prefill 失败 → 丢弃已写正文)"]
    N1 --> C1["check (+原地覆写初稿) → polish<br/>(报错/拒绝 → 销毁全部正文 + 丢失节点 Trace;<br/>点 Stop → 命中无人监听的 r.halt 空操作)"]
    C1 --> ADD["Log.add 落盘<br/>(写入过程态 pending)"]
    ADD --> REC["record / passage<br/>(冗余写 UUID + 硬锁后续输入 + 终态禁止重入)"]
    REC -.->|"嗅探事件硬编码写库"| LB["logbook.ts 夹带写 call 表"]
  end
```

---

## 一、总体深模块架构与接缝划分（Deep Modules & Seams）

按 `codebase-design` 深模块原则，我们将散落在 `session.ts`、`server/src/turn.ts`、`sqlite.ts` 与 `logbook.ts` 的生命周期与持久化逻辑收敛为 **四个核心深模块 + 一层共享 Schema 契约**：

```mermaid
flowchart TB
  Action["契约层 · Stage & Action Schema (runtime/src/stage-state.ts + journal.ts + api.ts)<br/>只存结果态 StageMap (committed | failed | skipped) · TurnEnd 语义分离 · rawProse · 精确 StageAction"]
  Coord["模块 4 · TurnCoordinator & Inbound TurnSignal (server/src/turn.ts)<br/>单向事件流推导状态 + 单一入站信号 (stop / skip) · 点停即停整轮 · 保持 perform 处 CLI/GUI 对等"]
  Pipe["模块 2 · TurnPipeline & StageRunner (runtime/src/pipeline/)<br/>lookup/direct 就地降级 · decide 守规则 · narrate/edit 即刻落盘 · 兄弟自动重写 · Reducer 原子提交"]
  Stages["模块 3 · Stage Implementations (runtime/src/pipeline/stages/)<br/>节点补丁 PostStageSpec (check / polish / record) + 独立形态 runTheaters / runPassage"]
  Store["模块 1 · Atomic Log.Store & Subtree Reconciler (runtime/src/log.ts + server/src/sqlite.ts)<br/>单一 write(change, log, calls?) 原语 · 先折叠子树后落盘 · 无节点 Change 归档纯调用"]
  Logbook["旁路观察 · Pure Logbook (server/src/logbook.ts)<br/>纯只读 Stream 观察器（终端 UI + turns.jsonl），零数据库写副作用"]

  Action --> Coord
  Coord -->|"perform(session, action, signal)"| Pipe
  Pipe --> Stages
  Pipe -->|"单写者原子提交"| Store
  Coord -.->|"只读事件流"| Logbook
```

### 核心设计准则
1. **只存结果，不存进度（Outcomes Only, Never `pending`）**：遵循 [`journal.ts`](../packages/runtime/src/journal.ts) 头注释「只存储模型产出与种子」原则，`Turn.stages` 仅记录已发生的确定性结果 `committed | failed | skipped`。正在运行哪个阶段由内存态 `TurnCoordinator`（SSE `stage` 事件与 `attach` 快照）实时表达；`Stop`、异常中断或进程崩溃对未完成阶段**不写任何伪状态**，彻底消灭崩溃幽灵 `pending` 与中断写库收尾器。
2. **用户主权优先的一键全停（1-Click Full `Stop`）**：玩家按下 `Stop` 代表「立刻停下」，系统绝不揣测意图在后台继续发 `record` 或 `theater` 请求：首字前撤回整轮（`"withdrawn"`）；一旦有字或已落盘，立即收束当前流并结束整轮（`"halted"`），瞬间释放会话占线锁；若玩家后续想补算该轮状态，点一下 `head` 上的结算入口即可。
3. **初稿保护与兄弟版本自动重写（`sibling: "rewrite"`）**：`check` 回归纯粹的裁决函数；初轮 `check` 发现违规时由管线拉起**兄弟节点重写**而非原地覆盖——既利用客户端现有的 [`store.ts:267`](../packages/client/src/store.ts#L267) `drawn(line, draft)` 天然完成时间线截断与旧稿化灰（`dust`）过渡，又将初稿作为 `1 / 2` 版本完整保留在日志树中，防止 `check` 小模型误判毁掉好文。
4. **单原语原子落盘与先折叠后提交**：`Log.Store` 保持单一 `write(change, log, meta?)` 方法（无需新增第二个 `fileCalls` 原语：不改节点的调用归档直接复用无节点 `{ head: log.head }` `Change`）；涉及下游状态变更的阶段（如 `record` 重入）严格先在纯内存候选树上跑通 `settleDescendants`，无异常再一次性提交 SQLite。

---

## 二、Schema 驱动契约与各深模块详细设计

### 2.1 契约层 · 节点 Schema、结果态代数与迁移（`runtime/src/stage-state.ts`、`journal.ts`、`sqlite.ts`）

#### 1. 阶段结果状态表、`TurnEnd` 与 `SiblingKind`
新建 [`packages/runtime/src/stage-state.ts`](../packages/runtime/src/stage-state.ts)，供 `runtime`、`server`、`client` 共享：

```ts
// packages/runtime/src/stage-state.ts
import { Schema } from "effect"
import { ProductId } from "./ids.ts"

/** 节点补丁型可重入后置阶段 */
export const PatchStageId = Schema.Literals(["check", "polish", "record"])
export type PatchStageId = typeof PatchStageId.Type

/** 全部支持单阶段动作的后置环节 */
export const PostStageId = Schema.Literals(["check", "polish", "record", "theater", "passage"])
export type PostStageId = typeof PostStageId.Type

/**
 * 仅记录已落定的阶段结果（绝不持久化过程态 pending）：
 * - "committed" : 该阶段已成功产出并应用于本节点
 * - "failed"    : 该阶段尝试失败（且本节点尚无此前已 committed 的有效产出）
 * - "skipped"   : 玩家通过 skipStage 显式拒绝/撤销该阶段（区别于按 Stop 中途停机留空）
 */
export const StageStatus = Schema.Literals(["committed", "failed", "skipped"])
export type StageStatus = typeof StageStatus.Type

export const StageRecord = Schema.Struct({
  status: StageStatus,
  error: Schema.optionalKey(Schema.String),                   // 仅 status === "failed" 时记录简明摘要；完整报文与 fault 在 call 表中
  failedProducts: Schema.optionalKey(Schema.Array(ProductId)), // 仅 theater 部分或全部失败时记录失败的自动剧场产物 ID
})
export type StageRecord = typeof StageRecord.Type

/**
 * 稀疏阶段结果表（注：decide 失败直接硬报错不落盘，故已落盘节点的 decide 恒为成功或未启用，无需占键）：
 * 未启用、未运行（含被 Stop 提前终止）或正常完结无需额外标记的阶段一律缺省。
 */
export const StageMap = Schema.Struct({
  lookup: Schema.optionalKey(StageRecord),  // 仅降级失败时记 { status: "failed", error }
  direct: Schema.optionalKey(StageRecord),  // 仅降级失败时记 { status: "failed", error }
  narrate: Schema.optionalKey(StageRecord), // 仅 end === "truncated" 时记 { status: "failed", error }
  check: Schema.optionalKey(StageRecord),
  polish: Schema.optionalKey(StageRecord),
  record: Schema.optionalKey(StageRecord),
  theater: Schema.optionalKey(StageRecord),
  passage: Schema.optionalKey(StageRecord),
})
export type StageMap = typeof StageMap.Type

/**
 * 回合结束分类（严格区分故事终局、玩家主动叫停、上游异常截断）：
 * - "end"       : 正常完结，允许继续衍生子回合
 * - "over"      : 规则终局（card.rules.over 或 passage.end），拒绝子回合
 * - "stopped"   : 玩家主动点击 Stop 截停流式生成（用户主权行为，非故障）
 * - "truncated" : 上游异常截断（非空输出后触发 content-filter，或 prefill 第二段续写失败），已抢救保留半截正文
 */
export const TurnEnd = Schema.Literals(["end", "over", "stopped", "truncated"])
export type TurnEnd = typeof TurnEnd.Type

/** 兄弟版本来源：新增 "rewrite" 专指初轮 check 违规后管线自动生成的守卫重写版本 */
export const SiblingKind = Schema.Literals(["swipe", "reword", "edit", "rewrite"])
export type SiblingKind = typeof SiblingKind.Type
```

#### 2. `Turn<B>` 持久化结构瘦身（[`packages/runtime/src/journal.ts`](../packages/runtime/src/journal.ts)）
删除原有的 5 个碎片字段（`settlementStatus`、`settlementVersion`、`settlementAttempt`、`settlementError`、`passageStatus`）及历史遗留 `"cap"`：

```ts
// packages/runtime/src/journal.ts (变更字段)
export interface Turn<B> {
  // ... id, parent, input, deliveries, opportunities, read, boundary, passage, passageSeed,
  //     opening, beats, answers, brief, reply, fired, adjust, violated, changes, products 保持不变 ...
  end: TurnEnd
  sibling?: SiblingKind
  /**
   * 仅当 polish 实际改写了正文句子（polished !== raw）时保存润色前的叙述原稿。
   * - reply 始终存放当前生效正文（保障全文检索 SQL、导出与后续轮次 narratorHistory 反套话不传染，且保留 reasoning 块）；
   * - check 与重跑 polish 始终读取 `t.rawProse ?? textOf(t.reply)`，实现幂等重润与原稿核验；
   * - skipStage(node, "polish") 若存在 rawProse 则还原 reply 为原稿并清除 rawProse。
   */
  rawProse?: string
  stages?: StageMap
}
```

**关键语义不变量**：
1. **重跑已 `committed` 阶段失败时节点零改动**：若某阶段已处于 `status: "committed"`（已有生效的 `changes` 或已润色 `reply`），玩家手动 `runStage` 重跑但遭遇上游报错或中途点 `Stop`：**节点 JSON 纹丝不动**（不写 `{ status: "committed", error }` 混合态，也不清空已有成果），错误通过 SSE 流 `error` 事件提示玩家，且失败/取消的 `Call` 通过无节点 `Change` 归档进该节点的 Inspector `call` 表。
2. **显式跳过（`skipStage`）vs 中途按停（`Stop`）零混淆**：
   - 玩家按 `Stop`：停机指令，已中断及后续未跑阶段在 `stages` 中**保持缺省未标记**；
   - 玩家点 `skipStage(node, stage)`：明确表态本节点不使用该阶段，写入 `stages[stage] = { status: "skipped" }`（若此前 `record` 或 `polish` 已 `committed`，则同步撤销其 `changes/answers` 或还原 `rawProse`）。
3. **新建兄弟节点严禁继承旧阶段状态**：无论是 `sibling()` 从 `base` 派生兄弟节点，还是静态开场节点的 `edit` 分支（[`session.ts:1741`](../packages/runtime/src/session.ts#L1741) `{ ...t }` 拷贝），构造新节点时**必须显式剥离 `stages` 与 `rawProse`**，杜绝旧版本状态泄漏到新兄弟节点。

#### 3. SQLite 一步干净迁移（`user_version`: `v17 → v18`）与备份格式 `v4`
遵循 [`docs/standards/server.md`](standards/server.md)（在 PR 2 中一步执行）：
- 在 [`packages/server/src/sqlite.ts`](../packages/server/src/sqlite.ts) `steps` 末尾追加 `migrateTurnStages`（`latest = 18`）：
  - 遍历 `node` 表所有行：
    - `end === "cap"` 归一为 `"end"`；
    - 映射旧 `settlementStatus`：若旧节点含非空 `changes` / `answers` / 非剧场 `products` 且 `settlementStatus === "committed"`，写入 `stages.record = { status: "committed" }`；若 `settlementStatus === "skipped"`，写入 `{ status: "skipped" }`；若 `settlementStatus === "failed"`，写入 `{ status: "failed", ...(settlementError && { error: settlementError }) }`；若历史崩溃遗留 `settlementStatus === "pending"`，直接留空（等价于未跑完）；
    - 映射旧 `passageStatus`：`committed | skipped | failed` 同理迁入 `stages.passage`（`pending` 留空）；
    - 删除 `settlementStatus`、`settlementVersion`、`settlementAttempt`、`settlementError`、`passageStatus` 五个旧键。
- [`packages/runtime/src/session.ts`](../packages/runtime/src/session.ts) 启动校验拒绝仍带 `settlementStatus` 的未迁移快照，全栈零双轨兼容代码。
- [`packages/server/src/export.ts`](../packages/server/src/export.ts) 故事备份格式版本升至 `version: 4`。

---

### 2.2 模块 1 · 单原语原子落盘 `Log.Store` 与先折叠后提交（`runtime/src/log.ts`、`server/src/sqlite.ts`、`server/src/logbook.ts`）

#### 1. 保持单一 `store.write` 原语统一归档 `node` 与 `call`
无需在存储接缝增加第二个 `fileCalls` 方法，直接为 [`packages/runtime/src/log.ts`](../packages/runtime/src/log.ts) 的 `Store` 增加可选元数据泛型 `M = void`：

```ts
// packages/runtime/src/log.ts
export interface Store<T extends Noded, M = void> {
  read: () => Snapshot<T> | undefined
  write: (c: Change<T>, log: Log<T>, meta?: M) => void
}
```
在运行时与服务端绑定 `M = { readonly node: NodeId; readonly calls: readonly Call[] }`：
- **节点新增或演进落盘**（`Log.add` / `Log.amend`）：`held.commit(written, { node, calls })` 一次调用同时提交节点变更与该步收集的 `Call` 列表。
- **节点不变时的纯调用归档**（如已落盘后按 `Stop` 中断在途调用、重跑已 `committed` 阶段报错、或兄弟自动重写 0 字失败将 `Call` 记回初稿节点）：直接提交无节点变更 `held.commit([held.log, { head: held.log.head }], { node: nodeId, calls })`（与今天 `checkout` 到同一 `head` 产生的 `Change` 同构，且无需向 SSE 流发送空 `change` 事件）。
- **SQLite 单批事务合并（[`sqlite.ts`](../packages/server/src/sqlite.ts) + [`sqlite-calls.ts`](../packages/server/src/sqlite-calls.ts)）**：
  - 将 `dehydrateCall` 抽出的缺失 `blob` 插入、`call` / `call_ref` 插入、超 `traced (200)` 旧节点 `call` 淘汰步骤直接并入 `store.write` 的同一个顶层写 `batch(db, steps)`（仅当存在 `calls` 时先做 1 次缺失 `blob` 与过期节点的只读查询 `batch`，严守 `packages/app` `/__db` 无外层事务嵌套红线）。
- **[`packages/server/src/logbook.ts`](../packages/server/src/logbook.ts) 彻底只读化**：删除 `fileCalls` 回调、`pending: Call[]` 缓冲与 `action.kind` 特判；`Logbook` 仅消费事件流渲染终端输出与写入 `<data>/log/turns.jsonl`（0 字未落盘即报错的前置失败回合如常记录在 `turns.jsonl` 中）。

#### 2. 先折叠子树后提交（`commitAmendment` + `settleDescendants`）
提炼与 `setField`（[`session.ts:1766-1774`](../packages/runtime/src/session.ts#L1766-L1774)）完全一致的原子演进辅助函数：
1. 在同步提交点对当前最新节点应用 Reducer：`const patch = reduce(turnOf(nodeId))`，生成纯内存候选 `[nextLog, rawChange] = Log.amend(held.log, nodeId, patch)`；
2. 若该阶段声明了 `reconcileDescendants: true`（如 `record` 或 `check` 变更了 `fired`），**在调用 `held.commit` 落盘之前**先在候选树 `nextLog` 上按拓扑序遍历所有后代节点执行 `derived.at(Log.chain(nextLog, child.parent)).settle(child)`：
   - [`derived.ts:112-115`](../packages/runtime/src/derived.ts#L112-L115) 计算 `pre` 位于 `t.changes` 与 `t.answers` 之前，重算节点自身输入态天然无自污染；
   - [`world.ts:52`](../packages/runtime/src/world.ts#L52) `applyChanges` 对缺失实体 `patch/remove` 天然幂等跳过；
   - 若折叠中抛出任何规则/Schema 异常，本次提交整体拒绝，`held.log` 与 SQLite 保持原状零脏写；
3. 折叠通过后调用 `held.commit([nextLog, rawChange], callsMeta)` 落盘，并将受影响的后代节点 ID 作为 `invalidated` 随 `change` 事件广播。

---

### 2.3 模块 2 & 3 · 分段管线、兄弟重写与阶段实现（`runtime/src/pipeline/`）

#### 1. 前置阶段：`decide` 守住规则边界，`lookup` / `direct` 就地降级（不设 `PreStageSpec`）
前置阶段职责迥异，拒绝过度抽象：
- **`lookup`（上下文增强，可降级）**：捕获 `ModelError | NoModel | ConnectionError`，**保留失败前工具步骤已成功读取的 `lookup.delivered` 与 `lookup.disclosures`**，记录 `initialStages.lookup = { status: "failed", error }`，继续流向 `decide`。
- **`decide`（核心规则检定，不降级）**：卡片声明 `rules.actions.length > 0` 时，若 `decide` 模型调用失败，**直接让流报错终止**——此时尚未生成任何正文，无任何落盘损失，客户端自动将玩家输入与词条退回输入框（`fresh: true`），避免在无检定结果支撑下白跑整段失真 `narrate`。
- **`direct`（编导简报增强，可降级）**：开启 `card.director && open.length > 0` 时，若模型调用失败，回退至默认简报 `{ must: [], may: openIds }`，记录 `initialStages.direct = { status: "failed", error }`，继续流向 `narrate`。
- **前置重跑语义**：已落盘节点不设原地重跑前置阶段的动作；重抽前置阶段继续由 `swipe`（从 `lookup` 起建兄弟节点）与 `reword`（复用冻结前置快照从 `narrate` 起建兄弟节点）承担。

#### 2. 显式草稿目标的 `stage` 事件与 `narrate` / `edit` 即刻落盘
为消除服务端 [`server/src/turn.ts`](../packages/server/src/turn.ts) 与客户端 [`client/src/store.ts`](../packages/client/src/store.ts) 中靠「`narrate` 紧跟 `check`」猜测重写草稿的脆弱耦合（同时区分兄弟重写与带 `note` 的子级 `passage` 叙述），在 `Event` 的 `stage` 分支上显式声明草稿挂载目标：

```ts
export interface DraftTarget {
  readonly parent: NodeId | null
  readonly input: Input
  /** 若存在，表示本次 narrate 是对已落盘节点 replace 的守卫重写（客户端据此提取 prev 播放化灰动画） */
  readonly replace?: NodeId
}

// Event 分支更新：
// | { kind: "stage"; phase: Phase; draft?: DraftTarget }
```
- **初轮 `narrate`**（`act / swipe / reword / 动态 greet` 首段）：发出 `{ kind: "stage", phase: "narrate", draft: { parent, input } }`；若触发 `prefill` 续写第二段则发出不带 `draft` 的 `{ kind: "stage", phase: "narrate" }`，客户端无缝追加文本而不重置缓冲。
- **自动 `passage` 的子回合 `narrate`**：发出 `{ kind: "stage", phase: "narrate", draft: { parent: parentNodeId, input: { text: "" } } }`，客户端首次支持在父节点正下方实时流式展示过场草稿。
- **`narrate` 截断抢救与落盘矩阵**：
  - **正常完结**：`Log.add` 落盘 `end: "end"`（开局即终局则 `"over"`），继续执行后置管线。
  - **玩家在吐字后按 `Stop`**：立即 `Log.add` 落盘已有正文，`end: "stopped"`，后续阶段全部留空，**整轮立即结束**。
  - **吐出非空白正文后遇 `content-filter` 或 `prefill` 第二段续写报错**：抢救已有正文立即 `Log.add` 落盘，`end: "truncated"`，`stages.narrate = { status: "failed", error }`，跳过 `check` 与 `polish`（不拿残稿跑守卫重写或单句润色），继续尝试 `record` / `theater`（或允许玩家随时干预）。
  - **0 字非空白正文即报错 / 首字前按 `Stop`**：不落盘任何节点，按报错退回输入或 `"withdrawn"` 处理。
- **`edit` 玩家改稿即刻落盘**：`edit` 入场已持有玩家完整正文，**第 0 步直接 `Log.add` 落盘新兄弟节点**（显式清空 `stages` 与 `rawProse`），随后在其上顺序跑纯裁决 `check` 与 `record`——即便模型全挂，玩家手改的正文也 100% 落盘不丢。

#### 3. 管线级兄弟自动重写（`check` 纯裁决 → `sibling: "rewrite"`）
将自动纠偏重写从 `check` 内部剥离回 `TurnPipeline`，使 `check` 在初轮与手动 `runStage` 中**永远只是纯粹的裁决阶段**（输入 `turn.rawProse ?? proseOf(turn.reply)`，输出 `{ fired, violated }`）：
1. 初稿落盘为 `Node 1`（`parent: P`）后，跑首轮 `check` 并落盘 `Node 1` 的 `{ fired, violated, stages.check: committed }`（若 `check` 模型报错则落盘 `stages.check: failed`，跳过重写直奔 `polish`）。
2. 若非 `edit` 且发现 `violated.length > 0 || missedMust.length > 0`：
   - 管线在 `parent: P` 下启动至多 1 次修正叙述，发出 `{ kind: "stage", phase: "narrate", draft: { parent: P, input: node1.input, replace: node1.id } }`；
   - 客户端 `store.ts` 收到 `draft` 后设 `parent = P, prev = prose(node1)`，`drawn(line, draft)` 自动隐去 `Node 1` 并在原位播放 `dust` 旧稿化灰与新稿流式打字，**无需任何 `Draft.node` 新字段**；
   - **重写三分支收敛**：
     - **产出非空正文**：`Log.add` 落盘为新兄弟节点 **`Node 2`**（`sibling: "rewrite"`，`head` 移至 `Node 2`，`Node 1` 完好保留为 `1 / 2` 初稿版本供玩家随时切回），随后在 `Node 2` 上执行二次 `check → polish → record ∥ theater → passage`；
     - **重写吐字前上游 0 字报错**：不创建 `Node 2`，通过无节点 `Change` 将失败的重写 `Call` 归档至 `Node 1` 名下，清空草稿露回 `Node 1`，**管线自动回退至 `Node 1` 继续跑完 `polish → record ∥ theater → passage`**；
     - **玩家在重写吐字前按 `Stop`**：不创建 `Node 2`（如有已取消 `Call` 归档至 `Node 1`），清空草稿，**整轮直接停在 `Node 1` 结束，不再跑任何后续阶段**。

#### 4. 节点补丁阶段 `PostStageSpec`（Reducer 提交）与 `theater` / `passage` 分离
针对改写单节点自身的三个阶段（`check`、`polish`、`record`），定义基于 **Reducer** 的统一接口，彻底杜绝并发覆盖：

```ts
export interface PatchStageOutcome {
  readonly reduce: (current: Turn) => Omit<Turn, "id" | "parent">
  readonly reconcileDescendants?: boolean
}

export interface PatchStageSpec<Work = unknown> {
  readonly id: PatchStageId // "check" | "polish" | "record"
  readonly prepare: (assembly: Assembly, derived: Derived, log: Log.Log<Turn>, nodeId: NodeId) => Option.Option<Work>
  readonly execute: (work: Work, emit: StageEmit) => Effect.Effect<PatchStageOutcome, RecoverableStageError>
  readonly skip: (current: Turn) => PatchStageOutcome
}
```
- **`polish`**：始终扫描 `current.rawProse ?? proseOf(current.reply)`；Reducer 更新时仅替换 `reply` 文本与 `rawProse`、`stages.polish`，绝不触碰并发写入的 `products`；`skipStage(node, "polish")` 若有 `rawProse` 则还原 `reply` 并清掉 `rawProse`，标 `skipped`。
- **`record`**：彻底解除祖先 `record` 未完成/失败对后续 `act` 的拦截；成功提交时 Reducer 以新 `rec.changes`、`rec.answers` **整体替换**旧值，`products` **保留 `current.products` 中的 `theater` 键值、整体替换非剧场键值**；仅当 `Log.children(log, nodeId).length === 0`（当前为无子节点的叶子）时重算 `end: "over" | "end"`；`reconcileDescendants: true` 在提交前重折叠整棵后代子树。
- **`theater`（独立并发扇出形态 `runTheaters`）**：与 `record` 并发执行时，每个完成的剧场通过各自的同步 Reducer `{ ...cur, products: { ...cur.products, ...got } }` 增量落盘，互不覆盖；收尾汇总写入 `stages.theater`（全成记 `committed`，部分或全部失败记 `{ status: "failed", error, failedProducts }`）。手动 `runStage(node, "theater", product)` 指定 `product` 时按需重跑该单品（原 `demand`）；不传 `product` 时精准重跑 `failedProducts`（及已开启但缺省的自动剧场）。
- **`passage`（独立尾部衍生形态 `runPassage`）**：
  - **严格叶子约束**：`passage` 是追加新子节点而非原地补丁，**仅允许在无任何子节点的叶子节点（`Log.children(log, nodeId).length === 0`）上运行**。
  - 若 `passage` 失败（记 `stages.passage = { status: "failed", error }`），玩家既可点重试（`runStage(node, "passage")`）或跳过（`skipStage(node, "passage")`），也可以直接在该节点下发送普通新回合 `act`——一旦节点产生任何子节点，该节点上的失败 `passage` 自然翻篇失效（UI 不再展示未完成提示，`runStage(node, "passage")` 直接返回 `Rejected("passage requires a leaf node")`），无需在 `act` 时回头修改父节点。

---

### 2.4 模块 4 · 单向入站信号 `TurnSignal` 与全阶段一键 `Stop`（`packages/server/src/turn.ts`）

不向运行时注入复杂的反向回调对象，保持 [`server/src/turn.ts`](../packages/server/src/turn.ts) 从事件流单向 `track()` 推导 `phase / node / draft / narrating` 的简洁边界，仅把原本只有 `narrate` 监听的 `stop?: Stop` 升级为所有阶段共用的入站信号 `TurnSignal`（保持 CLI 与 GUI 在 `perform(s, a, signal)` 处严格对等）：

```ts
// packages/runtime/src/pipeline/signal.ts
export type SignalAction =
  | { readonly kind: "stop" }
  | { readonly kind: "skip"; readonly node: NodeId; readonly stage: PostStageId }

export interface TurnSignal {
  /** 是否已收到全局 Stop 指令 */
  readonly isStopped: Effect.Effect<boolean>
  /** 供 narrate 流 haltWhen 监听全局 Stop */
  readonly onStop: Effect.Effect<void>
  /** 供具体后置阶段 race：收到全局 Stop 或针对本 (node, stage) 的 skip 时立即完成并返回原因 */
  readonly awaitStage: (node: NodeId, stage: PostStageId) => Effect.Effect<"stop" | "skip">
}
```

#### 全局统一的 `Stop` 与运行中 `skipStage` 行为表

| 触发动作与在途位置 | 返回 / 响应 | 管线与存储行为 | 客户端表现 |
| --- | --- | --- | --- |
| **`POST /stop`：未落盘且未吐出正文首字** | `{ stopped: "withdrawn" }` | `Fiber.interrupt` 整条运行 Fiber；零数据库写入 | 撤下 `<Draft>`，原输入词与词条退回输入框 |
| **`POST /stop`：`narrate` 流式吐字中（未 `Log.add`）** | `{ stopped: "halted" }` | 触发 `signal.stop`；`narrate` 立即 `Log.add(end: "stopped")` 并归档前置与当次 `Call`；**后续阶段一律不跑、留空未标记，流立即正常收束** | 立即落定为 `stopped` 节点，占线锁瞬间解除，可立即点 `swipe / reword` 或继续输入 |
| **`POST /stop`：已落盘后的任意阶段（`check` / 兄弟重写 / `polish` / `record` / `theater` / `passage` / `runStage`）** | `{ stopped: "halted" }` | 触发 `signal.stop`；中断当前活跃阶段调用，通过无节点 `Change` 归档已取消 `Call`；**节点 `Turn` 状态不做任何修改，未跑阶段一律不跑，流立即正常收束** | Composer 的 `Stop` 按钮在**全部阶段全程可点**（移除 `!settling` 限制），一按即停，已有正文与已提交成果毫发无损 |
| **`POST /` `{ kind: "skipStage", node, stage }`（恰逢该阶段在途运行中）** | SSE `change` | 触发 `signal.skip(node, stage)`；仅中断该目标阶段（例如与 `theater` 并发的 `record` 被单独跳过，`theater` 不受干扰），落盘 `stages[stage] = { status: "skipped" }` + 已取消 `Call`，**管线继续推进后续阶段** | 单阶段跳过与整轮 `Stop` 共用同一信号原语且语义严丝合缝 |

---

### 2.5 Wire / API / Client / CLI 契约收敛（`api.ts`、`projection.ts`、`client/`、`cli/`）

#### 1. 编译期精确的 `Action` Schema（[`packages/runtime/src/session.ts`](../packages/runtime/src/session.ts)）
裁撤 `retryRecord`、`skipRecord` 与独立 `demand`；将 `theater` 从通用分支拆出，使非法 `product` 组合在类型层与 Schema 层直接不可表达：

```ts
export const StageAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("runStage"),
    node: NodeId,
    stage: Schema.Literals(["check", "polish", "record", "passage"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("runStage"),
    node: NodeId,
    stage: Schema.Literal("theater"),
    product: Schema.optionalKey(ProductId), // 传 product 为单品按需生成；不传为重跑失败/缺省自动剧场
  }),
  Schema.Struct({
    kind: Schema.Literal("skipStage"),
    node: NodeId,
    stage: PostStageId,
  }),
])
```

#### 2. `TimelineNode`、`TurnDetail` 与客户端克制交互
- **`TimelineNode` & `TurnDetail`**（[`projection.ts`](../packages/runtime/src/projection.ts)）：
  - 移除 `settlementStatus` 与 `settlementError`，替换为 `stages?: StageMap` 与 `canUnpolish?: boolean`（`TurnDetail` 提供 `rawProse?: string`）；
  - `end` 升级为 `TurnEnd`，`sibling` 升级为 `SiblingKind`（在客户端为 `"rewrite"` 补齐专属图标、多语言词条及文档术语说明）。
- **客户端阅读器与输入区规则**：
  1. **全时段可停、零输入硬锁**（[`composer.tsx`](../packages/client/src/composer.tsx)）：删除 `blocked()` 锁死逻辑与 `stoppable` 的 `!settling(phase())` 限制。
  2. **阶段故障与按需重入胶囊**（[`readings.tsx`](../packages/client/src/readings.tsx)）：
     - 对后置阶段 `status === "failed"`（且若为 `passage` 须满足该节点仍无子节点），轻量展示失败阶段名、错误摘要及「重试」（`runStage`）/「跳过」（`skipStage`）；
     - 对前置降级（`lookup` / `direct` 为 `failed`），仅在轮次底栏详情/Inspector 链路中低调标示，不弹打断式横幅；
     - **严格限定于 `head` 的安静补结算入口（消除卡片新增产物的历史噪音）**：当玩家在 `narrate` / `check` / `polish` 按 `Stop`（或因进程崩溃）导致 `stages.record === undefined` 时，**仅在当前阅读线末尾的 `head` 节点**（且当前 `storyCard` 存在启用的读数或非剧场产物规则时）于轮次操作栏安静提供一键「结算此轮」（`runStage(head, "record")`），绝不对历史旧节点做卡片产物倒推提示！

---

## 三、全链路时序对照：生产典型故障与一键全停演进

```mermaid
sequenceDiagram
  autonumber
  participant P as 玩家 (Client)
  participant C as TurnCoordinator
  participant R as TurnPipeline
  participant DB as SQLite (Log.Store)

  P->>C: POST / { kind: "act", input }
  C->>R: perform(session, act, signal)
  R->>R: lookup (成功) → decide (成功) → direct (503 超时 → 就地降级 {must:[], may:open})
  R->>P: stage: narrate (draft: {parent, input}) + 流式 delta...
  Note over R,DB: 正文流式完成！立即跨过物理防丢字分界线 (不写任何 pending)
  R->>DB: Commit #0: write(add Node 1 [stages:{direct:failed}], log, {node:1, calls:[lookup,decide,direct,narrate]})
  R->>P: event: change (Node 1 已安全落盘!)

  R->>R: check(Node 1) → 发现违反守卫规则!
  R->>DB: Commit #1: write(amend Node 1 [check:committed, violated], log, {node:1, calls:[check#1]})
  R->>P: event: stage (narrate, draft: {parent, input, replace: 1}) -> 原位化灰流式写兄弟稿
  R->>DB: Commit #2: write(add Node 2 [sibling:"rewrite"], log, {node:2, calls:[narrate#2]})
  R->>P: event: change (Node 2 成为 head，Node 1 作为 1/2 初稿版本完整保留!)

  R->>R: polish(Node 2) → 润色模型严苛风控拒绝!
  R->>DB: Commit #3: write(amend Node 2 [polish:failed], log, {node:2, calls:[polish]})
  R->>P: event: change (Node 2 正文毫发无损 + 显示 polish 重试/跳过胶囊)

  R->>R: record(Node 2) 慢速运行中...
  P->>C: 玩家按一次 Stop (POST /stop)
  C->>R: signal.stop() → 立即中断活跃 record 调用
  R->>DB: Commit #4: write({head: 2}, log, {node:2, calls:[cancelledRecord]}) (Node 2 状态不写伪标记)
  R->>P: event: end (整轮瞬间停机解锁；head 旁留有安静的补结算与重润入口)
```

---

## 四、不断主干的三阶段 PR 切分计划（Non-Breaking 3-Slice Plan）

为确保每一个合入 `main` 的 PR 均能独立通过全仓 `vp check`、`vp run verify`、`vp run verify:ui` 与 `packages/app` `bun run verify`：

1. **PR 1 · 存储接缝统一归档 `Call` 与 `Logbook` 纯只读化（零 Schema 变更，`user_version` 保持 `v17`）**：
   - 扩展 `Log.Store.write(change, log, meta?)`，在 `sqlite.ts` / `sqlite-calls.ts` 中实现节点更新与 `call` 追踪的单批事务写入（含无节点 `Change` 纯调用归档），将 `logbook.ts` 彻底改造为无数据库写副作用的纯流观察器；
   - 验证 `packages/app` `/__db` 同步桥接预算与 `logbook.test.ts` / `data.test.ts` 全绿。
2. **PR 2 · 核心分段管线、Schema `v18`、即刻落盘、兄弟重写与全阶段 `Stop`（`runtime` + `server` + `client/cli` 机械对齐）**：
   - 落地 `stage-state.ts`、结果态 `StageMap`、`TurnEnd`（含 `"truncated"`）、`rawProse`、`sibling: "rewrite"` 及 SQLite `v17 → v18` 单步迁移（`backup` `v4`）；
   - 拆解 `runtime/src/pipeline/`：`lookup`/`direct` 就地降级、`decide` 守规则、`narrate` 截断抢救矩阵与即刻 `Log.add`、`edit` 即刻 `Log.add`（剥离旧 `stages`/`rawProse`）、纯 `check` + 兄弟自动重写、显式 `stage.draft`、单向入站 `TurnSignal` 与一键全停 `Stop`；
   - 同步完成 `StageAction`（`runStage` / `skipStage`）在 `api.ts`、`cli-host.ts` 与 `packages/client` 的类型及调用点对齐，放开 Composer 全阶段 `Stop` 按钮。
3. **PR 3 · 解除输入硬锁、任意节点重入、子树预折叠广播与客户端阶段交互（`runtime` + `client`）**：
   - 移除 `record` / `passage` 对后续 `act` 的硬阻塞与 Composer `blocked()` 锁；
   - 完整开放 `check`、`polish`（`rawProse` 幂等重润与 `skipStage` 还原原稿）、`record`（Reducer 整体替换 + 提交前 `settleDescendants` + `invalidated` 广播 + 已提交节点重跑失败零损毁）、`theater`（单品按需生成与失败项补跑）及叶子约束 `passage` 的任意重入；
   - 升级客户端阶段状态胶囊、`SiblingKind` `"rewrite"` 图标与仅限 `head` 的安静补结算入口，补齐 `@effect/vitest` 属性测试与 `@solidjs/diagnostics` 归因断言。

---

## 五、测试与机器可检验收契约（Interface-Level Verification）

全部在模块接缝上使用确定性 `Deferred` 闸门（严禁 `setTimeout`）与 `@effect/vitest`（`it.effect` / `it.prop`）建立机器可检验收：

1. **防丢字、结果态纯洁性与降级边界（`packages/runtime/test/pipeline.test.ts`）**：
   - **属性测试（`it.prop`）**：对全阶段卡片随机注入 `lookup`、`direct`、`check`、兄弟 `rewrite`、`polish`、`record`、`theater`、`passage` 任意子集的 `ModelError | NoModel | ConnectionError`（保持 `decide` 成功且 `narrate` 首段非空），断言：**100% 组合下节点均落盘且正文零丢失**，数据库 JSON 中**永不出现 `"pending"`**，`decide` 报错时零落盘并原样退回输入。
   - **兄弟重写与 `edit` 边界单测**：覆盖 `check` 违规生成 `sibling: "rewrite"` 双版本保留初稿、重写 0 字上游报错回退 `Node 1` 跑完后续阶段、重写首字前按 `Stop` 直接停在 `Node 1`、以及开场/普通节点 `edit` 在模型全挂时仍成功落盘且不残留旧 `stages`/`rawProse`。
2. **全阶段一键 `Stop` 与单阶段在途 `skipStage` 矩阵（`packages/server/test/stop-matrix.test.ts`）**：
   - 用 `Deferred` 逐一挂起 `lookup`、`decide`、`direct`、`narrate`（首字前 / 首字后）、`check`、兄弟重写（首字前 / 流式中）、`polish`、`record`、`theater`、`passage` 及手动 `runStage`，触发 `POST /stop`：
     - 首字前且未落盘点位一律返回 `"withdrawn"`、零落盘；
     - 其余全部点位立即返回 `"halted"`、毫秒级结束流、未完成阶段在 `stages` 中保持留空、已取消 `Call` 经无节点 `Change` 完整归档至 SQLite `call` 表，且 **`Stop` 后绝不再发出任何后续模型请求**；
     - 在并发 `record ∥ theater` 中发送 `skipStage(node, "record")`，断言仅 `record` 中断并标 `skipped`，`theater` 正常完结落盘。
3. **历史重入、并发 Reducer 与子树预折叠原子性（`packages/runtime/test/reentry.test.ts`）**：
   - 在多轮长链第 2 轮执行 `runStage(2, "record")`，断言 `changes` 为替换而非追加、后代节点状态全部重算对齐（返回精确 `invalidated`）、非叶子节点绝不误生 `passage`；
   - 对已 `committed` 节点执行 `runStage` 注入报错或中途 `Stop`，断言原 `Turn` JSON 分毫不改、失败 `Call` 归入 `trace`；
   - 验证 `polish → 换禁词表 runStage("polish") → skipStage("polish")` 往返后与 `narrate` 初稿逐字相等。
4. **SQLite `v18` 迁移、桥接预算与前端 UI 诊断**：
   - `v17 → v18` 全状态组合迁移单测（旧键清零、`pending` 归一留空、`call` 外键不因更新级联丢失）；
   - `packages/app/test/page.test.ts` 无嵌套事务且满足 `/__db` 同步桥接次数上限；
   - `packages/client` `vp run verify:ui` 验证全阶段 `Stop` 可点、输入框无硬锁、兄弟重写与 `passage` 流式草稿在 `attach` 下零重影，且 `@solidjs/diagnostics` 零告警。
