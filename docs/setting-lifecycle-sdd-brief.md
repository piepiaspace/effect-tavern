# 设置变更生命周期、资产值化装配与投影隔离 · SDD 与深模块设计契约

2026-12-02，基于主干 `d13024f7`（已合入 `#292` Effect/`tsgo`/Oxlint 门禁、`#293` 预期错误类型化与 `diagnose`、`#294` 全链路品牌化 ID、`#295` `TavernApi` 声明式 HTTP 契约与 `Scope`/`Clock` 生命周期、`#296`/`#302` 全仓 Vitest 与 `@effect/vitest` 属性测试）。承接 [#282 单局写作包与资产直存](pack-assembly-sdd-brief.md)、[#273 写作台](writing-stand-sdd-brief.md) 与 [#275 人设](persona-sdd-brief.md)，作为统一治理设置交互闪烁、在途回合并发撕裂、长对话卡顿与跨端桥接放大问题的直接实施与验收契约。

**核心定论：坚守 #282「条目开关直接存在资产本身、绝不叠覆盖层」、「入架卡片一律过完整创作门禁（`validateCard`）」与「客户端零合并（A client merges nothing）」三大不变量，零 SQLite 表结构迁移（`user_version` 保持 `v17`）；通过把五个泄漏内部细节的浅层接缝改造为深模块，将一次设置开关的端到端代价从「全页锁屏 4 次重绘 + 销毁 Session 重读全量历史节点 + 10～24 次同步 SQL + $O(N)$ 轮阅读器重算」收敛为「第 0 帧局部乐观响应 + 纯值回合隔离与有界常驻 Session + 1～3 次合并桥接调用 + $O(0)$ 无关历史轮次重算」。**

---

## 0. 根因诊断：五个浅模块与泄漏接缝（Shallow Modules & Leaky Seams）

在 `#282` 将开关收归 `Pack` 与 `Card` 资产直存后，前端一个轻量开关背后是真实的提示词重装配乃至书架卡原稿（`Card`）修改。当前性能劣化与并发隐患并非源于「资产直存」本身，而是源于以下五个**接口过浅、内部职责外泄或共享可变闭包**的模块边界：

| 浅层接缝 | 现状病灶（Information Leakage & Mutable State） | 放大效应（长历史 / 在途回合 / `packages/app`） |
| --- | --- | --- |
| **1. `Session` 装配与 `Shelf` 缓存接缝**<br/>（`session.ts`、`derived.ts`、`shelf.ts`、`library.ts`） | ① `Session` 用单个可变闭包变量 `let now` 缓存当次解析结果，任何并发读请求（`GET /nodes`、`GET /context`）调 `fresh()` 都会在流式回合的 `await` 间隙篡改 `layer()` 与 `products()`，导致 `narrate` 与 `record` 前后撕裂；② `makeSession` 将 `card` 与 `makeDerived`（按值捕获 `lore / heading / catalogs`）冻死在构造期，迫使 `changed(card)` 直接 `sessions.delete(storyId)`；③ `Shelf` 无内存预编译缓存，`PUT /cards/<id>/toggle` 不返回 `CardRow` 迫使前端尾随重拉 `GET /cards`。 | 销毁 `Session` 连带丢弃内存 `held.log`（`Log<Turn>`）与 `Derived` 结算缓存；下次请求必须执行 `SELECT json FROM node` 全量重读几百轮历史，且包修改会撕裂在途流式回合。 |
| **2. `Library.view` ↔ `Data` 过桥接缝**<br/>（`serve.ts`、`library.ts`、`sqlite.ts`） | 单次 `GET /card` 碎裂为 **9～10 次独立 SQL 查询**（路由前置 `requireStory` 调 `exists` + `cardOf` 查 `story` 2 次，`lib.view` 再查 `story` 1 次、`local` 2 次、`card` 2 次、`pack` 1 次、`persona` 全表扫 1 次），且每次重跑 `facets(card)` 全卡分词与 `compileCardViews`（HTML + `css-tree` 解析）；`PUT /stories/:id` 把会话切换与单行元数据修改混在 `.handleRaw` 中，改单行标题/星标/包/人设却对全库所有故事跑递归 CTE `WITH RECURSIVE line`。 | `packages/app` 的 `web/sqlite.ts` 在 UI 主线程通过同步 `XHR POST /__db` 逐条过桥，10 次同步往返直接卡死 CSS 过渡与 `press.ts` 弹簧物理循环。 |
| **3. `Timeline` 投影判定接缝**<br/>（`session.ts` ↔ `client/src/wire.ts`） | 服务端 `toTimeline()` 决定历史节点投影，客户端 `wire.ts` 却手写 `timelineProjectionKey(CardView)` 反向猜测服务端输入：既把整组 `layer.products`（含 `on / text / label`）塞进哈希导致有 `views` 的卡拨一下 `事件摘要` 就拉 `GET /nodes`，又漏掉了折叠规则输入（`actions / readouts / world.initial / lore`）以及无 `views` 卡上的 `media / heading / invocations`。 | 误触发 `GET /nodes` 时，服务端遍历整棵故事树重投影并下发全部历史正文；漏触发时工坊改了动作或读数规则却不刷新节点状态。 |
| **4. 舞台同步接缝**<br/>（`wire.ts` ↔ 各设置/工坊组件） | 缺少统一的舞台可见性同步模块：8 个 UI 文件各自手写 `.then(refreshActiveCard)`。用户在 `Settings` 或 `Manuscript`（每 400ms 自动保存 `PUT /cards/<id>/whole`）操作时，后台持续拉取 `GET /card` + `GET /nodes` 冲刷被完全遮盖的 `<Reader covered>`。 | 工坊打字或设置页连点开关时，主线程在用户看不见的后台反复执行全卡解码、节点重读与整树 DOM 协调。 |
| **5. 控件乐观态与阅读器订阅接缝**<br/>（`writing.tsx`、`store.ts`、`readings.tsx`、`prose.tsx`） | ① `WritingPage` 右栏 `OutputsSection` 无乐观状态且共用全页 `busy()` 锁，一次点击拆成「全页置灰 → `packs` 重排调色盘 DOM → `card` 半透明翻转 → 撤除置灰」**4 次串行重绘**；② `Theater / Demand / RecordBody` 直读根 `card` atom（浏览其他卡面时甚至跨卡误读他卡数据），`prose.tsx` 用无条件急切 `createMemo` 遍历全部产物的 `p.on`，拨动 `chronicle` 开关也击穿全历史轮次。 | 哪怕只有 0～1 个节点，写作台整页也会肉眼可见地闪烁重绘；到 100～200 轮对话时，单次开关触发数百个无关响应式作用域空跑。 |

```mermaid
flowchart LR
  subgraph Before["现状：共享可变闭包、浅层透传与级联失效"]
    C0["点击开关"] --> B1["setBusy(true) 全页置灰"]
    B1 --> W1["PUT /toggle (删 Session 或撕裂在途回合)"]
    W1 --> R1["GET /cards (重拉整架)"]
    R1 --> R2["GET /card (9~10 次同步 SQL + 重算 token/CSS)"]
    R1 -.-> R3["GET /nodes (客户端误判签名 → 重读全量 node 表)"]
    R2 --> R3
    R3 --> F1["card atom 扇出唤醒 N 轮隐藏 Reader + setBusy(false)"]
  end
```

---

## 一、总体深模块架构与接缝划分（Deep Modules & Seams）

按 `codebase-design` 原则，我们将散落在十几个调用点的胶水逻辑与隐式可变状态收拢为 **五个边界锐利的深模块**：

```mermaid
flowchart TB
  UI["交互控件层 (WritingPage / Packs / Workshop / StoryDialogs)<br/>局部乐观状态 · 零全页 busy 锁 · 零手写 refreshActiveCard"]
  Sync["模块 4 · StageSync (client/src/stage-sync.ts)<br/>穷举 Record<PageKind, Tier> · 后台标脏 · 在途合并 · 显露对齐"]
  Key["模块 3 · Subtractive timelineKey (runtime/src/session.ts)<br/>减法摘要（仅剔除经证明无关字段） · 客户端仅做 === 比较"]
  Proj["模块 5 · storyCard Projection (client/src/store.ts)<br/>挂于 atom.ts 根下 · 基于 storyView · 单一 key 函数递归对账"]
  Asm["模块 1 · Bounded Session & Immutable Assembly (runtime + shelf.ts)<br/>空闲 Session LRU · PreparedCard 跟随存活局 · 纯值 Assembly + TurnMemoCore"]
  Batch["模块 2 · Batched ViewQuery & TavernApi (api.ts + sqlite.ts + library.ts + serve.ts)<br/>收拢路由前置双查 · 1 次 batch() 拉候选行 + TS 裁决 · PATCH /stories/:id 单行 StoryRow"]

  UI -->|"串行写资产 (writes.*)"| Sync
  Sync -->|"仅在 Tier 1/2 显露时拉取"| Batch
  Asm -->|"喂给 Session 与 cardView"| Batch
  Key -.->|"嵌入 CardView.timelineKey"| Sync
  Batch -->|"更新 card atom"| Proj
  Proj -->|"O(0) 无关轮次唤醒"| Reader["常驻 <Reader covered>"]
```

---

## 二、Schema 与各深模块接口契约

### 2.1 模块 1 · 有界 `Session` / `PreparedCard`、纯值 `Assembly` 与二分 `Derived`（`runtime/src/session.ts`、`derived.ts`、`server/src/shelf.ts`、`library.ts`）

#### 1. `PreparedCard` 与「`Session` 先定界、`PreparedCard` 跟随」的双层有界缓存
在 [`packages/runtime/src/session.ts`](../packages/runtime/src/session.ts) 定义不可变单卡预编译制品 `PreparedCard`，收口所有**仅依赖 `Card` 本身、与玩家层 `Rows` 无关**的重计算：

```ts
// packages/runtime/src/session.ts
export interface PreparedCard {
  readonly card: Card
  readonly bytes: number                     // 直接取入库/读库 JSON 字符串长度（零额外序列化）
  readonly meta: CardMeta                    // 含 facets(card) 与 tokens.head，每版仅算一次
  readonly greetings: readonly ShownGreeting[]
  readonly fiction: readonly ShownFiction[]
  readonly views: readonly CompiledView[]    // compileCardViews(card.views)，HTML/CSS AST 每版仅编译一次
  readonly rpg: Rpg                          // makeCard(card.rules)，每版仅编译一次
  readonly activeLore: readonly LoreEntry[]  // activeLore(card)，每版仅提取一次
  readonly cardMechanicsKey: string          // canonical({ rules, worldProducts, cardCatalogs })
}

export const prepareCard = (card: Card, bytes: number, previous?: PreparedCard): PreparedCard
```

- **坚守完整门禁不变量与写路径零双算**：[`shelf.ts`](../packages/server/src/shelf.ts) 的所有写入口（含 `edit` / `toggle` / `save` / `install` / `restore`）**一律经过 `checkedCard`（`validateCard`）**——因为门禁规则（如 [`lint.ts`](../packages/runtime/src/lint.ts) 对 `enabled !== false` 词条的 `inline-product` 扫描）依赖开关状态，绝不开免校验后门，确保架上任意卡片始终满足 `install(text(id))` 往返等价。同时 `shelf.put` 与 `shelf.edit` 在通过 `checkedCard` 后直接调用 `prepareCard(checked, json.length, prevPrepared)` 热更新缓存，并直接复用 `prepared.meta.facets` 入库，消除写卡路径上的重复分词。
- **双层有界 LRU（防止取消改卡驱逐后内存单调增长）**：
  1. **空闲 `Session` 数量 LRU**：去掉改卡删 `Session` 后，为避免长期运行的进程内 `sessions` 只增不减，[`library.ts`](../packages/server/src/library.ts) 对**空闲态 `Session`**（`turn.busy === null && !turn.pendingFailure`）按最近访问维护固定容量上限（如 12 个故事，利用纯 `Map` 插入序原地更新；在途生成或带 `pendingFailure` 的故事钉住绝不淘汰）。被淘汰冷故事下次打开时按现状冷启动重读节点。
  2. **`PreparedCard` 跟随存活 `Session` + 有界最近浏览缓存**：`Shelf` 常驻保留当前存活 `Session` 所属卡片的 `PreparedCard`，并对无存活 `Session` 的最近浏览卡片维护有界字节上限（`bytes` 直接取 SQLite 读出的 `saved.json.length`，鉴于单卡上限 `CARD_BYTES = 32 MB`，非活跃浏览池上限设为 `64 MB`）。
  3. **为何保持同步 `Map` LRU 而非 `Effect.Cache` / `RcMap`**：`session(id)` 与 `shelf.get(id)` 处在同步存储边界（适配 `bun:sqlite` 与 WebView 同步 `/__db`），且 `Effect.Cache` 为异步查找、不支持「`busy || pendingFailure` 条件钉住」与「按字节权重淘汰」；30 行纯 `Map` 深模块无异步传染且可直接做同步属性测试。
- **`TavernApi` 对称返回 `CardRow`**：在 [`packages/runtime/src/api.ts`](../packages/runtime/src/api.ts) 中将 `CardsGroup.toggle`（`PUT /cards/:id/toggle`）的成功契约从 `unknown` 收紧为 `{ ok: true; card: CardRow }`（同步将 `PacksGroup.toggle` 契约对齐为实际返回的 `{ ok: true; pack: Layer }`），`cards.edit` 直接返回最新 `CardRow`，客户端通过 `ApiSuccess<"cards", "toggle">` 原地替换 `cards` 对应行，**彻底废除尾随的 `GET /cards` 全架重拉**。

#### 2. 核心基石：`Assembly` 显式不可变值与 `Derived`「缓存核 / 装配视图」二分
彻底删除 [`session.ts`](../packages/runtime/src/session.ts) 中的可变闭包 `let now` 与 `fresh()`，用**纯值传参**根治并发读写对在途流式回合的撕裂：

```ts
// packages/runtime/src/session.ts
export interface Assembly {
  readonly prepared: PreparedCard
  readonly rows: Rows
  readonly trace: ResolvedTrace
  readonly resolved: Resolved
  readonly lore: Lore<Paths, readonly string[]>
  readonly packNames: Readonly<Record<string, string>>
  readonly catalogs: readonly Catalog[]
  readonly mechanicsKey: string   // combine(prepared.cardMechanicsKey, packCatalogs)
  readonly timelineKey: string    // 见 §2.3：减法投影摘要
}

export const assemble = (prepared: PreparedCard, rows: Rows): Assembly
```

同时将 [`packages/runtime/src/derived.ts`](../packages/runtime/src/derived.ts) 的 `makeDerived` 拆分为**跨装配复用的缓存核**与**绑定单次 `Assembly` 的轻量视图**：

```ts
// packages/runtime/src/derived.ts
/** 故事生命周期常驻：仅持有与单次提示词文案无关的纯计算缓存 */
export interface TurnMemoCore {
  readonly costs: WeakMap<Turn, number>
  readonly summaries: ReturnType<typeof makeSummaries<Beat>>
  settledFor(mechanicsKey: string, rpg: Rpg, worldProducts: readonly Product[], catalogs: readonly Catalog[]): MechanicsCache
}

export const makeTurnMemoCore = (): TurnMemoCore
export const derivedFor = (core: TurnMemoCore, assembly: Assembly, policy: () => Policy): Derived
```

**核心不变量与 Effect 工程纪律**：
1. **流式回合结构性隔离（纯值传参，不塞入 Effect `R` 通道 / `Reference`）**：`turn()` / `sibling()` / `begin()` / `demand()` 在启动流之前**同步调用一次** `assemble(getCard(), getRows())` 得到不可变 `Assembly`，并将其作为显式纯值参数贯穿 `lookup → decide → direct → narrate → check → polish → record` 全阶段。之所以用显式纯值而非 `ServiceMap.Reference`，是因为 `session.ts` 半数入口为同步投影（`timeline / activeContext / detail / setField`），且在流外完成同步装配天然满足 `effecttsgo/leaking-requirements` 与 `effecttsgo/schema-sync-in-effect`。回合流式等待期间，任何并发的 `GET /nodes`、`PUT /packs/:id/toggle` 或工坊 `PUT /cards/:id/whole` 只会构造新的 `Assembly` 实例，**结构上保证零并发撕裂**。
2. **`Session` 瘦身为纯粹的故事状态容器（全链路清除 `cached.stale`）**：`Session` 仅保留故事生命周期状态——`held`（`Log<Turn>`）、`seeds`、`TurnMemoCore` 以及在途结算协调表（`afterScene / transitions / attempts`）。[`library.ts`](../packages/server/src/library.ts) 彻底删除 `changed(card)`、`open()`、`attach()` **以及 `preview()` 的 `atStory` 分支**中的 `sessions.delete(id)` 与 `cached.stale` 判断（仅保留 `removing(card)` 删卡时中断并清理），使工坊改卡后的 `POST /preview` 故事预览同样零 SQL 复用内存 `session.log`。
3. **跨改卡与 `preview.ts` 100% 命中结算缓存且零陈旧闭包**：`derivedFor(core, assembly, policy)` 每次从当次 `assembly` 读取最新的 `activeLore`、`heading`、`products`、`entries` 与 `L`（无任何陈旧值捕获），而底层的 `settledFrom`（`WeakMap<Turn, ...>`）与 `aggregatesByWorld` 通过 `core.settledFor(assembly.mechanicsKey, ...)` 共享。保留 `makeDerived` 作为 `makeTurnMemoCore() + derivedFor(...)` 的薄包装供独立单测使用，同时让 [`preview.ts`](../packages/runtime/src/preview.ts) `previewNarrate` 直接复用 `assemble`（顺手修正 `preview.ts` 此前仅读 `card.catalogs` 而漏掉 `catalogsOf(card, rows)` 的偏差）与可选传入的 `PreparedCard` / `TurnMemoCore`。只要未改 `rules / world / catalogs`，改设定、改标题、开关词条、衍生产物或打开故事 Prompt Tree 预览均 **100% 复用历史结算结果且零 SQL 读 `node` 表**。
4. **遵守 `#292`–`#294` 静态门禁**：新增与重构接口全量使用品牌化 ID（`CardId / StoryId / NodeId / PackId / PersonaId / ProductId`，严禁 `as CardId` 触发 `tavern/no-id-assertion`）；`Effect.gen` 内严禁 `throw` 或循环内 `yield*`（使用 `Effect.fail(new Rejected(...))` 与 `Effect.forEach / whileLoop`）。

---

### 2.2 模块 2 · `TavernApi` 契约收敛、单次 `batch()` 候选读取与 `PATCH /stories/:id` 单行写响应（`runtime/src/api.ts`、`server/src/sqlite.ts`、`library.ts`、`serve.ts`、`cli-host.ts`）

不在 SQL 中复制第三套 `packFor / personaFor` 优先级分支逻辑（避免与 `library.ts` 及 `sqlite-pack-edits.ts` 漂移），而是利用 [`sqlite-batch.ts`](../packages/server/src/sqlite-batch.ts) 在**单次 `/__db` 过桥**内用外键子查询捞取候选行，交由 TypeScript 统一裁决：

1. **收拢路由前置双查 + 单次 `batch()` 读取视图上下文**：
   - 在 [`serve.ts`](../packages/server/src/serve.ts) 的 `StoryLive.card` 中直接用 `storyFromHeader` 解析品牌化 `StoryId` 并调用 `lib.storyView(story)`（内部无故事直接抛带 404 状态码的类型化错误，经 `#293` `diagnose` 统一转响应），消除路由层预先执行的 `requireStory`（`lib.exists`）+ `lib.cardOf(story)` 两次额外 SQL。
   - 在 `data.viewRows({ cardId?, storyId?, includeCardJson: boolean })` 中通过单次 `batch(db, steps)` 一次性取回：
     - `story` 行（若传了 `storyId`）及对应 `local` 行、`card.origin`（仅当 `Shelf` 未命中 `PreparedCard` 时同批读取 `card.json`，避免热路径搬运数 MB JSON）；
     - 两个全局默认指针（`pack_default`、`persona_default`）；
     - 外键子查询捞出的候选 `pack` 行（`WHERE id IN (story.pack, local.$.pack, default_pack)`，至多 2～3 行）与候选 `persona` 行（`WHERE id IN (story.persona, local.$.persona, default_persona)`，至多 2～3 行）。
   - **遵守 `packages/app` 无嵌套事务红线**（[`docs/standards/app.md`](standards/app.md)）：Go 端 `dbBatch` 拒绝外层事务内嵌套 `batch`（`cannot start a transaction within a transaction`），`data.viewRows` 仅在顶层读边界调用，绝不嵌在 `db.transaction` 内部。
   - 随后在 `library.ts` 中完全复用现有的 TypeScript `personaFor`、`storyPersona` 与 `rowsOf` 规则组装 `CardView`。**热态 `GET /card` 与 `GET /cards/:id` 严格只发生 1 次 `/__db` 桥接往返**（相比现状 9～10 次下降约 90%）。
2. **`PATCH /stories/:id` 单行精准响应（保持 `TavernApi` 端点单态强类型）**：
   - 不在同一个 `PUT /stories/:id` 上按请求体字段返回 `Listing | { story: StoryRow }` 异构联合类型，而是在 [`packages/runtime/src/api.ts`](../packages/runtime/src/api.ts) 的 `StoriesGroup` 中拆分为两个语义清晰的强类型端点（同时消除 `serve.ts` 中 `StoriesLive.update` 的 `.handleRaw` 手写解析）：
     - `PUT /stories/:id`（`StoriesGroup.update`）：专职会话动作（`{ open: true }` 或 `{ useCardPack: true }`），返回完整 `Listing`；
     - `PATCH /stories/:id`（`StoriesGroup.patch`）：专职单局元数据修改（`title / starred / persona / pack / follow`），仅更新目标行并调用 `data.stories.list(undefined, id)` 读取该单局 `StoryRow`（仅走该局一条 `head` 链，不扫其他故事），返回 `{ story: StoryRow }`。
   - 同步更新 [`cli-host.ts`](../packages/server/src/cli-host.ts)（`wearName` 改调 `api.stories.patch`）与 [`client/src/wire.ts`](../packages/client/src/wire.ts)（`nameStory / starStory / followStoryPersona / pickStoryPersona / pickStoryPack` 改发 `PATCH` 并在 `stories` atom 中按 `id` 原地替换该单行）。

---

### 2.3 模块 3 · 服务端减法签发不透明 `timelineKey`（`packages/runtime/src/session.ts`、`library.ts`）

彻底移除客户端 [`wire.ts`](../packages/client/src/wire.ts) 的 `timelineProjectionKey` 猜测逻辑，在紧邻 `toTimeline()` 处由服务端基于**减法原则**（Subtractive Hashing）生成不透明字符串 `timelineKey` 并随 `CardView` 下发：

```ts
// packages/runtime/src/library.ts
export interface CardView extends ... {
  readonly timelineKey: string
}
```

- **为什么必须用减法而非加法清单**：
  加法清单一旦漏列某个现有或未来新增字段，后果是时间线静默陈旧；减法对 `Assembly` 的有效输入（`card` + `resolved` + 原始包词条标题表）整体做规范化摘要，**仅显式剥离经 §5 等价单测证明绝不影响 `timeline()` 输出的纯提示词字段**——漏剥离最多多拉一次 `/nodes`，任何未来新增的卡片或规则字段（以及 `lore` 的 `enabled / unlock / offer` 等状态条件输入）默认留在哈希中，天然具备单向安全保证。
- **经证明可剥离的纯提示词字段（Denylist）**：
  1. 卡片纯提示词块：`card.title / summary / creator / version / source`、`card.persona`、`card.fiction`、`card.greetings`、`card.passages`、`card.director`、`card.guard`、`card.lore` 的正文与分层文本（保留 `id / enabled / unlock / offer`）；
  2. 装配层纯提示词块：`resolved.frame`、`resolved.tail`、`resolved.lexicon`、`resolved.snippets`、`resolved.format`、`resolved.dropped`、`resolved.holes`；
  3. 产物与包词条的非投影字段：全部 `role === "chronicle"` 产物；其余产物的 `on / text / label / trigger / surface / fold / feed / recall / from / rawText`；
  4. **顺手修复历史包词条 chip 标题并剥离调色盘开关**：将 `toTimeline()` 中的 `packTitle` 改为从原始 `rows.pack?.entries`（按 `resolved.names` 展开 `title`）查表而非从仅含启用项的 `resolved.entries` 查表——既修复「关闭某包词条后历史轮次已调用该词条的 chip 标题退化为空串」的缺陷，又使包词条的 `enabled / text / summary / sections` 对 `timeline()` 彻底无影响并一并剥离。
- **客户端零知识契约**：客户端只比较 `prevView.timelineKey !== nextView.timelineKey`。拨动任何衍生产物开关、切换任何调色盘词条、改提示词正文或标签、改禁词或快捷短语时，`timelineKey` **恒等不变，零 `GET /nodes` 请求**。

---

### 2.4 模块 4 · 舞台分级同步器 `StageSync`（`packages/client/src/stage-sync.ts`、`wire.ts`、`pages.ts`）

将分散在 8 个 UI 文件中的手写刷新收归单一模块 `StageSync`，并用穷举字典约束所有 `Page` 的可见性分级（新增页面未声明分级直接编译报错）：

```ts
// packages/client/src/stage-sync.ts
export type PageKind = Exclude<Page, { inspect: Id }> | "inspect"
export type StageTier = 0 | 1 | 2

export const PAGE_TIER: Record<PageKind, StageTier> = {
  home: 0,
  settings: 0,
  workshop: 0,
  manuscript: 0,
  "prompt-tree": 0, // 自走 POST /preview 并等待 writesLanded()
  card: 1,
  writing: 1,
  reader: 2,
  timeline: 2,
  status: 2,
  inspect: 2,
}
```

| 分级 | 消费的活跃投影 | 资产变更时的同步与合并策略 |
| --- | --- | --- |
| **Tier 0 · 覆盖工作台** | 不消费活跃局 `card` 与 `log` | **零网络请求、零后台刷新**：仅置 `staleCard = true`；工坊每 400ms 自动保存或设置页连点开关期间，底层 `<Reader covered>` 完全休眠。 |
| **Tier 1 · 卡面与写作台** | 仅消费 `card`，不渲染历史轮次 `log` | **尾随合并拉取 `CardView`、延迟 `Timeline`**：写队列排空后拉取 1 次 `fetchTabCard`；若 `timelineKey` 变化，仅置 `staleNodes = true`，**不发 `GET /nodes`**。 |
| **Tier 2 · 现场阅读面** | 同时消费 `card` 与 `log` | 尾随合并拉取 1 次 `fetchTabCard`；仅当 `cur.story !== null` 且 `timelineKey` 变化（或 `staleNodes` 为真）时拉取 1 次 `fetchNodes()`。 |

- **显露对齐（Reconcile on Reveal）**：[`pages.ts`](../packages/client/src/pages.ts) 页面栈切换或标签切换进入 Tier 1/2 时调用 `stageSync.reveal()`，按需补齐 1 次 `fetchTabCard` 与（仅 Tier 2 且 `staleNodes` 时）1 次 `fetchNodes()`。
- **连点在途合并（In-Flight Coalescing）**：快速连点 $K$ 次开关时，`writes.pack` / `writes.card` 串行提交；若队列仍有后续写入排队，`StageSync` 自动跳过中间态的 `fetchTabCard`，仅在最后一次写入落定时发 **1 次** `GET /card`。

---

### 2.5 模块 5 · 零锁屏乐观控件与 `store.ts` 顶层 `storyCard` 键控投影（`packages/client`）

#### 1. `WritingPage` 与 `OutputsSection`：单条目乐观状态，废除全页 `busy()` 锁屏
在 [`writing.tsx`](../packages/client/src/writing.tsx) 与 [`writing-outputs.tsx`](../packages/client/src/writing-outputs.tsx) 移除全页共用的 `busy` 信号与 `save()` 包装器：
- **单条目乐观表 `pendingOutputs: Record<string, { on: boolean; sequence: number }>`（不混用 Solid `createOptimistic`）**：点击第 0 帧同步翻转目标 `Switch`、`wprod-row[data-off]` 与 `{activeCount()}` 计数；**其余调色盘胶囊、选包器与其他开关一律不置灰、不禁用**；串行写入并刷新 `card` 后清除匹配 `sequence`，失败则回滚该键并展示页头 `role="alert"` 错误。注：之所以复用左栏调色盘已验证的 `{ value, sequence }` Store 模式（可提炼共享小辅助函数）而非 Solid 2.0 内置 `action + createOptimistic`，是因为 `createOptimistic` 绑定在 Solid Async Transition 上——当 `StageSync` 对连点跳过中间某次 `fetchTabCard` 且网络层通过 `registry.set(card, ...)` 独立推进时，Transition 提前结束会导致 `createOptimistic` 瞬间弹回旧态造成二次闪烁。
- **截断左栏无效几何重测**：`WritingPage` 的 `groups` 与 `names` 增加语义 `equals`；`PaletteRail` 的滑块测量 effect 仅订阅 `activeId` 与词条 `id` 序列，修改产物或禁词时左栏 4 组滑块 **0 次 DOM 几何重测**。
- **`locals` 幂等守卫**：`wire.ts` 更新 `locals` atom 时若 `sameLocal(prev[id], view.local)` 为真直接返回原字典引用，避免无变更读卡冲刷侧边栏。

#### 2. `store.ts` 顶层 `storyCard` 键控 `createProjection` + 消费端收敛
既然 [`atom.ts`](../packages/client/src/atom.ts) 所有派生状态均挂在同一个页面生命周期的独立 Solid `root` 下且客户端为纯 CSR，在 `atom.ts` 导出窄封装 `export const inRoot = <T>(fn: () => T): T => runWithOwner(root, fn)`（不直接外泄 `root`），并在 [`store.ts`](../packages/client/src/store.ts) 同一 `root` 下导出面向活跃故事的单一键控投影 Store `storyCard`（无需 `<Reader>` Context 样板，无需手工切 7 个 atom，也无需额外 `productsById` 字典）：

```ts
// packages/client/src/store.ts (under atom.ts inRoot)
export const storyCard = Atom.inRoot(() =>
  createProjection<{ current: CardView | null }>(
    () => {
      const c = card()
      return { current: activeStoryMatchesCard(c?.id) ? c : null }
    },
    null,
    { key: (x: { id?: string; path?: string }) => x?.id ?? x?.path },
  ),
)
```

- **一举三得的深模块特性**：
  1. **修复跨卡误读与浏览冲刷**：以 `activeStoryMatchesCard` 过滤后的视图作为唯一数据源，`<Reader>`、`Section`、`Prose`、`Theater`、`Demand`、`RecordBody` 与 `ViewBlock` 统一读取 `storyCard.current`（替代原组件内直调 `read(card)`），彻底修复浏览其他书架卡页时隐藏 `<Reader>` 误读他卡 `products / rules / media` 并全量重算的缺陷；
  2. **单一递归 `key` 覆盖全树**：`@solidjs/signals` 的 `reconcileState` 将同一个 `(x) => x?.id ?? x?.path` 逐层下传至所有嵌套数组（自动覆盖 `layer.products`、`views`、`catalogs`、`catalog.items` 与 `rules.fields`），并用 `{ current }` 非空根对象包装安全承载 `CardView ↔ null` 切换；
  3. **消费端零多余订阅、样式表热更新与旧补丁清理**：
     - 删除 [`prose.tsx`](../packages/client/src/prose.tsx) 中无条件急切求值的 `products` 与 `catalogs` 两个 `createMemo`；改为在 `if (!ills?.length) return undefined` 守卫**之后**直接 `storyCard.current?.layer.products.find((p) => p.id === ill.productId)`（`.find` 仅追踪前序元素的 `.id` 与命中项的 `.on`，拨动其他产物 `on` 时重算次数严格为 **0**；无插图轮次对产物表 **0 订阅**）；
     - 在 [`view-shell.tsx`](../packages/client/src/view-shell.tsx) 的 `viewSheet(view)` 中先读取 `const css = view.css ?? ""` 再比对缓存（防止同 `id` 视图复用 Store Proxy 引用时命中旧 `WeakMap` 样式表，同时实现工坊修改 CSS 时不断开 Shadow DOM 的原地热替换）；
     - 审视 [`wire.ts`](../packages/client/src/wire.ts) 的 `reuseUnchangedCardParts`：若非 `<Reader>` 页（如 `CardPage` 画廊）亦不再依赖根 `card` 上的手工引用保持，顺手裁撤该 `JSON.stringify` 手工 diff 补丁，避免双重对账。

---

## 三、全链路对比：以 Life of Pi（及 100 轮长对话）拨动衍生产物开关为例

| 指标 | 优化前现状 | 本方案落地后 |
| --- | --- | --- |
| **点击首帧视觉反馈** | 开关停在原位，左右两栏全部控件瞬间置灰半透明，经历 4 次串行提交才恢复 | **第 0 帧开关与计数立即到位**，其余控件零置灰、零闪烁 |
| **流式生成中途改包 / 改卡** | 并发 `fresh()` 重置 `now` 撕裂在途回合，或回合后销毁 `Session` | **在途回合全程持有开局不可变 `Assembly`**，零撕裂、零 `Session` 销毁 |
| **调色盘滑块几何重测（`PaletteRail`）** | 每次开关产物触发 4 组滑块强制读取 DOM 宽高重写样式 | **0 次** |
| **100 轮隐藏 `<Reader>` 响应式重跑** | 100 个 `<Section>` + `<Prose>` + `<Theater>` + `<Demand>` + `<RecordSheet>` 全部唤醒 | 拨动 `事件摘要` / `程序残留` / `行动选项` / `调色盘` 时 **0 个历史轮次唤醒** |
| **工坊编辑期间后台请求（每 400ms 保存）** | 每次自动保存触发 `PUT /whole` + 删 Session + `GET /card` + `GET /nodes`（全表读 `node`） | 仅 `PUT /whole`（内存保活 `held.log`），**0 次后台 `GET /card`、0 次 `GET /nodes`**；退出工坊时合并对齐 1 次 |
| **开关包产物 / 调色盘时 `/__db` 次数** | `PUT`（2 次）+ `GET /card`（9～10 次）+ 潜在 `GET /nodes`（11 次）= **11～23 次** | `PUT`（2 次）+ 尾随合并 `GET /card`（1 次 `batch`）= **3 次**（连点 $K$ 次为 $2K + 1$ 次，切回阅读器 **0 次** `/nodes`） |
| **开关卡片产物时请求与 `/__db` 次数** | `PUT`（完整门禁 + 删 Session）+ `GET /cards` + `GET /card` + 冷启动重读全表 `node`（**23+ 次**） | `PUT`（保留完整门禁，返回 `CardRow`）+ `GET /card`（1 次 `batch`），**0 `GET /cards`、0 Session 销毁、0 `node` 重读**，共 **3 次** `/__db` |

---

## 四、三阶段实施顺序（PR Split）

按风险与收益解耦，拆分为三个独立可合入、每步全绿的 PR：

1. **PR 1 · 前端无闪烁生命周期与服务端减法 `timelineKey`**：
   - 服务端在 `CardView` 上签发减法 `timelineKey`（删除 `wire.ts` 的 `timelineProjectionKey`）并修复 `packTitle` 原始词条查表；在 `TavernApi`（`api.ts`）与 `library.ts / shelf.ts` 中让 `PUT /cards/:id/toggle` 对称返回 `{ ok: true, card: CardRow }`；
   - 客户端落地 `StageSync`（`Record<PageKind, StageTier>`、后台标脏、连点尾随合并、显露对齐，附 `stage-sync.node.test.ts`）、`WritingPage` 单条目乐观无锁开关、`atom.ts` `inRoot` + `store.ts` 顶层 `storyCard` 键控 `createProjection`、`prose.tsx` 惰性 `.find` 点查与 `view-shell.tsx` 样式表响应式比对。
   - *阶段收益*：几乎零服务端核心改动风险，立刻消除日常开关闪烁、浏览他卡串台、多余请求与 $O(N)$ 阅读器空跑。
2. **PR 2 · 运行时纯值 `Assembly`、二分 `Derived` 与双层有界 `Session` / `PreparedCard`**：
   - 落地空闲 `Session` 数量 LRU、`PreparedCard` 存活跟随 + 浏览字节 LRU（`shelf` 写路径直接复用 `prepared.meta.facets`）、不可变 `Assembly` 纯值传参、`TurnMemoCore` + `derivedFor` 二分（同步接入 `preview.ts` `previewNarrate`），彻底移除 `session.ts` 的 `let now` 与 `library.ts` 全链路（含 `preview` `atStory`）的改卡删 `Session` / `cached.stale` 状态机。
   - *阶段收益*：彻底根治流式回合并发撕裂与改卡重读全量历史节点表，消除每次 `GET /card` 与 `POST /preview` 的重复分词、视图 CSS 编译与历史重结算，同时严格封顶长期运行内存。
3. **PR 3 · 跨端 `batch()` 视图查询、`PATCH /stories/:id` 单行响应与桥接硬预算**：
   - 收拢 `serve.ts` `StoryLive.card` 路由前置双查，落地 `data.viewRows` 顶层单次 `batch()` 外键子查询拉候选行 + TS 裁决、在 `TavernApi` 中拆出 `PATCH /stories/:id` 单行 `{ story: StoryRow }` 响应（同步更新 `serve.ts`、`cli-host.ts` 与 `client/src/wire.ts`），以及 `packages/app/test/page.test.ts` 同步桥接次数硬断言。

---

## 五、测试与可观测验收契约（Interface-Level Verification）

全部在模块接缝上设立基于计数、等价性与属性生成（`@effect/vitest` `it.prop`）的机器可检预算，不写脆弱的内部实现断言；遵循 `#292`/`#296` 规范，所有异步交错控制均采用显式 `Deferred` / Promise 闸门（严禁 `setTimeout` 触发 `tavern/no-fixed-sleep`）：

1. **运行时与服务端接缝（`packages/runtime/test/*.test.ts`、`packages/server/test/*.test.ts`）**：
   - **`Assembly` 流式并发隔离与有界常驻 `Session` 契约**：
     - 在 `narrate` 挂起（由 `Deferred` 阻塞流）的回合中途并发执行包产物 `toggle`、工坊 `save`（改 `lore / heading` vs 改 `rules`）以及并发 `GET /nodes`，断言在途回合的 `record` 严格按开局 `Assembly` 快照落库（零前后撕裂）；
     - 断言回合结束后无需重开 `Session`，下一轮请求、`timeline() / activeContext()` 与 `POST /preview`（`facet: "story"`）立即反映新卡/新包，且全程 `node` 表增量读取次数为 **0**；
     - **双层有界 LRU 属性测试（`it.prop` + `Arbitrary`）**：随机生成 `open / startTurn / finishTurn / failTurn / saveCard / browseCard` 操作序列，断言任何时刻处于 `busy` 或 `pendingFailure` 的 `Session` 绝不被淘汰、空闲 `Session` 数与非活跃 `PreparedCard` 总字节数始终不超过容量上限；
     - 断言启用含违规内联格式词条（如 `inline-product`）的 `PUT /cards/:id/toggle` 仍被 `validateCard` 拦截返回 `card-invalid`。
   - **减法 `timelineKey` 剔除完备性证明（确定性单测 + `it.prop` 属性测试）**：
     - 用 `it.prop` 对 §2.3 剥离清单字段（`Product` 的 `on / text / label / trigger / surface / fold / feed / recall`、`chronicle` 产物增删、包词条 `enabled / text`、卡片 `fiction / greetings / guard / director / lore` 正文）做随机组合变异，在多轮故事树上同时断言 `CardView.timelineKey` 恒等 **且** `session.timeline()` 深相等；
     - 修改 `rules.actions / readouts`、`world` 产物 `initial`、`lore` 的 `enabled / unlock`、`names`、`catalogs`、`heading` 或被调用包词条 `title`（含无 `views` 卡片），断言 `timelineKey` 变化。
2. **跨端 SQLite 桥接预算（[`packages/app/test/page.test.ts`](../packages/app/test/page.test.ts)）**：
   - 热态 `GET /api/card`（挂载写作包与人设）：`bridgeRequests === 1`；
   - `PUT /api/cards/<id>/toggle`：`bridgeRequests === 2`，返回更新后的 `CardRow`，紧随其后的 `GET /api/nodes` 命中常驻 `Session`（零 `SELECT json FROM node`）；
   - `PATCH /api/stories/<id>`（切换 `pack`、`persona`、`title` 或 `starred`）：返回单行 `{ story }` 且不扫描其他故事的节点链，无外层嵌套事务错误。
3. **前端响应式预算与 UI 回归（`packages/client/test/*.node.test.ts`、`*.test.ts` + `@solidjs/diagnostics`）**：
   - **`stage-sync.node.test.ts` 状态机单测**：在 `client-node` 纯逻辑测试下覆盖 Tier 0/1/2 切换、`PromptReturn` 返回、连点 $K$ 次写队列合并与 `timelineKey` 条件刷新，断言请求精确次数。
   - **浏览器控件乐观无锁断言（`controls.tsx` / `writing` 用例）**：用挂起 Promise 拦截网络响应时拨动衍生产物开关，断言当帧 `aria-checked` 与 `{activeCount}` 立即翻转、页面内无任何 `:disabled` 调色盘或开关控件、左栏 `.wleft` DOM 零变更，失败响应精确回滚并展示错误，连点 3 次仅在尾随态触发 1 次 `/card` 读取。
   - **`@solidjs/diagnostics` 归因预算**：挂载完整 `<App />`（含 50 轮历史节点）打开 `WritingPage / Settings / ManuscriptPage` 及浏览其他书架卡页：
     - 在 `WritingPage` 拨动 `chronicle`、`composer` 与调色盘开关，或切换到另一张书架卡详情页时，断言 `<Reader>` 子树下 `Section / Prose / Theater / Demand / RecordSheet` 重跑次数为 **0**，且零框架诊断告警（`expectNoDiagnostics`）；
     - 在 `ManuscriptPage` 保存卡稿（含修改 `ViewShell` 的 `css`）或 `Settings` 编辑写作包期间，断言后台 `/api/card` 与 `/api/nodes` 请求数为 **0**，执行 `close()` 返回阅读器时恰好对齐 **1 次** 且新样式表即时生效。
   - 全仓 `vp check`、`vp run verify`、`packages/client` `vp run verify:ui` 与 `packages/app` `bun run verify` 全绿。
