# 分段回合管线、原子落盘与可重入 Effect 编排 · SDD 与深模块设计契约（Issue #308）

2026-12-02，基于主干 `1f0b9ee8`（`v0.17.0`，已合入 Effect `4.2.0`、`#293` 类型化错误与 `diagnose`、`#294` 全链路品牌化 ID、`#295` `TavernApi` 声明式 HTTP 契约与 `Scope`/`Clock` 生命周期、`#306` 纯值 `Assembly` / `TurnMemoCore` 与双层有界缓存）。作为解决 [#308](https://github.com/piepiaspace/effect-tavern/issues/308) 生产联调暴露的「后置阶段报错销毁已生成正文」、「前置/后置硬编码串行阻塞」、「`stop()` 在 `check`/`polish` 阶段失灵」、「`Log.Store` 与 `Logbook` 落盘分裂」及「单阶段不可独立重入」的统一架构设计与验收契约。

**核心定论：坚守「`narrate` 正文即核心资产，其余阶段皆为可降级或可重入的增量演进」与「单步干净迁移（SQLite `user_version` `v17 → v18`）、零双轨兼容」两大不变量；将目前耦合在 1869 行 `session.ts`、`server/src/turn.ts` 与 `logbook.ts` 中的过程式脚本拆解为五个职责正交的 Effect v4 深模块——实现 `narrate` 产出即原子落盘（节点 + 调用链同批入库）、全阶段显式降级不丢字、任意阶段一键可中断（点停即停整轮）、解除 `record`/`passage` 对后续输入的硬锁，以及正流程与单阶段重入 100% 共享同一套声明式 `StageSpec` 编排器。**

---

## 0. 根因诊断：五个浅层接缝与硬编码病灶（Shallow Modules & Hardcoded Seams）

多模型路由在真实卡片联调中（如主力大模型跑 `narrate`、轻量或审查更严的模型跑 `lookup` / `check` / `polish` / `record`）暴露的整轮打回与卡死，表面上是 `Log.add` 位置偏后，深层根因则是**请求生命周期与持久化落盘被硬编码拆散在五个泄漏内部状态的接缝中**：

| 浅层接缝 | 现状病灶（Hardcoding & Information Leakage） | 生产级联后果（丢字 / 丢 Trace / 死锁 / 桥接放大） |
| --- | --- | --- |
| **1. 巨型过程式 `turn()` 与复制粘贴的重入逻辑**<br/>（[`runtime/src/session.ts`](../packages/runtime/src/session.ts)） | 500 行的 `turn()` 用十几个可变 `let` 变量（`deliveries / end / cut / reply / fired / violated / work / failure`）硬编码串联 9 个阶段；`Log.add` 卡在 `check(+rewrite)` 与 `polish` 之后；重入逻辑另起炉灶手写 `settleRecord`、`pass`、`demand` 三套状态机。 | `polish` 或 `check`（含自动重写）一旦被上游风控拒绝、超时或报 `NoModel`/`ConnectionError`，**整轮直接回滚，已流式写完的数千字正文灰飞烟灭**；`theater` 自动触发也漏捕了 `NoModel` / `ConnectionError`。 |
| **2. 节点落盘与 Inspector 调用链落盘分裂**<br/>（[`sqlite.ts`](../packages/server/src/sqlite.ts) ↔ [`logbook.ts`](../packages/server/src/logbook.ts) ↔ [`sqlite-calls.ts`](../packages/server/src/sqlite-calls.ts)） | `Log.Store` 仅写 `node` 与 `story` 表；而 `call` 表（`GET /nodes/:id/trace` 的数据源）竟塞在终端日志观察器 `logbook.ts` 中靠嗅探 `e.node` 或硬编码 `action.kind === "retryRecord" \|\| action.kind === "demand"` 触发，且包在吞错的 `safe()` 内。 | ① `Log.add` 前任何阶段失败因 `node === undefined` 导致整轮已发生的 `lookup`/`narrate`/`polish` 请求在 Inspector 中**全部丢失**；② `settleRecord` 启动时为写随机 `settlementAttempt` UUID 先做一次冗余 `UPDATE node`，叠加每次 `Log.amend` 与 `storyCalls.add` 各自拆批，单轮产生 **8～12 次独立同步 SQLite `batch()`**，拖慢 `packages/app` `/__db` 同步桥接。 |
| **3. 四套互不兼容的中断取消机制**<br/>（[`server/src/turn.ts`](../packages/server/src/turn.ts) ↔ [`session.ts`](../packages/runtime/src/session.ts) ↔ [`composer.tsx`](../packages/client/src/composer.tsx)） | 首字前靠 `Fiber.interrupt(r.fiber)`；`narrate` 流式中靠 `r.halt`（`Deferred`）；`record/theater/passage` 靠 `session.ts` 内三个手工 `Map<NodeId, Deferred>`（`attempts / afterScene / transitions`）；`demand` 因 `r.node` 未赋值误走 `"withdrawn"`。 | `narrate` 吐字后进入 `check` 或 `polish` 时，`r.narrating === true` 且 `r.phase !== "record"`，点 `stop()` 只会 resolve 无人监听的 `r.halt` **沦为空操作**；前端 `composer.tsx:38` 甚至写死 `!settling(phase())` 被迫隐藏停止按钮；且 `narrate` 中途点停后仍背着用户继续发 `record` 请求。 |
| **4. 碎片化的节点状态字段与破坏性润色**<br/>（[`journal.ts`](../packages/runtime/src/journal.ts) ↔ [`projection.ts`](../packages/runtime/src/projection.ts)） | `Turn` 仅有 `settlementStatus / settlementVersion / settlementAttempt / settlementError / passageStatus`，`passage` 报错直接覆盖 `settlementError`，`TimelineNode` 把 `passageStatus` 强塞进 `settlementStatus`；`polish` 原地覆盖 `reply` 不留原稿。 | 前置降级（`lookup`/`decide`/`direct`）与 `check`/`polish`/`theater` 失败在节点上无迹可寻；`polish` 一旦改坏句子无法还原，改禁词表或换模型后也无法基于未润色原稿幂等重润；`end: "stopped"` 同时混用玩家主动停止与异常截断。 |
| **5. 硬锁后续回合与专用动作词汇膨胀**<br/>（`session.ts` ↔ `api.ts` ↔ `client/src/turn.ts`） | 祖先链上任一节点 `record` 或 `passage` 为 `pending/failed` 即硬拒绝 `act` 与 `demand`，前端锁死输入框；`committed/skipped` 终态禁止重跑 `record`；动作协议专设 `retryRecord / skipRecord / demand`。 | 模型抽风导致 `record` 失败时，玩家被迫手动点「跳过」才能继续打字；事后修好路由也无法回头补算历史轮次的世界状态（尽管 `derived.ts` + `world.ts` 原本具备纯函数重折叠能力）。 |

```mermaid
flowchart LR
  subgraph Before["现状：串行全回滚、四套取消原语与分裂落盘"]
    P1["lookup / decide / direct<br/>(任一报错 → 整轮挂死)"] --> N1["narrate 流式写完正文<br/>(content-filter/prefill 失败 → 丢弃已写正文)"]
    N1 --> C1["check (+rewrite) → polish<br/>(报错/拒绝 → 销毁全部正文 + 丢弃全部 Call Trace;<br/>点 Stop → 命中无人监听的 r.halt 空操作)"]
    C1 --> ADD["Log.add 落盘<br/>(过晚)"]
    ADD --> REC["record / passage<br/>(冗余写 UUID + 硬锁后续输入 + 终态禁止重入)"]
    REC -.->|"嗅探事件硬编码写库"| LB["logbook.ts 夹带写 call 表"]
  end
```

---

## 一、总体深模块架构与接缝划分（Deep Modules & Seams）

按 `codebase-design` 深模块原则，我们将散落在 `session.ts`、`server/src/turn.ts`、`sqlite.ts` 与 `logbook.ts` 的生命周期与持久化逻辑收敛为 **五个边界锐利的子模块**：

```mermaid
flowchart TB
  Action["契约层 · Stage & Action Schema (runtime/src/stage-state.ts + journal.ts + api.ts)<br/>稀疏 StageMap · TurnEnd 语义分离 · rawProse 原稿锚点 · 统一 runStage / skipStage"]
  Coord["模块 4 · TurnCoordinator (server/src/turn.ts)<br/>单一 Run Scope + StageControl · 首字前撤回 / 落盘后中断当前阶段 · 单写者收敛"]
  Runner["模块 2 · StageRunner & Pipeline (runtime/src/pipeline/runner.ts)<br/>runPreStage (显式降级) → NarrateCommit (落盘分界) → runPostStage (正流程与重入同构)"]
  Specs["模块 3 · Declarative Stage Specs (runtime/src/pipeline/stages/*.ts)<br/>lookup · decide · direct · narrate · check · polish · record · theater · passage"]
  Store["模块 1 · Atomic TurnStore & Subtree Reconciler (runtime/src/log.ts + server/src/sqlite.ts)<br/>Change&lt;Turn&gt; + Calls 单批原子事务 · 下游子树重结算与 invalidated 广播"]
  Logbook["旁路观察 · Pure Logbook (server/src/logbook.ts)<br/>纯只读 Stream 观察器（终端 UI + turns.jsonl），零数据库写副作用"]

  Action --> Coord
  Coord --> Runner
  Runner --> Specs
  Runner -->|"每次节点创建/演进原子提交"| Store
  Coord -.->|"只读事件流"| Logbook
```

### 核心架构收益
1. **物理级防丢字分界线**：`narrate` 一旦产出非空白正文（哪怕上游中途 `content-filter` 截断、`prefill` 续写失败或玩家点停），立即通过 `TurnStore` 执行首次原子 `Log.add`（连同前置阶段与 `narrate` 的全部 `Call` 追踪一并入库）。此后任何阶段报错、拒绝、超时、甚至进程 `SIGKILL`，正文已在 SQLite 落袋为安。
2. **正流程与单阶段重入同构**：`check`、`polish`、`record`、`theater`、`passage` 全部实现统一的 `PostStageSpec` 接口。完整回合管线的后半程只是按序调度这组 `PostStageSpec`，玩家事后点击单阶段重试/补跑也是调用同一个 `runPostStage(nodeId, spec)`——彻底消灭两套代码路径。
3. **单一写者与零竞态取消**：废除全部手工 `Map<NodeId, Deferred>` 与 `settlementVersion + 1` 竞态补丁。无论玩家点 `Stop` 还是对运行中阶段点 `skipStage`，均通过 `TurnCoordinator` 向当前活跃阶段的子 `Fiber` 发送带原因中断信号，**唯一由 `runPostStage` 的收尾块完成单次原子落盘**。
4. **落盘归仓与桥接减负**：`Logbook` 彻底剥离 SQLite `call` 表写入职责；节点变更与当阶段 `Call` 追踪在同一存储边界原子批处理落盘，消除 `settleRecord` 启动时的冗余 UUID 写盘与跨模块碎片化 `batch()`。

---

## 二、Schema 驱动契约与各深模块详细设计

### 2.1 契约层 · 节点 Schema、阶段状态代数与迁移（`runtime/src/stage-state.ts`、`journal.ts`、`sqlite.ts`）

#### 1. 阶段标识、稀疏状态表与 `TurnEnd` 语义正交化
新建 [`packages/runtime/src/stage-state.ts`](../packages/runtime/src/stage-state.ts)，作为 `runtime`、`server`、`client` 共享的零副作用 Schema 与纯状态转移模块：

```ts
// packages/runtime/src/stage-state.ts
import { Schema } from "effect"
import { ProductId } from "./ids.ts"

export const PreStageId = Schema.Literals(["lookup", "decide", "direct"])
export type PreStageId = typeof PreStageId.Type

export const PostStageId = Schema.Literals(["check", "polish", "record", "theater", "passage"])
export type PostStageId = typeof PostStageId.Type

export const TrackedStageId = Schema.Literals([
  "lookup",
  "decide",
  "direct",
  "narrate",
  "check",
  "polish",
  "record",
  "theater",
  "passage",
])
export type TrackedStageId = typeof TrackedStageId.Type

export const StageStatus = Schema.Literals(["pending", "committed", "failed", "skipped"])
export type StageStatus = typeof StageStatus.Type

export const StageRecord = Schema.Struct({
  status: StageStatus,
  error: Schema.optionalKey(Schema.String),                 // 面向 UI 的简明故障摘要；完整报文与 fault 在 call 表中
  failedProducts: Schema.optionalKey(Schema.Array(ProductId)), // 仅 theater：多并发自动剧场中部分失败的产物 ID
})
export type StageRecord = typeof StageRecord.Type

export const StageMap = Schema.Struct({
  lookup: Schema.optionalKey(StageRecord),
  decide: Schema.optionalKey(StageRecord),
  direct: Schema.optionalKey(StageRecord),
  narrate: Schema.optionalKey(StageRecord),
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
 * - "truncated" : 上游异常截断（如非空输出后触发 content-filter，或 prefill 第二段续写失败），已抢救保留半截正文
 */
export const TurnEnd = Schema.Literals(["end", "over", "stopped", "truncated"])
export type TurnEnd = typeof TurnEnd.Type
```

#### 2. `Turn<B>` 持久化结构瘦身与升级（[`packages/runtime/src/journal.ts`](../packages/runtime/src/journal.ts)）
删除原有的 5 个碎片字段（`settlementStatus`、`settlementVersion`、`settlementAttempt`、`settlementError`、`passageStatus`）以及历史遗留的 `"cap"`，替换为 `stages` 与 `rawProse`：

```ts
// packages/runtime/src/journal.ts (增量变更部分)
export interface Turn<B> {
  // ... 保持 id, parent, input, deliveries, opportunities, read, boundary, passage, passageSeed,
  //     opening, beats, answers, brief, reply, fired, adjust, violated, sibling, changes, products 不变 ...
  end: TurnEnd
  /**
   * 仅当 polish 实际改写了正文句子（polished !== raw）时保存润色前的叙述原稿。
   * - reply 始终存放当前生效正文（保障全文检索 SQL、导出与后续轮次 narratorHistory 上下文反套话不传染，且保留 reasoning 块）；
   * - 重跑 polish 始终扫描 `t.rawProse ?? textOf(t.reply)`，实现无限次幂等重润；
   * - skipStage(node, "polish") 若存在 rawProse 则一键还原原稿并清除 rawProse。
   */
  rawProse?: string
  /**
   * 稀疏阶段状态表：当前卡面未启用或本轮不适用（not-applicable）的阶段不写入键，保持自由对话与轻量卡零存储噪音。
   * greeting 静态开场节点无模型阶段，stages 为 undefined 或空对象。
   */
  stages?: StageMap
}
```

**关键语义不变量（消除一切含混状态）**：
1. **稀疏缺省即不适用（Absent = N/A）**：例如自由对话卡无 `actions`、无 `director`、无 `guard`、无禁词命中、无 `products`、无 `passages`，落盘节点 `stages` 为空（或仅含实际触发的阶段），绝不塞满一堆无意义的 `"committed"`。`narrate` 正常完结时同样无需占键，仅当 `end === "truncated"`（记录 `{ status: "failed", error }`）或 `check` 自动重写中途失败保留初稿时记录诊断。
2. **`end: "stopped"` vs `end: "truncated"` 零混淆**：
   - 玩家主动点 `Stop` → `end: "stopped"`（中性徽标「已停止」，不标红报错）；
   - 上游在吐出 `> 0` 非空白字符后返回 `finishReason === "content-filter"`，或 `prefill` 续写第二段请求报错 → 抢救已吐出的正文落盘，设 `end: "truncated"` 且 `stages.narrate = { status: "failed", error }`（醒目提示「正文被截断，已保留前半部分」，Inspector 可查完整 `fault`）。
   - 若 `narrate` 吐出 **0 个非空白正文字符**即失败 → 无正文可保，**不落盘任何空壳节点**，流直接返回 `error` 并将玩家输入退回输入框。
3. **重入已 `committed` 阶段失败时的零数据损毁代数**：
   - 若某阶段此前已处于 `status: "committed"`（如节点已有生效的 `record` 世界变更 `changes` 或已润色正文），玩家手动发起 `runStage` 重跑但遭遇上游 500/超时：**绝不清空已有生效数据**！尝试期工作区是局部隔离的，失败时原 `changes / answers / reply` 原封不动，失败的 `Call` 照常归档进该节点的 Inspector 追踪，同时将 `stages[stage]` 记为 `{ status: "committed", error: lastFaultMessage }`（并通过流 `error` 提示本次重跑未成功）——彻底杜绝「想换个模型重算状态，结果 API 超时把原状态清空归零」的事故。
   - 若玩家显式执行 `skipStage(node, "record")` 或 `skipStage(node, "polish")`：则明确表达「撤销/不使用该阶段产出」，将 `record` 的 `changes / answers` 与非剧场 `products` 清空（重算下游子树）或将 `polish` 还原回 `rawProse`，状态置为 `{ status: "skipped" }`。

#### 3. SQLite 一步干净迁移（`user_version`: `v17 → v18`）与备份格式 `v4`
遵循 [`docs/standards/server.md`](standards/server.md)：
- 在 [`packages/server/src/sqlite.ts`](../packages/server/src/sqlite.ts) `steps` 末尾追加单步事务迁移 `migrateTurnStages`（`latest = 18`）：
  - 遍历 `node` 表所有行：
    - `end === "cap"` 归一为 `"end"`；
    - 将旧字段映射至稀疏 `stages`：若旧节点含非空的 `changes` / `answers` / 非剧场 `products` 或 `settlementStatus !== "committed"`，写入 `stages.record = { status: settlementStatus === "pending" ? "failed" : settlementStatus, ...(settlementError && { error: settlementError }) }`（注：升级时静态库中遗留的 `"pending"` 均属历史中断态，直接归一为可重试的 `"failed"`）；
    - 若存在 `passageStatus`，映射至 `stages.passage = { status: passageStatus === "pending" ? "failed" : passageStatus, ...(passageStatus === "failed" && settlementError && { error: settlementError }) }`；
    - 删除 `settlementStatus`、`settlementVersion`、`settlementAttempt`、`settlementError`、`passageStatus` 五个旧键。
- [`packages/runtime/src/session.ts`](../packages/runtime/src/session.ts) 启动校验同步收紧为检查新格式（拒绝含旧 `settlementStatus` 的未迁移快照），**运行时、服务端与客户端零双轨分支**。
- [`packages/server/src/export.ts`](../packages/server/src/export.ts) 故事 JSON 备份头版本号从 `version: 3` 升至 `version: 4`。

---

### 2.2 模块 1 · 原子落盘接缝 `TurnStore` 与下游子树重算器（`runtime/src/log.ts`、`runtime/src/subtree.ts`、`server/src/sqlite.ts`、`server/src/logbook.ts`）

#### 1. 统一节点与调用追踪的原子提交接口
将原本挂在 `Logbook` 上的 `fileCalls` 收归存储正门。在 [`packages/runtime/src/log.ts`](../packages/runtime/src/log.ts) 保持纯树结构零外部依赖的同时，支持可选附带元数据提交：

```ts
// packages/runtime/src/log.ts
export interface Store<T extends Noded, M = void> {
  read: () => Snapshot<T> | undefined
  write: (c: Change<T>, log: Log<T>, meta?: M) => void
}
```
在 `session.ts` 中绑定 `M = { readonly node: NodeId; readonly calls: readonly CallEvent[] }`：
- 每次 `Log.add`（`narrate` 落盘瞬间）或 `Log.amend`（任一后置阶段完成 / 失败 / 中断跳过瞬间），通过单一 `commitTurn(written, calls)` 原语把 **`Change<Turn>` 与当阶段产生的全部 `CallEvent`（含成功、降级失败、预算耗尽、被中断取消）一并交给 `store.write`**。
- 在 [`packages/server/src/sqlite.ts`](../packages/server/src/sqlite.ts) 与 [`sqlite-calls.ts`](../packages/server/src/sqlite-calls.ts) 中合并 SQL 步骤：
  - 无 `calls` 时（如 `checkout`、`setField`、静态 `greet`、空闲态 `skipStage`）：**1 次 `batch(db, steps)`** 完成 `node` 更新 + `story` 头指针更新。
  - 含 `calls` 时：先用 `dehydrateCall` 提取去重文本块，若存在待查缺失 `blob` 或超 `traced (200)` 淘汰节点则 1 次预读 `batch`，随后在 **同一个写 `batch(db, steps)`** 内原子执行：`node` upsert + `story` 更新 + 缺失 `blob` 插入 + `call` / `call_ref` 插入 + 过期节点 `call` 清理！
  - **严守 `packages/app` `/__db` 铁律**：所有 `batch()` 均位于顶层同步写边界，零外层 `db.transaction` 嵌套。相比现状（`Log.add` + 冗余 `attempt` `amend` + 多次分散 `storyCalls.add`），每阶段落盘严格收敛为 **1～2 次桥接调用**，且彻底消灭「节点落了盘但 `call` 漏写」或「`Log.add` 前报错丢光整轮 `call`」的不一致。
- **[`packages/server/src/logbook.ts`](../packages/server/src/logbook.ts) 纯粹化**：删掉 `file: (node, calls) => void` 参数、`pending: Call[]` 队列与 `action.kind` 硬编码分支；`Logbook` 仅做只读 `Stream.tap` + `Stream.onExit`（绘制终端实时行与追加 `<data>/log/turns.jsonl`）。

#### 2. 共享下游子树重结算器（`reconcileSubtree`）
将原先仅写在 `setField`（[`session.ts:1768-1774`](../packages/runtime/src/session.ts#L1768-L1774)）里的后代重算提炼为独立纯函数模块，供 `setField`、`runStage("record")`、`skipStage("record")`、`runStage("check")` 共用：

```ts
// packages/runtime/src/pipeline/subtree.ts
export const settleDescendants = (
  log: Log.Log<Turn>,
  derived: Derived,
  rootId: NodeId,
): readonly NodeId[] => {
  const affected = new Set<NodeId>([rootId])
  for (const t of [...log.nodes.values()].sort((a, b) => a.id - b.id)) {
    if (t.id !== rootId && (t.parent === null || !affected.has(t.parent))) continue
    derived.at(Log.chain(log, t.parent)).settle(t)
    affected.add(t.id)
  }
  return [...affected].filter((id) => id !== rootId)
}
```
- **为什么历史节点重跑 `record` 在数据结构上天然安全**：
  1. [`derived.ts:112-115`](../packages/runtime/src/derived.ts#L112-L115) 中 `settleFresh` 计算 `pre = { fields: b.s, world: tx.world }` 严格发生在 `tx.replay(t.changes)` 与 `rpg.settleReadouts(b.s, t.answers)` **之前**——因此对任意节点重跑 `record` 时读取的输入世界态 `pre` 永远不受该节点旧 `changes / answers` 污染；
  2. [`world.ts:52`](../packages/runtime/src/world.ts#L52) 的 `applyChanges` 在重放下游历史节点的 `patch_entity` / `remove_entity` 时，若祖先重算后某 `entityId` 不再存在会自动幂等跳过（`if (c.kind !== "insert_entity" && !Object.hasOwn(rows, c.entityId)) continue`），绝不会因历史分支重基底而抛异常崩毁故事树；
  3. 修改节点 $N$ 生成新 `Turn` 引用后，`settledFrom`（`WeakMap<Turn, ...>`）自动沿子树逐层失效重算，返回的 `invalidated` ID 列表经 [`library.ts:612`](../packages/server/src/library.ts#L612) 映射为 SSE `change.updated: TimelineNode[]`，客户端状态栏、字段差值与 `latest` 视图一次性自动对齐。

---

### 2.3 模块 2 & 3 · Effect 声明式管线与阶段描述符（`runtime/src/pipeline/`）

将原 `session.ts` 拆分为轻量门面 `session.ts`（仅负责装配路由与同步读投影）+ `pipeline/` 子目录（`runner.ts`、`calls.ts`、`stages/{lookup,decide,direct,narrate,check,polish,record,theater,passage}.ts`）。

#### 1. 统一可恢复错误边界与阶段级调用收集器（`calls.ts`）
```ts
// 所有模型与连接配置期可恢复错误（绝不漏捕 NoModel / ConnectionError）
export type RecoverableStageError = ModelError | NoModel | ConnectionError

export const isRecoverableStageError = (u: unknown): u is RecoverableStageError =>
  u instanceof ModelError || u instanceof NoModel || u instanceof ConnectionError
```
每个阶段执行时挂载独立的调用收集上下文 `StageEmit`（包装外层流 `emit`：向流实时推送 `stage / exchange / delta / call` 事件的同时，将当次产生的 `CallEvent` 推入阶段局部数组 `calls: CallEvent[]`，确保无论阶段成功、报错还是被 `Fiber.interrupt` 中断，局部 `calls` 都能完整移交给 `TurnStore` 归档）。

#### 2. 前置阶段组合子 `PreStageSpec`（非阻塞显式降级）
```ts
export interface PreStageSpec<Ctx, Out> {
  readonly id: PreStageId
  readonly applies: (ctx: Ctx) => boolean
  readonly run: (ctx: Ctx, emit: StageEmit) => Effect.Effect<Out, RecoverableStageError>
  /** 失败时基于局部已收集产物（如 lookup 已完成步骤）计算安全降级值 */
  readonly fallback: (ctx: Ctx, error: RecoverableStageError) => Out
}
```
各前置阶段降级契约（全部不中断流，直通 `narrate`）：
- **`lookup`**：`decisionPass` 失败照常回退 LLM `native("lookup")`；若 LLM `lookup` 亦失败（含风控拒绝、预算耗尽、`NoModel`、`ConnectionError`），**保留失败前工具步骤已成功交付并冻结的 `lookup.delivered` 与 `lookup.disclosures`**，记 `stages.lookup = { status: "failed", error }`，继续进入 `decide`。
- **`decide`**：卡片声明 `rules.actions.length > 0` 时运行；若模型调用失败，**一律降级为 `beats = []`（等效 `next: "end"`，零 beat 结算）**，记 `stages.decide = { status: "failed", error }`，继续进入 `gate → direct → narrate`（不设 RPG 强机制卡硬阻塞特例，把重抽决定权通过显式徽标交还玩家 `swipe`）。
- **`direct`**：开启 `card.director && open.length > 0` 时运行；失败降级为代码默认简报 `{ must: [], may: openIds }`，记 `stages.direct = { status: "failed", error }`，冻结门槛条目后进入 `narrate`。
- **前置阶段重入边界**：因 `lookup / decide / direct` 的产出是构造 `narrate` 提示词的前置输入，已落盘节点**不提供**原地重跑前置阶段的动作；重跑前置阶段由语义明确的树分支动作承担——`swipe`（从 `lookup` 起重建兄弟节点）与 `reword`（复用冻结的前置快照从 `narrate` 起重建兄弟节点）。

#### 3. 核心阶段 `narrate` 与落盘分界点（`NarrateCommit`）
`narrate` 负责流式生成（及可选的 `finishReason === "length" && M.prefill` 单次续写）：
- **异常与截断抢救矩阵**：

| 场景 | 已有非空白正文（`prose.trim().length > 0`） | 0 字正文（仅 reasoning 或空串） |
| --- | --- | --- |
| **正常完结（含 `prefill` 续写成功）** | 落盘 `end: "end"`（若开局已 `over` 则 `"over"`），继续跑后置阶段 | 按 `emptyReplyError` 整轮报错，**不落盘**，退回输入 |
| **玩家在流式中点击 `Stop`** | 落盘已有正文，`end: "stopped"`，**所有待跑后置阶段直接标为 `"skipped"` 并立即结束整轮**（绝不背着玩家继续发请求） | 首字前 `Stop`：整轮撤回（`"withdrawn"`），**不落盘**，退回输入 |
| **首段或续写段触发 `content-filter`** | 抢救已有正文落盘，`end: "truncated"`，`stages.narrate = { status: "failed", error }`，后续 `check/polish` 自动跳过（不拿残稿做守卫重写或润色） | 整轮报错，**不落盘**，退回输入 |
| **`prefill` 第一段成功，第二段续写请求失败** | 抢救第一段完整正文落盘，`end: "truncated"`，`stages.narrate = { status: "failed", error }`（两段 `Call` 均归档至节点 Inspector），后续 `check/polish` 自动跳过 | （不成立：第一段非空才进 `prefill`） |

- **原子落盘分界（`Commit #0`）**：`narrate` 返回非空正文瞬间，根据当前 `Assembly` 与卡片规则调用 `planPostStages(assembly, node)` 计算本轮适用的后置阶段集合（如 `check`、`polish`、`record`），将它们在 `node.stages` 中初始化为 `{ status: "pending" }`（若玩家已点 `Stop` 则直接初始化为 `{ status: "skipped" }`），随即执行 **`TurnStore.commit(Log.add(log, node), preAndNarrateCalls)`** 并向流发出首个 `{ kind: "change" }`。

#### 4. 后置阶段描述符 `PostStageSpec`（正流程与单阶段重入 100% 复用）
```ts
export type StageRunMode = "initial" | "manual"

export interface PostStageContext {
  readonly assembly: Assembly
  readonly derived: Derived
  readonly log: () => Log.Log<Turn>
  readonly nodeId: NodeId
  readonly mode: StageRunMode
  /** 仅 initial turn 的 check 自动重写使用，用于监听流式重写期间的玩家截停 */
  readonly stopRewrite?: Effect.Effect<void>
}

export interface PostStageOutcome {
  readonly patch: Partial<Omit<Turn, "id" | "parent">>
  readonly record: StageRecord
  readonly reconcileDescendants?: boolean
  /** 如 record 结算后判定需新触发叶子节点 passage */
  readonly enqueuePassage?: boolean
}

export interface PostStageSpec<Work = unknown> {
  readonly id: PostStageId
  readonly prepare: (ctx: PostStageContext, param?: { product?: ProductId }) => Option.Option<Work>
  readonly execute: (work: Work, ctx: PostStageContext, emit: StageEmit) => Effect.Effect<PostStageOutcome, RecoverableStageError>
  readonly skipPatch?: (turn: Turn) => { patch: Partial<Omit<Turn, "id" | "parent">>; reconcileDescendants?: boolean }
}
```

五个后置阶段的具体行为契约：

1. **`check`（守卫与线索核验）**：
   - 适用条件：`guard.length > 0 || turn.opportunities.length > 0`（玩家 `stopped` 或 `truncated` 的残稿在初轮自动跳过）。
   - 审查文本：始终读取 `turn.rawProse ?? proseOf(turn.reply)`（即使在 `polish` 之后手动重跑 `check`，也严格审查润色前的叙述原稿，保持 `#63` 契约一致）。
   - **初轮（`mode === "initial"` 且非 `edit`）自动纠偏重写与已落盘节点的衔接**：
     - 若首轮 `check` 发现 `violated` 或漏掉 `brief.must`，触发至多 1 次 `narrate(correction)`；
     - 此时节点 `nodeId` 已在 `Commit #0` 落盘，服务端 `Draft` 投影携带 `{ node: nodeId, parent, input, text: "", prev: firstDraftText }`，客户端在时间线 `nodeId` 原位挂载 `<Draft>` 播放经典的旧稿化灰（`dust`）与流式重写；
     - **零丢字兜底**：若 `narrate(correction)` 报错、空回或在首字前被玩家 `Stop`，直接丢弃失败的重写草稿，**已落盘的初稿与首轮 `check` 裁决完好无损保留在 `nodeId` 上**；若重写流式中途被玩家 `Stop` 或截断，则以重写已吐出的非空正文 `Log.amend` 更新 `nodeId` 并停下整轮；若重写正常完结则 `Log.amend` 覆盖 `reply` 并跑二次 `check`（二次 `check` 即使报错也只记 `stages.check = failed`，绝不回滚重写正文）。
   - **手动重入（`mode === "manual"`，即 `runStage(node, "check")`）**：**仅重跑审查裁决**（更新 `fired` / `violated` 与 `stages.check`），**绝不自动重写正文**（改写正文归玩家显式发起的 `reword`）。若 `fired` 集合发生变化，触发 `reconcileDescendants` 刷新下游记忆计数。
2. **`polish`（禁词扫描与单句润色）**：
   - 扫描基准：`const baseText = turn.rawProse ?? proseOf(turn.reply)`，对当前生效 `layer().lexicon` 执行 `scan(baseText, lexicon)`。
   - 初轮若 `targets.length === 0`，不发请求且不在 `stages` 中占键；手动 `runStage(node, "polish")` 时若当前禁词表已无命中（例如用户在写作台删掉了误杀禁词后点重跑润色），若此前有 `rawProse` 则自动还原回 `rawProse` 并置 `stages.polish = { status: "committed" }`（0 次模型调用完成净稿恢复！）。
   - 有命中时调用模型执行 `splice`：若 `polished !== baseText`，写入 `reply`（替换首个 text part，保留 reasoning parts）并设 `rawProse: baseText`、`stages.polish = { status: "committed" }`；若失败则原稿纹丝不动，记 `stages.polish = { status: "failed", error }`。
   - `skipStage(node, "polish")`：若存在 `rawProse` 则将 `reply` 还原为 `rawProse`、清空 `rawProse`，设 `stages.polish = { status: "skipped" }`。
3. **`record`（世界事务与状态读数结算）**：
   - **彻底解除阻塞**：删除 [`session.ts:780-787`](../packages/runtime/src/session.ts#L780-L787) 与 `demand`（`1782-1783`）中对祖先 `pending / failed` 的 `Rejected` 拦截，删除客户端 [`composer.tsx:56`](../packages/client/src/composer.tsx#L56) 的 `blocked()` 禁用锁。任何节点的 `record` 失败后，玩家可无阻碍继续进行后续回合，也可随时回头对任意节点（含已 `committed`、已 `skipped`、或已有十几个子孙回合的历史节点）执行 `runStage(node, "record")`。
   - **幂等替换语义（修复现状追加 bug）**：成功提交时，以本次 `rec.changes`、`rec.answers` **整体替换**该节点原有的 `changes` 与 `answers`；对 `turn.products`，**仅保留 `role === "theater"` 的剧场产物键值，其余非剧场产物键值以本次 `rec.products` 整体替换**。
   - **终局与过场判定边界**：仅当该节点当前仍是叶子节点（`Log.below(log, nodeId) === 0`）时，根据新状态更新 `end: "over"`（或在重算后不再满足 `over` 时恢复为 `"end"`）并检查是否触发新建 `passage`（`enqueuePassage: true`）；若该节点下方已有玩家后续回合，则只更新本节点数据并通过 `reconcileDescendants` 刷新整棵后代子树投影，绝不在历史节点下突然分叉出过场节点。
4. **`theater`（自动小剧场与按需小剧场统一）**：
   - 初轮正流程与 `record` 并发执行（`concurrency: 4`）；补齐对 `NoModel` 与 `ConnectionError` 的捕获。若全部成功则记 `stages.theater = { status: "committed" }`；若部分或全部失败，已成功的剧场照常写入 `turn.products`，失败项记入 `stages.theater = { status: "failed", error, failedProducts }`。
   - 手动重入：`runStage(node, "theater", { product })` 指定 `product` 时即原 `demand`（按需生成/重生成单个剧场产物，无论开关 `on` 与否）；省略 `product` 时仅针对 `failedProducts`（或当前启用但尚未生成的自动剧场）精准补跑！
5. **`passage`（区间摘要与自动过场）**：
   - 同样解除对后续 `act` 的硬阻塞。
   - 初轮在 `record` 结算触发后自动衔接；若区间 `digest` 失败或过场 `narrate` 0 字失败，父节点记 `stages.passage = { status: "failed", error }`（不再污染 `record` 的错误字段）。一旦过场子节点本身完成 `Log.add` 落盘，父节点的 `stages.passage` 立即标为 `"committed"`，后续由过场子节点自身的 `stages` 独立接管。
   - 手动重入 `runStage(node, "passage")`：若尚无 `passage` 子节点则重新生成；若已有 `passage` 子节点但其中断则补齐收尾。

---

### 2.4 模块 4 · 阶段感知 `TurnCoordinator` 与统一 `stop()` 状态机（`packages/server/src/turn.ts`）

彻底删除 `session.ts` 内的 `attempts`、`afterScene`、`transitions` 三个全局 `Map` 以及 `cancelRecord`，由 [`packages/server/src/turn.ts`](../packages/server/src/turn.ts) 统一通过结构化句柄 `StageControl` 协调单故事在途运行：

```ts
// packages/runtime/src/pipeline/control.ts
export type InterruptReason = "stopped" | "skipped"

export interface StageControl {
  /** narrate 流式吐出首个正文字符时置真 */
  readonly markProseStarted: () => void
  /** Commit #0 (Log.add) 完成时登记已落盘节点 ID 并清空前置草稿 */
  readonly markNodeLanded: (nodeId: NodeId) => void
  /** 登记当前正在执行的阶段（及可选子 Fiber 中断器），供 stop() / skipStage 精准中断 */
  readonly enterStage: (phase: Phase | "passage", interruptStage: (reason: InterruptReason) => Effect.Effect<void>) => Effect.Effect<void>
  /** 是否已被玩家按下全局 Stop（一旦置位，管线不再拉起任何后续未跑阶段） */
  readonly isHalted: () => boolean
}
```

#### 全局统一的 `stop()` 决策表（零死角、点停即停）

```mermaid
stateDiagram-v2
  [*] --> PreProse: 启动 act / swipe / reword / greet
  PreProse --> Withdrawn: POST /stop (未落盘且未吐正文字符)
  Withdrawn --> [*]: Fiber.interrupt 整条流 · 零落盘 · 输入退回 Composer

  PreProse --> StreamingNarrate: 收到首个 text-delta
  StreamingNarrate --> LandedStopped: POST /stop (截停流式正文)
  LandedStopped --> [*]: 立即 Log.add(end="stopped", 后续阶段全标 skipped) · 整轮结束

  StreamingNarrate --> PostStages: narrate 完成 → Commit #0 (Log.add 落盘!)
  PostStages --> PostStages: check / check-rewrite / polish / record / theater / passage
  PostStages --> HaltedInPost: POST /stop (中断当前活跃阶段子 Fiber)
  HaltedInPost --> [*]: 当前阶段标 skipped + 归档已取消 Call · 剩余未跑阶段标 skipped · 已有正文与成果完好保留
```

| 玩家点击 `Stop` 时的在途位置 | `stop()` 返回值 | 服务端行为与落盘结果 | 客户端表现 |
| --- | --- | --- | --- |
| **`lookup` / `decide` / `direct` / `narrate` 首字前** | `"withdrawn"` | 直接 `Fiber.interrupt` 整条管线；无节点写入 | 撤下 `<Draft>`，原输入词与挂载词条完整退回输入框 |
| **`narrate` 已吐出正文字符（尚未 `Log.add`）** | `"halted"` | 置 `halted = true` 并中断 `narrate` 流；已有半截正文立即 `Log.add(end: "stopped")`，**本轮所有适用后置阶段直接写入 `status: "skipped"`，立即结束流（不再跑 `record`/`theater`）** | `<Draft>` 原地落定为带 `stopped` 标记的正式轮次，立即可打字下一轮 |
| **已落盘节点的任意后置阶段（`check` / `check-rewrite` / `polish` / `record` / `theater` / `passage`）或手动 `runStage` 期间** | `"halted"` | 置 `halted = true` 并中断当前活跃阶段子 `Fiber`（外层收尾器不中断）；当前阶段原子落盘为 `status: "skipped"`（若是重入已 `committed` 阶段则保留原已提交数据不变），**未跑的后续阶段全部标 `skipped` 并立即结束流** | 停止按钮在**所有阶段全程可用**（移除 `composer.tsx` 的 `!settling` 限制），点击后立即停下，正文毫发无损 |
| **故事在途运行某阶段时，收到针对该运行中阶段的 `skipStage`** | （SSE `change`） | 若仍有后续阶段需跑（如在 `check` 时只点跳过 `check`），仅以 `"skipped"` 中断当前阶段子 `Fiber`，管线平滑流向下一阶段（`polish` / `record`）！ | 精细单阶段跳过与全局 `Stop` 语义完美区分且共用同一套子 `Fiber` 中断机制 |

---

### 2.5 Wire / API / Client / CLI 契约收敛（`api.ts`、`projection.ts`、`client/`、`cli/`）

#### 1. 动作 Schema 统一（[`packages/runtime/src/session.ts`](../packages/runtime/src/session.ts) / `action.ts`）
裁撤专用的 `retryRecord`、`skipRecord` 与独立的 `demand`，收敛为正交的树动作 + 阶段动作：

```ts
export const StageAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("runStage"),
    node: NodeId,
    stage: PostStageId, // "check" | "polish" | "record" | "theater" | "passage"
    product: Schema.optionalKey(ProductId), // 仅 stage === "theater" 时可选指定单个剧场产物（原 demand）
  }),
  Schema.Struct({
    kind: Schema.Literal("skipStage"),
    node: NodeId,
    stage: PostStageId,
  }),
])
```
- **校验门禁**：若 `stage !== "theater"` 却传了 `product`，直接拒绝返回 400 `InvalidRequest`；若 `stage === "theater"` 且指定了未知或非 `theater` 角色的 `product`，返回 `Rejected`。

#### 2. `TimelineNode`、`Draft` 与 `TavernApi` 投影更新（[`projection.ts`](../packages/runtime/src/projection.ts)、[`api.ts`](../packages/runtime/src/api.ts)）
- **`TimelineNode`**：
  - 删除被混用的 `settlementStatus` 与 `settlementError`；
  - 新增 `stages?: StageMap` 与 `canUnpolish?: boolean`（即 `Boolean(n.turn.rawProse)`，无需把整段 `rawProse` 冗余塞进每条时间线节点载荷，详情或对照需要时再按需读取 `TurnDetail.rawProse`）；
  - `end` 类型同步更新为 `TurnEnd`（`"end" | "over" | "stopped" | "truncated"`）。
- **`Draft`（支持已落盘节点的原地 `check` 自动重写动画）**：
  - `Draft` 新增可选字段 `node?: NodeId`；
  - 当 `Draft.node === undefined`（初轮 `Log.add` 前）：客户端如现状将 `<Draft>` 渲染在时间线末尾；
  - 当 `Draft.node !== undefined`（`Commit #0` 落盘后 `check` 触发唯一一次自动纠偏重写）：客户端在时间线渲染 `node.id === draft.node` 的槽位以 `<Draft>` 原位替代 `<Section>`，既保留旧稿化灰（`dust`）过渡，又在多标签页 `GET /nodes` + `GET /turn`（`attach`）重连时严格保证**绝不出现重复节点**。
- **`timelineKey` 减法摘要复核**：`Turn` 自身的 `stages` 与 `rawProse` 属于节点数据而非 `CardView` 装配输入，[`assembly.ts`](../packages/runtime/src/assembly.ts) 的减法 `timelineKey` 无需变动即可天然兼容。

#### 3. 客户端与 CLI 交互演进（保持克制、自解释的界面美学）
遵循 `AGENTS.md` 前端克制原则（不堆砌说教提示框与卡片边框）：
1. **彻底解锁输入框（[`composer.tsx`](../packages/client/src/composer.tsx)）**：
   - 删除 `blocked()` 对 `pending / failed` 的输入框锁死；
   - 删除 `stoppable` 对 `!settling(phase())` 的屏蔽——**只要 `busy()` 为真，Composer 右侧始终是可点击的 `Stop` 按钮**。
2. **统一阶段状态条与按需操作入口（[`readings.tsx`](../packages/client/src/readings.tsx) / `prose.tsx` / `inspector.tsx`）**：
   - 将原专职 `record` 的 `<Settlement>` 组件泛化为紧凑、数据驱动的阶段异常/运行胶囊（读取 `node.stages`）：
     - 正在运行中的后置阶段（`status === "pending" && busy()`）：安静显示当前阶段进度与「跳过此步」（`skipStage`）；
     - 存在 `status === "failed"` 的后置阶段（`check` / `polish` / `record` / `theater` / `passage`）：在同一行轻量展示失败阶段名、简明原因及对应的「重试」（`runStage`）与「跳过」（`skipStage`，已跳过后自动收起不留视觉噪音）；
     - 前置阶段降级（`lookup` / `decide` / `direct` 为 `failed`）：不在阅读流正文下弹打断式警告框，而是在该轮次底栏的记录/详情胶囊与 Inspector 链路中以克制的警示色点出，供关心的玩家点开查看 `fault` 或点 `swipe` 重抽；
     - 在节点操作菜单 / 记录面板中支持对已完成节点按需触发「重新润色 / 还原原稿」与「重新结算状态（`record`）」。
3. **断线重连对账（[`client/src/turn.ts`](../packages/client/src/turn.ts)）**：
   - `answered(a, was)` 中删除 `demand / retryRecord / skipRecord` 特判，统一收敛为比较目标节点的阶段状态或产物快照变化。
4. **CLI 与终端日志词表（[`server/src/logbook/words.ts`](../packages/server/src/logbook/words.ts)、`cli/`）**：
   - 更新中英双语动作名（`runStage` / `skipStage` 带目标阶段名，如 `重试 · 结算` / `Retry · record`），如黄金测试 `lifecycle.golden.txt` 涉及则同步刷新。

---

## 三、全链路时序对照：生产典型故障场景演进

```mermaid
sequenceDiagram
  autonumber
  participant P as 玩家 (Client)
  participant C as TurnCoordinator
  participant R as Pipeline / StageRunner
  participant DB as SQLite (TurnStore)

  P->>C: POST / { kind: "act", input }
  C->>R: 启动回合 Scope
  R->>R: lookup (成功) → decide (成功) → direct (503 超时 → 显式降级 {must:[], may:open})
  R->>P: stage: narrate + 流式 delta...
  Note over R,DB: 正文流式完成！立即跨过物理防丢字分界线
  R->>DB: Commit #0: batch(INSERT node[stages.direct=failed, check/polish/record=pending] + INSERT calls)
  R->>P: event: change (Node N 已安全落盘展示!)

  R->>R: PostStage: check (通过)
  R->>DB: Commit #1: batch(UPDATE node[check=committed] + INSERT check call)
  R->>P: event: change

  R->>R: PostStage: polish (润色模型触发严苛风控拒绝!)
  Note over R,DB: 捕获 ModelError，正文毫发无损！
  R->>DB: Commit #2: batch(UPDATE node[polish=failed] + INSERT failed polish call)
  R->>P: event: change (Node N 保留完整未润色正文 + polish 失败可重试胶囊)

  R->>R: PostStage: record 慢速等待中...
  P->>C: 玩家不愿干等，点击 Stop (POST /stop)
  C->>R: 中断活跃 record 子 Fiber (halted = true)
  R->>DB: Commit #3: batch(UPDATE node[record=skipped] + INSERT cancelled record call)
  R->>P: event: change + event: end (整轮干净收束，玩家立刻可发下一轮；事后换好模型可随时点 runStage 重跑 polish / record)
```

---

## 四、建议的分阶段实施路径（PR Slicing，供后续排期参考）

为控制单次变更爆炸半径并保持每步主干全绿，后续实施可切为 2～3 个递进切片（也可视团队评审意见合并前两步）：

1. **Slice 1 · Schema `v18`、原子 `TurnStore` 与运行时声明式管线核心（`packages/runtime` + `packages/server` 存储/协调层）**：
   - 落地 `stage-state.ts`、`Turn` 新 Schema（`stages` + `rawProse` + `TurnEnd`）、SQLite `v17 → v18` 单步迁移、`TurnStore`（节点 + `calls` 单批落盘，`Logbook` 剥离写库）；
   - 拆出 `runtime/src/pipeline/` 子模块，实现前置降级、`narrate` 即刻落盘及截断抢救、后置 `PostStageSpec`、`reconcileSubtree` 下游失效重算、`StageAction`（`runStage / skipStage`）以及 `TurnCoordinator` 全阶段 `stop()`。
2. **Slice 2 · 客户端与 CLI 适配（`packages/client` + `packages/server/src/cli*`）**：
   - 解锁 `Composer` 输入框与全阶段 `Stop` 按钮；适配 `Draft.node` 原位重写化灰动画；将 `<Settlement>` 升级为通用阶段状态与重试/跳过交互；接入 `rawProse` 还原/重润与历史节点重算 `record` 入口。

---

## 五、测试与机器可检验收契约（Interface-Level Verification）

遵循 `#292`/`#296` 规范，全部在模块接缝上使用确定性 `Deferred` 闸门（严禁 `setTimeout`）与 `@effect/vitest`（`it.effect` / `it.prop`）建立验收测试：

1. **防丢字与非阻塞降级完备性（`packages/runtime/test/pipeline.test.ts`）**：
   - **属性测试（`it.prop`）**：对含全阶段配置的卡片（`lookup + decide + direct + narrate + check + polish + record + theater + passage`），随机注入任意子集阶段的 `ModelError` / `NoModel` / `ConnectionError`（唯独保证 `narrate` 首段吐出非空文本），断言：**100% 组合下节点均成功落盘且 `prose(turn)` 非空保留**，所有失败阶段在 `turn.stages` 中精确标为 `"failed"`，且失败阶段与成功阶段的 `Call` 事件无一遗漏。
   - **`narrate` 边界矩阵单测**：覆盖 0 字报错不落盘、`> 0` 字 `content-filter` 落盘为 `end: "truncated"`、`prefill` 第二段报错保留第一段为 `end: "truncated"`、`check` 自动重写报错/首字前点停完整保留初稿。
2. **全阶段 `stop()` 与单写者取消矩阵（`packages/server/test/stop-matrix.test.ts`）**：
   - 使用 `Deferred` 分别将回合精确挂起在 `lookup`、`decide`、`direct`、`narrate`（首字前 / 首字后）、`check`（初审 / 自动重写首字前 / 自动重写流式中 / 二审）、`polish`、`record`、`theater`、`passage` 共 **13 个挂起点**，逐一触发 `POST /stop`：
     - 断言前 4 个首字前挂起点一律返回 `"withdrawn"`、零落盘；
     - 断言后 9 个挂起点一律立即返回 `"halted"`、流在毫秒级收束（零死等超时）、已有正文完整落盘、当前与后续未跑阶段全部标为 `"skipped"` 且**绝不再发出任何后续模型请求**。
3. **单阶段重入、幂等润色与历史子树重算（`packages/runtime/test/reentry.test.ts`）**：
   - 在 5 轮长链故事的第 2 轮（已 `committed` 或 `failed`）执行 `runStage(2, "record")` 修改世界实体与字段，断言第 2 轮 `changes` 为替换而非累加、第 3～5 轮状态重算生效且 `change.invalidated` 精确包含 `[3, 4, 5]`，且不在第 2 轮下误生 `passage`；
   - 对已 `committed` 的第 2 轮再次 `runStage(2, "record")` 并注入 500 错误，断言原已提交的 `changes` 与下游状态**零损毁保留**；
   - 对同一节点连续执行 `polish → runStage("polish")（换禁词表）→ skipStage("polish") → runStage("polish")`，断言每次均基于原稿扫描、还原后与 `narrate` 初稿逐字相等。
4. **SQLite `v18` 迁移与 `/__db` 同步桥接预算（`packages/server/test/data.test.ts`、`packages/app/test/page.test.ts`）**：
   - 构造含 `v17` 全部 `settlementStatus / passageStatus / end:"cap"` 组合的数据库打开升级至 `v18`，断言 JSON 旧键彻底清零、`stages` 精确映射、Inspector 历史 `call` 记录跨 `Log.amend` 级联零丢失；
   - 在 `packages/app/test/page.test.ts` 中断言单次落盘与单阶段重入无嵌套事务报错且满足同步桥接次数上限。
5. **前端响应式与 UI 诊断（`packages/client` `vp run verify:ui`）**：
   - 验证 `record` 或 `polish` 失败时输入框保持可输入并可正常发送下一轮；
   - 验证 `check` 阶段与 `polish` 阶段 Composer 停止按钮全程可点；
   - 验证 `Draft.node` 原位自动重写期间 `attach` 重连不产生双份节点，且 `@solidjs/diagnostics` 零告警。
