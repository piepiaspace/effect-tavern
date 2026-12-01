# 设置变更生命周期、资产热装配与投影窄切片 · SDD 与深模块设计契约

2026-12-01，基于主干 `683011c`。承接 [#282 单局写作包与资产直存](pack-assembly-sdd-brief.md)、[#273 写作台](writing-stand-sdd-brief.md) 与 [#275 人设](persona-sdd-brief.md)，作为统一治理设置交互闪烁、长对话卡顿与跨端桥接放大问题的直接实施与验收契约。

**核心定论：坚守 #282「条目开关直接存在资产本身、绝不叠覆盖层」与「客户端零合并（A client merges nothing）」两大不变量，零 SQLite 表结构迁移（`user_version` 保持 `v17`）；通过把五个浅层透传接缝改造为深模块，将一次设置开关的端到端代价从「全页锁屏 4 次重绘 + 销毁 Session 重读全量历史节点 + 10～24 次同步 SQL + $O(N)$ 轮阅读器重算」收敛为「第 0 帧局部乐观响应 + 零 Session 销毁 + 1～3 次合并 SQL + $O(0)$ 无关历史轮次重算」。**

---

## 0. 根因诊断：五个浅模块与泄漏接缝（Shallow Modules & Leaky Seams）

在 `#282` 将开关收归 `Pack` 与 `Card` 资产直存后，前端一个轻量开关背后是真实的提示词重装配乃至书架卡原稿（`Card`）修改。当前性能劣化并非源于「资产直存」这一领域模型本身，而是源于以下五个**接口过浅、内部职责外泄**的模块边界：

| 浅层接缝 | 现状病灶（Information Leakage & Pass-Through） | 放大效应（长历史 / `packages/app`） |
| --- | --- | --- |
| **1. `Shelf` ↔ `Session` 接缝**<br/>（`shelf.ts`、`library.ts`、`session.ts`） | `Shelf` 无内存编译态缓存：每次 `PUT /cards/<id>/toggle` 拨布尔位都重跑全套创作门禁 `validateCard`（~12ms 同步 CPU）并触发 `changed(card) → sessions.delete(storyId)`；`makeSession` 对 `rows()` 动态求值，却把 `card` 在构造期冻死，迫使卡片任何修改都销毁 `Session`。 | 销毁 `Session` 连带丢弃与卡片文案无关的内存 `held.log`（`Log<Turn>`）与 `Derived` 状态折叠缓存；下次请求必须执行 `SELECT json FROM node` 全量重读并解析整局几百轮节点。 |
| **2. `Library.view` ↔ `Data` 接缝**<br/>（`library.ts`、`sqlite.ts`） | 单次 `GET /card` 碎裂为 **8～10 次独立 SQL 查询**（同一 `story` 查 3 次、`local` 查 2 次、`card` 查 2 次、`pack` 查 1 次、`persona` 全表扫 1 次），且每次请求重跑 `facets(card)` 全卡 token 估算与 `compileCardViews`（HTML + `css-tree` 解析）；`PUT /stories/<id>` 改单行元数据却对全库所有故事跑递归 CTE `WITH RECURSIVE line`。 | `packages/app` 的 `web/sqlite.ts` 在 UI 主线程通过同步 `XHR POST /__db` 逐条过桥，10+ 次同步往返直接卡死 CSS 过渡与 `press.ts` 弹簧物理循环。 |
| **3. `Timeline` 投影判定接缝**<br/>（`session.ts` ↔ `client/src/wire.ts`） | 服务端 `toTimeline()` 决定历史节点投影，客户端 `wire.ts` 却手写 `timelineProjectionKey(CardView)` 反向猜测服务端依赖：既把整组 `layer.products`（含 `on / text / label / trigger`）塞进哈希导致有 `views` 的卡拨一下 `事件摘要` 就全量拉 `GET /nodes`，又漏掉了无 `views` 但有 `media / heading / invocations` 的卡。 | 误触发 `GET /nodes` 时，服务端遍历整棵故事树重投影并下发全部历史正文，前端替换 `log` 唤醒所有轮次。 |
| **4. 舞台同步接缝**<br/>（`wire.ts` ↔ 各设置/工坊组件） | 缺少统一的舞台可见性同步模块：8 个 UI 文件各自手写 `.then(refreshActiveCard)`。用户在 `Settings` 或 `Workshop`（每 400ms 自动保存 `PUT /cards/<id>/whole`）操作时，后台持续高频拉取 `GET /card` + `GET /nodes` 冲刷被完全遮盖的 `<Reader covered>`。 | 工坊打字或设置页连点开关时，主线程在用户看不见的后台反复执行全卡解码、节点重读与整树 DOM 协调。 |
| **5. 控件乐观态与阅读器订阅接缝**<br/>（`writing.tsx`、`App.tsx`、`readings.tsx`、`prose.tsx`） | ① `WritingPage` 右栏 `OutputsSection` 无乐观状态且共用全页 `busy()` 锁，一次点击拆成「全页置灰 → `packs` 重排调色盘 DOM → `card` 半透明翻转 → 撤除置灰」**4 次串行重绘**；② 整块 `CardView` 直接灌入常驻 `<Reader>` 的全部 $N$ 个 `<Section>`，`Prose` 甚至对比所有产物的 `p.on`，拨动 `chronicle` 开关也击穿全历史轮次。 | 哪怕只有 0～1 个节点，写作台整页也会肉眼可见地闪烁重绘；到 100～200 轮对话时，单次开关触发数百个无关响应式作用域空跑。 |

```mermaid
flowchart LR
  subgraph Before["现状：浅层透传与级联失效"]
    C0["点击开关"] --> B1["setBusy(true) 全页置灰"]
    B1 --> W1["PUT /toggle (全卡 validate + 删 Session)"]
    W1 --> R1["GET /cards (重拉整架)"]
    R1 --> R2["GET /card (8~10 次同步 SQL + 重算 token/CSS)"]
    R2 --> R3["GET /nodes (冷启动重读全量 node 表)"]
    R3 --> F1["CardView 扇出唤醒 N 轮隐藏 Reader + setBusy(false)"]
  end
```

---

## 一、总体深模块架构与接缝划分（Deep Modules & Seams）

按 `codebase-design` 原则，我们将上述散落在十几个调用点的胶水逻辑下沉并收拢为 **五个高杠杆深模块**，每个模块对外只暴露最小确定性接口（Interface = 类型签名 + 顺序/并发不变量 + 性能预算）：

```mermaid
flowchart TB
  UI["交互控件层 (WritingPage / Packs / Workshop / StoryDialogs)<br/>局部乐观状态 · 零全页 busy 锁 · 零手写 refreshActiveCard"]
  Sync["模块 4 · StageSync (client/src/stage-sync.ts)<br/>按活跃页面分级：后台标脏 · 在途合并 · 显露对齐"]
  Sig["模块 3 · Projection Signature (runtime/src/projection.ts)<br/>单一事实源：timelineSignature & mechanicsSignature"]
  Store["模块 5 · ReaderCardSlices (client/src/store.ts)<br/>窄切片 + 语义 equals：切断无关字段向 N 轮 Section 扇出"]
  ShelfMod["模块 1 · PreparedShelf & FastToggle (server/src/shelf.ts)<br/>内存常驻 PreparedCard · 布尔开关免 validateCard 直写"]
  SessMod["模块 2 · LiveSession & ViewQuery (runtime/session.ts + server/sqlite.ts)<br/>Card/Rows 对称热切换 · Log 永驻 · 单次 JOIN 组装 CardView"]

  UI -->|"串行写资产 (writes.*)"| Sync
  Sync -->|"notifyChanged(kind, id)"| ShelfMod
  Sync -->|"仅在 Tier 1/2 显露时拉取"| SessMod
  Sig -.->|"同源签名契约"| Sync
  Sig -.->|"同源签名契约"| SessMod
  SessMod -->|"更新 card atom"| Store
  Store -->|"O(0) 无关轮次唤醒"| Reader["常驻 <Reader covered>"]
```

---

## 二、Schema 与各深模块接口契约

### 2.1 模块 1 · 编译态书架缓存 `PreparedCard` 与布尔开关快路径（`runtime/src/session.ts`、`server/src/shelf.ts`）

#### Schema 契约
在 [`packages/runtime/src/session.ts`](../packages/runtime/src/session.ts) 定义不可变的单卡预编译制品 `PreparedCard`，将所有**仅依赖 `Card` 本身、与玩家层 `Rows` 无关**的重计算收口为按卡片修订号 `rev` 唯一派生的纯值：

```ts
// packages/runtime/src/session.ts
export interface PreparedCard {
  readonly card: Card
  readonly meta: CardMeta                    // 含 facets(card) 与 tokens.head 估算，每版卡片仅算一次
  readonly greetings: readonly ShownGreeting[]
  readonly fiction: readonly ShownFiction[]
  readonly views: readonly CompiledView[]    // compileCardViews(card.views)，HTML/CSS AST 每版仅编译一次
  readonly rpg: Rpg                          // makeCard(card.rules)，每版仅编译一次
  readonly activeLore: readonly LoreEntry[]  // activeLore(card)，每版仅提取一次
  readonly mechanicsKey: string              // canonicalJson({ rules, worldProducts, catalogs }) 摘要
}

export const prepareCard = (card: Card, previous?: PreparedCard): PreparedCard
```

- **增量复用不变量**：`prepareCard(next, prev)` 在 `prev` 存在时，若 `next.views` 与 `prev.card.views` 结构一致则直接复用 `prev.views` 引用；若 `next.rules` 一致则直接复用 `prev.rpg`。
- **`cardView(prepared: Card | PreparedCard, rows?: Rows)`**：直接读取 `prepared.meta`、`prepared.views`、`prepared.greetings`、`prepared.fiction`，**彻底消除每次 `GET /card` 重复运行 `tokens()` 分词估算与 `compileCardViews()` 解析**。

#### `Shelf` 深模块接口与快路径（[`packages/server/src/shelf.ts`](../packages/server/src/shelf.ts)）
1. **内存常驻表**：`Shelf` 内部维护 `Map<string, { rev: string; row: CardRow; prepared: PreparedCard }>`，按需加载并在 `install / save / toggle / restore / remove` 时原子同步。`shelf.prepared(id): PreparedCard` 命中内存时为 **0 SQL、0 JSON 解析**。
2. **已验卡布尔开关快路径 `shelf.toggle(id, change)`**：
   - 架上卡片在入库（`install` / `save`）时已通过完整 `validateCard` 门禁。
   - 对 `lore[i].enabled`、`fiction[i].enabled`、`lexicon[i].enabled` 或非 `world` `products[i].on` 执行布尔翻转时，**不触碰 `rules / greetings / guard / views / world` 结构**，无需重跑 `validateCard`（规则编译、初始世界推演与全量 Lint）；仅基于新 `Card` 调用 `prepareCard(next, prev)`（仅当固定位置 `lore` 启停变化时重算 `facets.tokens`），通过原乐观条件 `WHERE id=? AND json=? AND origin IS ?` 一步落盘并标 `origin.edited: true`。
   - **对齐返回值 Schema**：`PUT /cards/<id>/toggle` 返回 `{ ok: true, card: CardRow }`（与 `PUT /packs/<id>/toggle` 返回 `{ ok: true, pack: Layer }` 对称），客户端直接用返回的 `CardRow` 原地更新 `cards` 列表对应项，**彻底废除尾随的 `GET /cards` 全架重拉请求**。

---

### 2.2 模块 2 · 对称热装配 `Session` 与单次 JOIN 组装查询（`runtime/src/session.ts`、`server/src/library.ts`、`server/src/sqlite.ts`）

#### `Session` 接口深化：`Card` 与 `Rows` 对称动态读取，历史 `Log` 永不因改卡卸载
修改 [`packages/runtime/src/session.ts`](../packages/runtime/src/session.ts) 的 `makeSession` 入口，使 `card` 与 `rows` 具备完全对称的动态读取语义：

```ts
export const makeSession = ({
  card: cardInput, // Card | (() => Card | PreparedCard)
  rows,            // () => Rows
  ...
}) => { ... }
```

**核心不变量**：
1. **`held.log` 生命周期与故事绑定，与卡片编辑解耦**：
   - [`library.ts`](../packages/server/src/library.ts) 删除 `changed(card)` 中的 `sessions.delete(id)` 与 `cached.stale` 标记（仅保留 `removing(card)` 在删卡/删故事时中断在途回合并移除 `Session`）。
   - 无论用户在「写作台」拨动卡片产物开关，还是在「制卡工坊」每 400ms 自动保存卡稿，内存中已加载的 `held.log`（哪怕有 500 轮历史节点）**永远留在内存，零 `SELECT json FROM node` 重读**。
2. **回合级快照隔离（Turn Snapshot Isolation）**：
   - `fresh()` 在每次同步读取入口（`timeline`、`detail`、`activeContext`、`context`、`readable`、`node`、`snapshot`）或回合动作入口（`act`、`begin`、`swipe`、`reword`、`edit`、`setField`、`demand`、`retryRecord`）绑定当次执行上下文 `now = { prepared, RT, R, I, packNames, catalogs }`。
   - **正在流式运行的回合全程持有其启动那一刻绑定的 `now` 快照直至 `record` 落库**，后台并发改卡或改包既不会撕裂在途回合，也不会在回合结束后销毁 `Session`。
   - 修复初始化双查：移除 `makeSession` 构造期急切调用的 `catalogs()`，改为由 `derived` 惰性读取当前 `now.catalogs`，消灭新建 `Session` 后首次调用 `timeline()` 重复读取两遍数据库的缺陷。
3. **`Derived` 折叠缓存按 `mechanicsKey` 增量保活**：
   - `Session` 内部按 `prepared.mechanicsKey` 缓存 `makeDerived` 实例。
   - 当改卡未改变 `mechanicsKey`（即未改 `rules`、`world` 产物结构与 `catalogs`——涵盖了 **100% 的写作台开关、词条启停、角色设定润色、开场白编辑、禁词增删**）时，`Derived` 内部的 `settledFrom`（`WeakMap<Turn, ...>`）、`costs`（`WeakMap<Turn, number>`）与 `summaries` 区间压缩缓存**跨版本 100% 命中**。
   - 仅当工坊修改了 `rules` / `world` 产物 / `catalogs` 导致 `mechanicsKey` 变化时，在内存原 `held.log` 之上重建 `Derived` 工厂，依然零 SQL 读表。

#### 单次 SQL 组装查询与单行故事元数据更新（[`packages/server/src/sqlite.ts`](../packages/server/src/sqlite.ts)）
1. **合并 `GET /card` 与 `GET /cards/<id>` 的离散查询**：
   - 在 `data` 层提供单条联合查询 `data.viewContext({ cardId, storyId? })`，通过一条 `SELECT`（`LEFT JOIN story / local / pack_default / pack / persona_default / persona`）一次性取出组装 `CardView` 所需的全部行数据；卡片本体直接取 `shelf.prepared(cardId)`（冷启动未命中时同批读出）。
   - **性能硬指标**：在 `PreparedCard` 已命中内存的常态下，无论是否携带人设与写作包，`GET /card` 与 `GET /cards/<id>` 严格只执行 **1 次 SQL 查询**（在 `packages/app` 中即 **1 次 `/__db` 同步桥接往返**，相比现状 8～10 次下降 85%+）。
2. **精准化 `PUT /stories/<id>` 元数据写响应**：
   - 非空请求体的 `PUT /stories/<id>`（修改 `pack`、`persona`、`follow`、`title`、`starred`、`useCardPack`）仅更新目标故事行，并通过 `data.stories.list(undefined, id)` 仅读取该单局的 `StoryRow`（只走该局一条 `head` 链，绝不扫描库内其他故事）。
   - 接口返回 `{ story: StoryRow }`（空请求体 `PUT /stories/<id>` 切换当前故事仍返回完整 `Listing` 以保持 `openStory` 契约不变）；客户端 `wire.ts` 收到 `{ story }` 后在 `stories` atom 中按 `id` 原地替换该单行，保持其余故事行对象引用恒定。

---

### 2.3 模块 3 · 同源投影签名 `timelineSignature`（`packages/runtime/src/projection.ts`）

消除客户端 `wire.ts` 对服务端 `toTimeline()` 实现细节的猜测，在 [`packages/runtime/src/projection.ts`](../packages/runtime/src/projection.ts) 紧邻 `timelineNode()` 处定义并导出精确签名函数：

```ts
// packages/runtime/src/projection.ts
export interface TimelineProjectionSurface {
  readonly id: string
  readonly heading?: string
  readonly views?: readonly CompiledView[]
  readonly media?: Media
  readonly catalogs?: readonly Catalog[]
  readonly rules: Pick<Rules, "fields" | "derived">
  readonly layer: {
    readonly names: Names
    readonly products: readonly Pick<Product, "id" | "role" | "shape">[]
    readonly entries?: readonly Pick<PackEntry, "id" | "title">[]
  }
}

export const timelineSignature = (surface: TimelineProjectionSurface): string
```

- **Schema 驱动裁剪**：`products` 严格只投影 `{ id, role, shape }`，**显式排除 `on`、`text`、`label`、`trigger`、`surface`、`fold`、`feed`、`recall`、`from`、`rawText`**。
- **双向完备性**：
  1. 开关任何衍生产物（`on`）、修改产物提示词或名称（`text / label`）、切换调色盘词条、增删禁词或快捷输入，即使在带 `ViewShell` 或插图的复杂卡（如《渡口》）上，`timelineSignature` **恒等不变，零 `GET /nodes` 请求**；
  2. 修改代称 `names`、`catalogs`、`media`、`heading` 或被调用的包词条 `title` 时，即使该卡**没有声明 `views`**，也能准确识别签名变化并在回到阅读面时刷新 `/nodes`（修复原 `wire.ts` `!views?.length` 早退漏刷的缺陷）。

---

### 2.4 模块 4 · 舞台分级同步器 `StageSync`（`packages/client/src/stage-sync.ts`、`wire.ts`、`pages.ts`）

将所有分散在 UI 组件里的 `.then(refreshActiveCard)` 收归单一客户端深模块 `StageSync`，按当前活跃页对投影数据的真实消费关系划分为三级：

| 页面分级 | 包含的 `Page` | 消费的活跃投影 | 资产变更时的同步策略 |
| --- | --- | --- | --- |
| **Tier 0 · 覆盖工作台** | `"home"`、`"settings"`、`"workshop"`、`"manuscript"`、`"prompt-tree"` | **不消费**活跃局的 `card`（`CardView`）与 `log`（`Timeline`）<br/>*（注：Prompt Tree 自走 `POST /preview` 并等待 `writesLanded()`）* | **零网络请求、零后台刷新**：仅标记 `staleCard = true`；工坊每 400ms 自动保存或设置页连点开关期间，底层 `<Reader>` 完全休眠。 |
| **Tier 1 · 卡面与写作台** | `"card"`、`"writing"` | 仅消费 `card`（`CardView`），**不渲染**历史轮次 `log` | **尾随合并刷新 `CardView`、延迟 `Timeline`**：串行写队列（`writes.*`）排空或单次写入落定后合并拉取 1 次 `fetchTabCard`；若 `timelineSignature` 变化，仅标记 `staleNodes = true`，**不发 `GET /nodes`**。 |
| **Tier 2 · 现场阅读面** | `"reader"`、`"timeline"`、`"status"`、`{ inspect: Id }` | 同时消费 `card` 与 `log` | 合并拉取 1 次 `fetchTabCard`；仅当 `cur.story !== null` 且 `timelineSignature` 确实变化（或 `staleNodes` 为真）时拉取 1 次 `fetchNodes()`。 |

**显露对齐不变量（Reconcile on Reveal）**：
- 在 [`pages.ts`](../packages/client/src/pages.ts) 页面栈发生切换（`open`、`close`、`trade`、`toReader`、标签切换 `select`）进入 Tier 1 或 Tier 2 时，调用 `stageSync.reveal()`：
  - 若 `staleCard` 为真，执行一次 `fetchTabCard`（同时对比更新前的基准签名，必要时置 `staleNodes = true`）；
  - 若目标页属于 Tier 2 且 `staleNodes` 为真，执行一次 `fetchNodes()` 并清空脏位。
- **在途合并（In-Flight Coalescing）**：玩家在 `WritingPage` 快速连点 3 个衍生产物开关时，3 个 `PUT` 在 `writes.pack` / `writes.card` 中保序串行提交；`StageSync` 检测到同一写队列仍有后续任务排队时，自动跳过中间态的 `fetchTabCard`，只在最后一次写入完成时发起 **1 次** `GET /card`。

---

### 2.5 模块 5 · 零锁屏乐观控件与 `<Reader>` 窄切片订阅（`packages/client`）

#### 1. `WritingPage` 与 `OutputsSection`：统一单条目乐观状态，废除全页 `busy()` 锁屏
在 [`packages/client/src/writing.tsx`](../packages/client/src/writing.tsx) 与 [`writing-outputs.tsx`](../packages/client/src/writing-outputs.tsx) 中彻底移除全页共用的 `busy` 信号与 `save()` 包装器，让调色盘、衍生产物、选包三处交互遵循完全统一的乐观协议：

- **衍生产物乐观表 `pendingOutputs: Record<string, { on: boolean; seq: number }>`**：
  - 点击任一产物 `Switch` 的第 0 帧同步写入 `pendingOutputs[p.id] = { on: !effectiveOn(p), seq: ++order }`；
  - `Switch` 状态、`wprod-row[data-off]`、标题栏 `{activeCount()} / {products.length}` 计数以及「已启用」筛选列表在 **点击当帧（0ms）立即更新到位**；
  - **其余调色盘胶囊、写作包选择器与其他产物开关一律不置灰、不禁用**；
  - 请求经 `toggleAsset` 串行落定且 `StageSync` 刷新 `card` 后（同一批次内）清除匹配的 `seq`；若请求失败，回滚该键并展示页头 `role="alert"` 错误提示。
- **修补 `WritingPage` 内部无效重跑**：
  - `groups` memo 增加语义 `equals`（仅当分组标签集合或组内词条 `id / title / enabled / text / sections` 变化时才产出新数组）；
  - `PaletteRail` 将测量依赖收敛到 `createMemo(() => `${props.activeId ?? ""}\0${props.items.map((i) => i.id).join("\0")}`)`，确保修改 `packs` 中的 `products / lexicon / snippets` 时，左栏 4 组调色盘滑块 **0 次 `ResizeObserver` / `offsetWidth` 几何重测**；
  - `names` 收敛为带数组相等比较的 `createMemo`。

#### 2. `<Reader>` 窄切片订阅 `readerSlices`：切断 `CardView` 整对象向 $N$ 轮历史节点的扇出
在 [`packages/client/src/store.ts`](../packages/client/src/store.ts)（或独立切片模块）建立面向阅读器的细粒度派生窄信号，替代向 `<Section>` 透传完整 `CardView` 及在子组件内直接 `read(card)`：

| 窄切片 Atom | 投影内容与语义 `equals` | 订阅方 | 拨动 `事件摘要` / `程序残留` / `调色盘` 时的重跑次数 |
| --- | --- | --- | --- |
| `readerViews` | `storyView()?.views ?? emptyViews`（`sameViews` 引用相等） | `Section`（`eligibleNodeViews`、`claimedNodeProducts`） | **0 次** |
| `readerHeading` | `storyView()?.heading`（`===` 字符串相等） | `RecordSheet`（全历史轮次） | **0 次** |
| `readerTheaterDefs` | `role === "theater" && !composer` 的 `{ id, label, shape }[]`（**不含 `on` 与 `text`**） | `Theater`（已生成小剧场展示，全历史轮次） | **0 次**（即使开关 `人物心声` 也为 **0 次**） |
| `readerDemandDefs` | `role === "theater" && !composer && on !== false` 的 `{ id, label, shape }[]` + `media/catalogs` | `Demand`（按需小剧场菜单） | 拨 `chronicle` / `composer` / `调色盘` 时 **0 次** |
| `readerComposerIds` | `role === "theater" && composer` 的 `id[]`（**不含 `on`**） | 末轮 `Options` 建议词条 | **0 次** |
| `readerIllustrationDefs` | 仅限被 `media.illustrations` 绑定的产物 `{ id, role, on }[]` + `catalogs` | `Prose`（段落插图定位，全历史轮次） | 非插图产物变动时 **0 次**（彻底修复 `prose.tsx` 全产物 `p.on` 误击穿） |
| `readerViewEnv` | `{ names, fields, viewProductShapes }`（结构相等） | `ViewBlock`（Shadow DOM 绑定） | 代称与字段/视图产物形状未变时 **0 次** |

同时在 [`wire.ts`](../packages/client/src/wire.ts) 的 `fetchCard` / `fetchCardOf` 中，对 `locals` 更新增加值相等守卫（`sameLocal(prev[id], view.local)` 为真时直接返回原字典 `prev`），杜绝每次读卡无条件浅拷贝 `locals` 唤醒侧边栏与标签统计。

---

## 三、全链路对比：以 Life of Pi（及 100 轮长对话）拨动衍生产物开关为例

| 指标 | 优化前现状 | 本方案落地后 |
| --- | --- | --- |
| **点击首帧视觉反馈** | 开关停在原位，左右两栏全部按钮与滑块瞬间置灰半透明，经历 4 次串行提交才恢复 | **第 0 帧开关与计数立即到位**，其余控件零置灰、零闪烁 |
| **调色盘滑块几何重测（`PaletteRail`）** | 每次开关产物触发 4 组滑块强制读取 DOM 宽高重写样式 | **0 次** |
| **100 轮隐藏 `<Reader>` 响应式重跑** | 100 个 `<Section>` + `<Prose>` + `<Theater>` + `<Demand>` + `<RecordSheet>` 全部唤醒 | 开关 `事件摘要` / `程序残留` / `行动选项` / `调色盘` 时 **0 个历史轮次唤醒** |
| **工坊编辑期间后台请求（每 400ms 保存）** | 每次自动保存触发 `PUT /whole` + 删 Session + `GET /card` + `GET /nodes`（全表读 `node`） | 仅 `PUT /whole`（内存保活 `held.log`），**0 次后台 `GET /card`、0 次 `GET /nodes`**；退出工坊时合并对齐 1 次 |
| **开关包产物时 `packages/app` 同步 `/__db` 次数** | `PUT`（2 次）+ `GET /card`（8～10 次）+ 潜在 `GET /nodes`（11 次）= **10～23 次** | `PUT`（2 次）+ 尾随合并 `GET /card`（1 次）= **3 次**（连点 $K$ 次为 $2K + 1$ 次） |
| **开关卡片产物时服务端与 `/__db` 开销** | 跑全量 `validateCard`（~12ms）+ 销毁 `Session` + `GET /cards` + `GET /card` + 冷启动重读全表 `node`（**22+ 次**） | 快路径翻转布尔位（<0.5ms）+ **0 Session 销毁、0 `GET /cards`、0 `node` 重读**，共 **3 次** `/__db` |

---

## 四、测试与可观测验收契约（Interface-Level Verification）

严格遵循「接口即测试面（The interface is the test surface）」与 `@solidjs/diagnostics` 证据闭环，不写脆弱的内部实现断言，全部在模块接缝上设立机器可检预算：

1. **运行时与服务端接缝（`packages/runtime/test/`、`packages/server/test/`）**：
   - **`PreparedCard` & `Session` 热装配契约**：在已有多层分支与状态折叠的故事 `Session` 上，连续执行卡片产物 `toggle`、词条 `toggle` 与工坊 `save`（改设定正文 vs 改 `rules`）：
     - 断言下一轮请求与 `timeline()` / `activeContext()` 立即反映新卡片内容；
     - 断言在途流式回合（`narrate` 阻塞中）不受并发 `save` 干扰，按开局快照完整落库，回合结束后无需重开 `Session` 即自动切入新卡；
     - 断言 `node` 表读取次数在改卡前后为 **0 次增量**。
   - **`timelineSignature` 同源完备性契约**：遍历翻转 `Product` 的 `on / text / label / trigger / surface / fold / feed / recall`，断言 `timelineSignature` 恒等且 `session.timeline()` 深相等；修改 `names`、`catalogs`、`heading` 或被调用词条 `title`（含无 `views` 卡片），断言 `timelineSignature` 变化。
2. **跨端 SQLite 桥接预算（`packages/app/test/page.ts`）**：
   - 新增 `bridgeRequests` 硬预算断言：
     - 热态 `GET /api/card`（挂载写作包与人设）：`bridgeRequests === 1`；
     - `PUT /api/cards/<id>/toggle`：`bridgeRequests === 2`，返回更新后的 `CardRow`，且紧随其后的 `GET /api/nodes` 命中常驻 `Session`（零 `SELECT json FROM node`）。
     - `PUT /api/stories/<id>`（切换 `pack` 或 `persona`）：不扫描其他故事的节点链。
3. **前端响应式预算与 UI 回归（`packages/client/test/` + `@solidjs/diagnostics`）**：
   - **`writing-controls.tsx` 乐观无锁断言**：在 `WritingPage` 挂起网络响应时拨动衍生产物开关，断言当帧 `aria-checked` 与 `{activeCount}` 立即翻转、页面内不存在任何 `:disabled` 的调色盘或开关控件、左栏 `.wleft` DOM 零变更（`MutationObserver` 记录为空），失败响应精确回滚并弹出错误提示，快速连点 3 次仅在尾随态触发 1 次 `/card` 读取。
   - **`@solidjs/diagnostics` 归因预算**：挂载完整 `<App />`（含 50 轮带小剧场与状态变更的历史节点）并打开 `WritingPage` / `Settings` / `ManuscriptPage`：
     - 在 `WritingPage` 开关 `chronicle` 与 `composer` 产物时，断言 `<Reader>` 子树下 `Section / Prose / Theater / Demand / RecordSheet` 重跑次数为 **0**，且零框架诊断告警（`expectNoDiagnostics`）；
     - 在 `ManuscriptPage` 保存卡稿或 `Settings` 编辑写作包期间，断言 `/api/card` 与 `/api/nodes` 请求数为 **0**，执行 `close()` 返回阅读器时恰好对齐 **1 次**。
   - 全仓 `vp check`、`vp run verify`、`packages/client` `vp run verify:ui` 与 `packages/app` `bun run verify` 全绿。
