# 单卡写作页纯看台化、叙事开关入包与跨包产物引用 · SDD 定稿契约（#273）

2026-11-28。对应 [Issue #273](https://github.com/piepiaspace/effect-tavern/issues/273)（承接 [#271](https://github.com/piepiaspace/effect-tavern/issues/271)、[#274](https://github.com/piepiaspace/effect-tavern/issues/274)、[#275](https://github.com/piepiaspace/effect-tavern/issues/275)、[#278](https://github.com/piepiaspace/effect-tavern/issues/278)）。本文经前后端交叉评审收敛定稿，作为 `#273` 的直接实施、TLA+ 建模与验收契约。

---

## 0. 核心架构原则与已拍板的五项决定

本轮重构的核心目标是让单卡写作页只回答玩家的三件事：**这张卡用了什么、这一轮会发什么、想改这句话该去哪儿**——将调档与启停留在单卡写作页，将一切提示词正文严格收归卡片（`Card`）或写作包（`Pack`）两大单一事实源（SSOT）。

1. **写作包新增独立「叙事开关」Tab，档位与 11 句文案正交解耦**：
   - 写作包（`Layer`）同时持有可选的「本包默认档位（`switches`，每项可选『跟随下层』）」与「11 句结构化开关文案模板（`switchSentences`，每句可独立留空恢复继承）」。文风包可以只改写第三人称措辞而不强改卡片默认视角。
   - 出厂 11 句文案全仓只维护唯一一份基准常量 `DEFAULT_SWITCH_SENTENCES`，供 `starter-pack.ts` 初始化、`layer.ts` 无包极端兜底、`workshop.tsx` 预填与判空比对三处共用。
   - 废除 `pov: "custom"` 与玩家层 `povText`；卡片专属 `card.povText` 精确绑定在 `card.pov` 这一档上——《盐道》在生效视角为 `none` 且挂载包未覆写该句时采用卡句，玩家切去其他档时采用对应包句，切回 `none` 时自动恢复卡句。
2. **掀开卡片正文黑盒，切档与检视热区分离，统一全局溯源跳转可达性**：
   - 移除 `shown()` 对 `from === "card"` 项（`frame` / `tail` / `products`）的 `text` 裁剪，透明展示实际生效的提示词正文与结构。
   - 写作页严格分离「点击档位胶囊 / 启停开关（修改装配）」与「点击正文预览 / 查看提示词（打开只读检视弹窗）」，避免玩家为了读原文误改本卡配置。
   - 写作页检视弹窗与 Prompt Tree 共用同一套「来源字段可达性判定」：`pack` 来源定位到对应包与具体子 Tab；`card.povText` / `card.persona` / `card.lore` / `card.fiction` 定位到制卡工坊对应 Tab；`card.products` 因当前工坊暂无产物编辑面板，诚实展示「来自卡片《xxx》」只读说明，不渲染扑空的工坊跳转按钮；彻底消灭指向 `local`（只读写作页）的溯源死循环。
3. **单卡产物纯引用化，`trigger` 归资产，维持每个产物 `id` 单一生效**：
   - 单卡 `Local.products` 仅保存引用与启停 `{ id, fromPack?, on: boolean }`，`trigger / text / label / role / shape` 全部回归卡片或写作包资产；不改动故事节点历史 `node.theater[id]` 存储结构。
   - 卡片自有产物（`card.products` 声明的 `id`）锁死结构与正文，选择器内同名包产物置灰提示「已由本卡定义」，不可覆盖；玩家包之间的同名 `id`（如派生包与基础包的 `inner / notes / options`）允许单抽并显式提示「将替换来自〈xxx〉的同名产物」，作为玩家层最高秩生效；一旦原包或原产物被删（含包检查点回退），立即清除该单抽引用，**绝不按裸 `id` 静默回退拿其他包正文冒充原包**。
4. **移除 `local` 检查点，服务端字段级原子写口隔离 `persona` 与 `tags`**：
   - 下线 `CheckpointKind` 中的 `"local"`（含新卡建锚移除与存量库锚点清理）。
   - 新增服务端装配专属写口 `PUT /cards/<id>/local/assembly`：仅读写 `mounts / switches / products / names` 四个装配字段（传空对象 `{}` 即为「重置本卡装配」），无条件保留数据库最新行上的 `persona`（含显式 `null`）与书架 `tags`，从根源上杜绝多端并发或重置误杀标签与人设。
5. **存量库在用旧稿无损抢救，单轨演进不留双轨分支**：
   - 对当前 `local` 工作行中存有实质手写内容（`extra` 本卡补充、本地自建产物、产物改写、`pov: "custom"` 文案）的卡片，在 SQLite 升级步中自动生成普通写作包「`〈卡名〉· 迁移补充包`」并追加在原卡 `mounts` 末尾（原 `extra` 与本地产物保持原生效状态；原 `pov: "custom"` 恢复继承档位并将旧句存为包内停用词条供玩家归档）。
   - 同步清洗存量 `pack` 工作行及其 `pack` 检查点 `blob` 中的 `pov: "custom"`；工作行早已删弃的历史 `local` 检查点快照直接随机制下线并通过 `gcSteps()` 回收，不额外制造未挂载残稿包。

---

## 一、目标数据模型与 Schema 契约（`packages/runtime`）

### 1.1 叙事开关档位 `Writing` 与 11 句文案字典 `SwitchSentences`

在 [`packages/runtime/src/fragment.ts`](../packages/runtime/src/fragment.ts) 与 [`packages/runtime/src/layer.ts`](../packages/runtime/src/layer.ts) 中拆分「档位选择」与「文案模板」：

```ts
// packages/runtime/src/fragment.ts
export const SWITCH_SENTENCE_KEYS = [
  "pov.first",
  "pov.second",
  "pov.third",
  "pov.none",
  "echo.true",
  "echo.false",
  "agency.strict",
  "agency.free",
  "verbosity.concise",
  "verbosity.medium",
  "verbosity.detailed",
] as const
export type SwitchSentenceKey = (typeof SWITCH_SENTENCE_KEYS)[number]

// 写作包的开关档位（移除 "custom" 与 povText）
export const Writing = Schema.Struct({
  pov: Schema.optionalKey(Schema.Literals(["first", "second", "third", "none"])),
  echo: Schema.optionalKey(Schema.Boolean),
  agency: Schema.optionalKey(Schema.Literals(["strict", "free"])),
  verbosity: Schema.optionalKey(Schema.Literals(["concise", "medium", "detailed"])),
  polish: Schema.optionalKey(Schema.Boolean), // 润色阶段总开关（仅 Pack 层使用）
})
export type Writing = typeof Writing.Type

const sentenceField = Schema.optionalKey(Schema.String)
export const SwitchSentences = Schema.Struct(
  Object.fromEntries(SWITCH_SENTENCE_KEYS.map((key) => [key, sentenceField])) as
    Record<SwitchSentenceKey, typeof sentenceField>,
)
export type SwitchSentences = typeof SwitchSentences.Type
```

- **唯一出厂基准常量 `DEFAULT_SWITCH_SENTENCES: Readonly<Record<SwitchSentenceKey, string>>`**（定义于 `layer.ts`）：
  - [`starter-pack.ts`](../packages/runtime/src/starter-pack.ts) `createStarterPack()` 直接写入 `switchSentences: { ...DEFAULT_SWITCH_SENTENCES }`；
  - `layer.ts` 仅在某键未被任何生效包与卡片覆盖时用其兜底（标记 `from: "harness"`）；
  - [`workshop.tsx`](../packages/client/src/workshop.tsx) 读取 `DEFAULT_SWITCH_SENTENCES[\`pov.${p}\`]` 作为 `card.povText` 的预填占位与判空回退基准，确保导出的卡片 `.yaml` 跨用户环境恒定。
- **`locked()` 文案归一化**：写作包入库解码时，对 `switchSentences` 过滤空白串（`v.trim() === ""` 的键视为未覆写并剥除；整表为空则剥除 `switchSentences` 键）。

### 1.2 写作包 `Layer` 与单卡 `Local` 类型分家（物理禁绝本地裸文本）

不再让 `Local` 继承 `Layer` 的全部资产字段，从 Schema 边界直接切断任何裸提示词落入 `Local` 的通路：

```ts
// packages/runtime/src/layer.ts

// 1. 写作包（User 资产单一事实源）
export const Layer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  switches: Schema.optionalKey(Writing),
  switchSentences: Schema.optionalKey(SwitchSentences),
  products: Schema.optionalKey(Schema.Array(ProductPatch)),
  entries: Schema.optionalKey(Schema.Array(PackEntry)),
  lexicon: Schema.optionalKey(Schema.Array(LexiconEntry)),
  snippets: Schema.optionalKey(Schema.Array(Snippet)),
  format: Schema.optionalKey(Schema.Array(Format)),
  names: Schema.optionalKey(Names),
})

// 2. 单卡装配切片（纯 ID 引用、四组叙事档位、非 user 代称绑定，零提示词正文）
export const LocalSwitches = Schema.Struct({
  pov: Schema.optionalKey(Schema.Literals(["first", "second", "third", "none"])),
  echo: Schema.optionalKey(Schema.Boolean),
  agency: Schema.optionalKey(Schema.Literals(["strict", "free"])),
  verbosity: Schema.optionalKey(Schema.Literals(["concise", "medium", "detailed"])),
})
export type LocalSwitches = typeof LocalSwitches.Type

export const LocalProductRef = Schema.Struct({
  id: Schema.String,
  fromPack: Schema.optionalKey(Schema.String), // 仅跨包单抽时携带原包 ID；下层已有产物的启停覆盖不带此键
  on: Schema.Boolean,
})
export type LocalProductRef = typeof LocalProductRef.Type

export const LocalAssembly = Schema.Struct({
  mounts: Schema.optionalKey(Schema.Array(Schema.String)),
  switches: Schema.optionalKey(LocalSwitches),
  products: Schema.optionalKey(Schema.Array(LocalProductRef)),
  names: Schema.optionalKey(Names),
})
export type LocalAssembly = typeof LocalAssembly.Type

// 3. 单卡完整存储行（装配切片 + 书架/故事元数据）
export const Local = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  card: Schema.String,
  ...LocalAssembly.fields,
  persona: Schema.optionalKey(Schema.NullOr(Schema.String)),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type Local = typeof Local.Type
```

### 1.3 `Resolved` 投影升级、透明 `shown()` 与僵尸字段清理

1. **移除 `#271` 遗留僵尸字段 `taken`**：
   - 删除 `Resolved.switches.taken`、客户端 [`switches.ts`](../packages/client/src/switches.ts) 的 `takenBy()` / `slotOfSwitch()`、[`writing.tsx`](../packages/client/src/writing.tsx) 的接管置灰徽章及 `locales` 中的 `writing.takenBy`。
2. **`Resolved.switches` 携带逐键文案与真实归属**：
   ```ts
   export interface CompiledSwitchLine {
     text: string    // 经 expand(rawText, names) 展开后的生效句（写作页预览直接读此值）
     rawText: string // 展开前的原始模板句（检视弹窗可同时核对占位符）
     from: From      // 真实文案提供方："card" | packId | "harness"（绝不为 "local"）
     path: string    // "povText" | `switchSentences.${SwitchSentenceKey}` | `harness.${SwitchSentenceKey}`
   }

   // Resolved.switches:
   switches: {
     value: Writing
     sentences: Readonly<Record<SwitchSentenceKey, { text: string; rawText: string; from: From; path: string }>>
     active: Partial<Record<"pov" | "echo" | "agency" | "verbosity", CompiledSwitchLine>>
     effectivePovLine?: string // 等价于 active.pov?.text，供 session.ts record 阶段继续读取
   }
   ```
3. **`shown(r: Resolved)` 掀开卡片黑盒**：
   - 移除 `bare()` 对 `from === "card"` 的 `frame`、`tail`、`products` 的 `text` 剥离（保留 `persona` 仅透传必要展示信息或按现有 `#275` 契约处理，仅继续省略顶层 `standing` 常驻设定大文本以控制 `GET /card` 响应体积）：
     ```ts
     export const shown = ({ standing: _, ...rest }: Resolved) => rest
     ```
   - 同步更新 [`serve.ts`](../packages/server/src/serve.ts) 顶部接口注释中关于卡片 `products` 裁剪的旧描述。

---

## 二、运行时双表正交决议与跨包产物合并（`packages/runtime/src/layer.ts`）

### 2.1 叙事开关：「档位表」与「文案表」正交决议

```mermaid
flowchart LR
  subgraph Values["1. 档位表决议 (Value Rank)"]
    V1["defaultPack.switches"] --> V2["card.pov"] --> V3["mountedPacks.switches"] --> V4["local.switches"]
  end
  subgraph Texts["2. 文案表决议 (Sentence Rank)"]
    T0["DEFAULT_SWITCH_SENTENCES (from: harness)"] --> T1["defaultPack.switchSentences"] --> T2["card.povText → 仅覆写 pov.${card.pov} (from: card)"] --> T3["mountedPacks.switchSentences"]
  end
  Values --> Lookup["3. 按生效档位查文案表 + pov==='none' 规则裁剪 + expand(names)"]
  Texts --> Lookup
  Lookup --> Out["<writing_switches> & Resolved.switches.active<br/>(SourceRef 恒指向文案提供方 card / pack / harness)"]
```

**关键不变量**：
- **《盐道》按档回切零特判**：`card.povText`（非空且 `card.pov !== undefined` 时）仅覆写文案表中的 `` `pov.${card.pov}` `` 槽位。当最终生效 `value.pov === card.pov`（且无更高秩挂载包显式覆写该档文案）时，自动命中卡句（`from: "card", path: "povText"`）；玩家在写作页切到其他档位时命中包句（`from: packId`）；切回或重置回 `card.pov` 时卡句无损归位。孤儿 `card.povText`（`card.pov === undefined`）不进入文案表。
- **`pov === "none"` 保护完好**：只要 `value.pov === "none"`，`active.echo`、`active.agency` 与 `persona` 一律不编译进 `frame`（`moot` 静默），`holes` 排除 `"user"`。
- **亲手拨档不夺文案归属**：玩家在 `local.switches` 拨动任一档位，改变的只是查询键；命中的 `<writing_switches>` `frame` 条目及其 `SourceRef` 始终指向写下这句话的 `pack`、`card` 或 `harness`。此断言只针对编译后的开关句。库人设保留 `kind: "persona"` 的跳转。`sourceKindFrom("harness")` 须返回 `"harness"`，以免出厂兜底句产生虚假的写作包链接。

### 2.2 衍生产物：单 ID 唯一、卡片锁死与跨包单抽决议

合并顺序维持 `defaultPack → card → mountedPacks → local.products`，严格执行以下四条规则：

1. **每个产物 `id` 最多产出一个生效 `Item<Product>`**：不修改下游 `record` 提取工具与 `node.theater[id]` 历史折叠模型。
2. **卡片自有产物锁死（`cardIds`）**：
   - `card.products` 中合法声明的产物记入 `cardIds`，其 `role / shape / text / label / trigger / fold / recall / when` 全归卡片锁定；
   - `defaultPack`、`mountedPacks` 与 `local.products` 对 `cardIds` 中的条目**仅允许覆盖布尔开关 `on`**，任何在包补丁中携带的 `text / label / trigger` 均不对 `cardIds` 生效（卡片自己撰写的正文的 `from` 恒为 `"card"`）。
3. **玩家包层合并（`defaultPack` 与 `mountedPacks`）**：
   - 非 `cardIds` 槽位沿用现有包间合并规则：完整声明（经 `locked()` 校验）建立或替换结构，局部补丁更新下层已有玩家产物的 `label / text / on / trigger`，纯启停补丁在无下层声明时忽略。
4. **`local.products` 两类纯引用的确定性决议**：
   - 先对 `local.products` 按 `id` 归一化（同一 `id` 若出现多条以最后一条为准）；
   - **分支 A · 纯启停覆盖 `{ id, on }`（`fromPack === undefined`）**：
     - 若当前 `stock` 中已有 `id`（来自 `card`、`mountedPacks` 或 `defaultPack`），仅更新 `{ ...was, on }`，保留原 `from` 与全部定义字段；
     - 若 `stock` 中不存在 `id`，静默忽略。
   - **分支 B · 跨包单抽引用 `{ id, fromPack, on }`（`fromPack !== undefined`）**：
     - 若 `cardIds.has(id)`：拒绝覆盖卡片自有产物，记入 `dropped`（`{ from: "local", kind: "product", id, why: "card already defines this product" }`）与 `omitted`，卡片原产物及其 `on` 保持原样；
     - 否则在存活包集合（`rows.packs` ∪ `rows.defaultPack`）中精确查找 `p.id === fromPack` 的写作包，并在其 `locked(pack).products` 中查找同 `id` 且具备非空白正文、在本节默认 `role / shape` 下可独立通过 `validate` 的产物声明：
       - **命中**：经 `tryStock({ role: "theater", shape: { kind: "text" }, ...target, on, from: fromPack }, fromPack)` 写入 `stock`（作为玩家层最高秩替换下层 `defaultPack` 或 `mountedPacks` 的同名槽位，来源如实记为 `fromPack`）；
       - **未命中（原包已删、或原包已删该产物 / 退化为无正文补丁）**：**严禁按裸 `id` 回退去其他包查找**，直接忽略该悬空单抽引用（并可记入 `omitted`），**同时保持 `stock` 中下层可能已有的同名产物（如挂载包 `B` 的 `inner`）原有的正文、`from: "B"` 与 `B` 自身的 `on` 状态丝毫不变**。

---

卡片也可只提供补丁。卡片声明独立成立，或在默认包之上成功合并时，该 ID 才进入锁定集合。选择器使用实际锁定的 ID。卡片只改启停且沿用包正文时，检视仍指向提供正文的包。§5.1 的卡片用例取卡片自带完整正文，部分补丁交由 resolver 测试覆盖。

## 三、服务端原子写口、全路径级联清理与 SQLite 迁移（`packages/server`）

### 3.1 `PUT /cards/<id>/local/assembly`：物理隔离写作装配与 `persona / tags`

在 [`packages/server/src/library.ts`](../packages/server/src/library.ts) 与 [`packages/server/src/serve.ts`](../packages/server/src/serve.ts) 中新增装配专属写接口（同时保留 `GET /cards/<id>/local` 与供书架标签/默认人设使用的 `PUT /cards/<id>/local`）：

- **路由**：`PUT /cards/<id>/local/assembly`
  - 若 `card` 不在书架（且非内置自由聊天卡允许范围，与现有 `/local` 对齐）返回 `404`；请求体按 `LocalAssembly` 解码失败返回 `400`；
  - 服务端读取当前最新 `cur = data.locals.get(card)`，**原样保留 `cur?.persona`（含显式 `null`）与 `cur?.tags`**，仅用本次解码并剥除空集合后的 `{ mounts, switches, products, names }` 替换装配部分；
  - **空行自动回收**：若合并后 `mounts / switches / products / names / tags` 全空且 `persona === undefined`，调用 `data.locals.del(card)` 删除空物理行；否则写入 `data.locals.put(next)`；
  - 在同一写事务中读取最新行和包声明，过滤已删除的挂载与失效的显式引用，并整条移除失效引用及其 `on`。删包后迟到的装配请求也经过此检查。响应返回提交后的 `Local`。
  - 书架的 `PUT /cards/<id>/local` 仅写 `tags / persona`，在事务中保留最新装配。同步更新 `wire.ts`、`side.tsx`、`dialogs.tsx` 的调用。两个装配 PUT 之间按提交顺序整片替换。
- **「重置本卡装配」**：客户端直接调用 `PUT /cards/<id>/local/assembly` 发送 `{}`。即使另一台设备刚将本卡人设设为「明确不用」（`persona: null`）或刚修改了书架分类 `tags`，旧页面点重置或拨动开关也绝不会覆盖它们。

### 3.2 跨包引用的全路径级联清理（封堵包检查点回退漏口）

在 [`packages/server/src/library.ts`](../packages/server/src/library.ts) 中抽取统一清理过程 `prunePackReferences()`：

```ts
// 计算当前所有存活包各自提供的独立产物集合 Map<packId, Set<productId>>
// 遍历所有 local 行：
// 1. l.mounts 过滤掉已不存在的 packId；
// 2. l.products 过滤掉满足 `p.fromPack !== undefined && !validPackProducts.get(p.fromPack)?.has(p.id)` 的悬空单抽项；
// 3. 若清理后整行变为空壳（无任何装配字段、无 tags 且 persona === undefined），执行 data.locals.del(l.card)，否则写回。
```

包变更和引用清理须在同一 SQLite 写事务中提交，Bun 和移动端 SQLite 桥遵守同一边界。选择器、装配写口、清理及运行时均按 §2.2 的独立声明规则判定。三个入口都参与清理。
1. `packs.put(value)`（包内删除某产物，或将其改写为不含正文的纯补丁）；
2. `packs.del(id)`（整包删除）；
3. **`checkpoints` `revert` 的 `case "pack"`**（[`library.ts`](../packages/server/src/library.ts#L410-L412) 回退 `data.packs.put(decodeLayer(value))` 之后立即调用 `prunePackReferences()`，防止检查点回退导致产物消失后 `local` 残留悬空 `fromPack` 引用）。

### 3.3 下线 `local` 检查点机制

1. [`packages/runtime/src/storage.ts`](../packages/runtime/src/storage.ts)：
   - `CheckpointKind` 收窄为 `Schema.Literals(["hat", "pack", "card", "persona"])`；
   - `CheckpointConflict` 移除仅由 `local` 使用的 `reason: "missing-references"` 分支；移除无引用的 `EMPTY_OVERLAY_JSON` / `EMPTY_OVERLAY_HASH`。
2. [`packages/server/src/checkpoint.ts`](../packages/server/src/checkpoint.ts) & [`library.ts`](../packages/server/src/library.ts) & [`sqlite.ts`](../packages/server/src/sqlite.ts) & [`sqlite-checkpoints.ts`](../packages/server/src/sqlite-checkpoints.ts)：
   - 删除 `layerDelta`、`restoreLayerDelta`、`checkpointValue` 中的 `"local"` 分支与 `library.ts` `applyCheckpoint` 中的 `case "local"`；
   - 删除 [`sqlite.ts`](../packages/server/src/sqlite.ts#L598-L599) 新卡落架时 `anchorSteps("local", card.id, ...)` 的建锚逻辑，简化 `removeAsset` 中针对 `kind='local'` 的删除 SQL；
   - **历史升级步自包含保护**：[`sqlite-checkpoints.ts`](../packages/server/src/sqlite-checkpoints.ts)（`v9 → v10` `migrateCheckpoints`）与 [`sqlite-entries.ts`](../packages/server/src/sqlite-entries.ts)（`v11 → v12`、`v12 → v13`）内部对旧数据的中间态哈希计算保持自包含局部函数，保留当时的 `local` 与 `pack` 投影（包括旧包的 `custom`），避免提前套用 v14 解码器，确保 `v9.sql` 等老库可从任意历史版本无错跨步升级至最新 `v14`。

### 3.4 SQLite 一步确定性迁移（`v13 → v14`：`migrateWritingStand(db)`）

在 [`packages/server/src/sqlite.ts`](../packages/server/src/sqlite.ts) `steps` 末尾追加迁移函数 `migrateWritingStand(db)`：

1. **补齐默认基础包文案 & 清洗全部 `pack` 工作行及其 `checkpoint`（`kind = 'pack'`）快照**：
   - 对库内 `pack` 工作行及 `checkpoint` 表中 `kind = 'pack'` 关联的 `blob.body` 执行同一纯转换：
     - 若该包为未覆写开关文案的默认 `starter` 包（无 `switchSentences`），可按需保持继承或补齐出厂 `DEFAULT_SWITCH_SENTENCES`（因底层有 `DEFAULT_SWITCH_SENTENCES` 基底，旧包缺省 `switchSentences` 语义等价于「全部继承出厂默认」，无需强塞冗余字段；新建或点「加载基础包」时带齐 11 句供用户直观浏览编辑）；
     - 若存在旧 `switches.pov === "custom"`：删除 `switches.pov`；若同时存在非空 `switches.povText`，将其转为一条停用常驻词条 `{ id: unique("custom-pov"), title: "自定义视角（迁移备份）", text: povText.trim(), enabled: false, activation: "always", access: { model: true, player: false }, residency: "window" }` 追加进该包的 `entries`；
     - 若 `switches.pov` 为合法四档（`first | second | third | none`）且同时残留非空 `switches.povText`：迁入该包的 `switchSentences["pov." + switches.pov]`，随后删除 `switches.povText`；
     - 若清理后 `switches` 为空对象则删除 `switches` 键。工作行与已固定的包正文分别转换。为新快照写入内容寻址的 blob 并重指锚点，保留原固定时间，旧 blob 交给 `gcSteps()` 判定。
2. **抢救存量 `local` 工作行中的用户手写资产**：
   - 遍历 `local` 表每行：检测是否存在以下任一实质手写内容：
     - `entries` 中存在非空词条（如原「本卡补充」`id: "extra"`）；
     - `switches?.povText` 非空（缺档位时也作为停用词条归档，旧包工作行与快照同理）；
     - 存在旧 Schema 支持的 `lexicon / snippets / format` 内容或显式 `switches.polish`，将这些值移到该卡的迁移包；
     - `products` 中存在带非空 `text`、`label` 或 `trigger` 的本地自建产物或改写补丁。
   - **仅当存在上述实质旧稿时**（纯开关、纯挂载、纯代称或纯布尔启停的卡**不生成迁移包**）：
     - 读取对应卡片标题 `<卡名>`（若卡片已不在架上则回退 `card` ID），以 `migrated-<card>` 为基名生成未占用且合法的包 ID 与不重名包名 `uniqueHatName(existingPacks, "<卡名> · 迁移补充包")`；
     - 将原 `local.entries` 非空项原样迁入迁移包 `entries`（原 `extra` 保持启用、`at: "tail"` 继续生效）；
     - 将原 `local.switches` 中的非空 `povText`：若原 `pov` 为合法四档则迁入迁移包 `switchSentences["pov." + pov]`（继续生效）；若原 `pov === "custom"`（无法反推用户微调前的语义档位），则恢复 `local.switches` 的下层继承档位（删掉 `local.switches.pov`），并将 `povText` 作为 `enabled: false` 的停用词条存入迁移包 `entries`，供用户手动归入合适档位；
     - 将原 `local.products` 中本地自建产物或针对玩家包的改写补丁迁入迁移包 `products`（若某补丁针对该卡自有 `card.products` 改写了 `text`，将其重命名为不冲突的新 ID `migrated-<id>` 作为停用小剧场保存在迁移包中，避免被卡片锁死规则丢弃）；
     - 写入 `pack` 表并为该迁移包建立标准初始 `pack` 检查点锚点，同时将该迁移包 ID 追加至本卡 `local.mounts` 末尾（排在原有挂载之后，保持最高玩家包秩）。
   - **收敛 `local` 行**：剥除 `entries / lexicon / snippets / format / switches.povText` 与非法 `pov: "custom"`，`products` 仅保留 `{ id, on }`；空壳行直接删除。
3. **移除 `local` 检查点并执行垃圾回收**：
   - 执行 `delete from checkpoint where kind = 'local'`，随后执行 `gcSteps()` 清理孤儿 `blob`。

---

## 四、全前端跨页面解耦与看台交互设计（`packages/client`）

### 4.1 设置 → 写作包：新增独立「叙事开关」Tab 与子级深链（`packs.tsx`、`pack.ts`、`settings-navigation.ts`）

1. **五栏 Tab 结构（[`packs.tsx`](../packages/client/src/packs.tsx)）**：
   - `PACK_TABS`: `提示词 (prompts) | 叙事开关 (switches) | 润色禁词 (lexicon) | 小剧场 (products) | 快捷输入 (inputs)`。
2. **「叙事开关」Tab 交互（`SwitchesTab`）**：
   - 按 `视角 (pov) / 转述 (echo) / 主导 (agency) / 篇幅 (verbosity)` 四组卡片纵向或双列排布；
   - 每组卡片头部为「**本包默认档位**」分段控件：首项固定为 **「跟随下层」**（对应 `pack.switches?.[key] === undefined`），右侧为各语义档位胶囊；
   - 每组下方列出该组各档对应的提示词多行输入框（共 4 + 2 + 2 + 3 = 11 框）：
     - 未覆写时框内为空，`placeholder` 清晰显示 `DEFAULT_SWITCH_SENTENCES[sentenceKey]`；
     - 已覆写时显示覆写文本，并在该档标签旁展示轻量「已自定义 · 恢复默认」按钮（点击删除 `pack.switchSentences[sentenceKey]`）；
     - 保存机制直接复用 `savePack`（切档即时保存，文本框 `onChange` / 失焦保存，与 `LexiconTab`、`InputsTab` 完全一致，零额外异步草稿状态机）。
3. **`packHoles` 补扫与子级导航深链**：
   - [`pack.ts`](../packages/client/src/pack.ts) `packHoles(p)` 将 `Object.values(p.switchSentences ?? {})` 纳入代称占位符扫描；
   - [`settings-navigation.ts`](../packages/client/src/settings-navigation.ts) 扩展 `openSettings("packs", packId, target?: { tab?: PackTab; itemId?: string })`（通过轻量信号传递一次性跳转意图），使从写作页或 Prompt Tree 点击某句开关文案或某个产物跳转过来时，自动切到对应的 `switches` 或 `products` Tab 并聚焦/高亮目标条目。

### 4.2 单卡「写作页」重构：居中单栏看台、热区分离与跨包选择器（`writing.tsx`、`writing.css`）

1. **删除本地裸数据模块**：
   - 删除 [`packages/client/src/requirements.ts`](../packages/client/src/requirements.ts)（`EXTRA`、`extraOf`、`withExtra`）；
   - 从 [`pack.ts`](../packages/client/src/pack.ts) 移除仅供旧写作页局部改词使用的 `withoutProductText`（保留写作包 `ProductsTab` 所需的 `editedProduct` 等函数）。
2. **居中单栏流式版面（替代原左窄右宽 `.wleft / .wright` 双栏）**：
   - **顶栏（`.whead`）**：返回按钮、标题与卡名标签、右侧轻量 **「重置本卡装配」** 按钮（仅当 `hasLocalAssembly(loc)` 为真时显示，点击调用 `resetLocalAssembly(cardId)` 即 `PUT /cards/<id>/local/assembly {}`）+ Prompt Tree 预览按钮；移除 `<CheckpointControl kind="local" />`。
   - **第一区 · 本卡装配条**：
     - 「写作包」挂载胶囊列（保持默认包星标态与右侧 `管理 →`）；
     - 「本卡代称」填洞胶囊列（仅当 `nameKeys().length > 0` 时渲染）。
   - **第二区 · 叙事开关（2×2 拨盘，切档与检视热区严格分离）**：
     - 上半部：开关名称 + 语义档位胶囊组（点击胶囊调用 `putLocalAssembly` 切换或取消本卡档位；当 `effSw()?.pov === "none"` 时，`echo` 与 `agency` 整卡置灰；彻底移除「自定义」按钮与原地 `textarea`）；
     - 下半部：**独立的只读提示词预览条**（`<button type="button" class="sw-preview-btn">`，展示 `layer.switches.active[key]?.text` 展开后正文及来源短签，如 `基础写作包` / `卡片`）：点击打开「**提示词只读检视 Modal**」，绝不改动本卡开关配置。
   - **第三区 · 衍生产物（双列透明网格 + 跨包引用选择器）**：
     - 标题栏显示 `{lit()} / {products().length}` 计数与右上角 **「+ 添加产物」** 按钮；
     - 每张产物卡片：
       - 右上角为独立的 `<Switch>`（点击切换 `{ id, ...(fromPack && { fromPack }), on: !p.on }`）；
       - 卡片主按钮区（标题 + 类型标签 + 触发时机标签 + 来源标签 + 2 行真实提示词正文预览 `p.text`）：点击打开「**提示词只读检视 Modal**」。
3. **两类 Modal 交互**：
   - **Modal A · 提示词只读检视弹窗（开关与产物共用）**：
     - 完整只读展示当前生效提示词正文（若含已展开代称且与 `rawText` 不同，可辅助展示原始模板）、资产类型/触发方式、来源标识（`来自写作包〈xxx〉` / `来自卡片《xxx》` / `内置默认`）；
     - 若该产物是本卡通过 `fromPack` 跨包单抽引入的，底部提供「从本卡移除引用」按钮；
     - 底部右侧根据 **§4.3 统一可达性判定** 决定是否渲染 **「去写作包编辑 →」** 或 **「去制卡工坊编辑 →」** 按钮（不可达来源如 `card.products` 或 `harness` 仅展示来源说明与「关闭」按钮）。
   - **Modal B ·「从写作包添加产物」选择器弹窗**：
     - 遍历用户所有写作包 `allPacks()`，按包分组列出其中通过 §2.2 同一独立声明校验的产物；
     - 每行展示产物名、类型标签（纪要 / 输入建议 / 小剧场 · 按需或每轮）、1 行提示词摘要，以及明确的状态/冲突提示：
       - 若 运行时的卡片锁定集合已含同名 `id`：行置灰禁用，右侧标注 `已由本卡定义`；
       - 若该包当前已整包挂载（或为生效默认包且未被上层同 ID 覆盖）：标注 `已随包生效`；
       - 若已被本卡通过 `fromPack === pack.id` 单抽：显示已勾选（点击可取消单抽引用）；
       - 若下层默认包或其他已挂载包存在同名 `id`（如 `inner`）：允许点选添加，副标题提示 `将替换来自〈原包名〉的同名产物`；点选后写入 `{ id: p.id, fromPack: pack.id, on: true }`。

### 4.3 写作页与 Prompt Tree 共用的来源跳转判定（`prompt-tree-state.ts`）

升级 [`packages/client/src/prompt-tree-state.ts`](../packages/client/src/prompt-tree-state.ts) 中的 `sourceDestination(source, ctx)` 并供 `writing.tsx` 检视弹窗直接复用：

| `source.kind` | `source.path` | 判定结果 `SourceDestination` | 落点行为 |
| :--- | :--- | :--- | :--- |
| `"pack"` | `"entries.*"` | `{ ok: true, target: { kind: "pack", packId, tab: "prompts", itemId } }` | 打开设置 → 写作包 → `prompts` Tab |
| `"pack"` | `"switchSentences.*"` | `{ ok: true, target: { kind: "pack", packId, tab: "switches", itemId } }` | 打开设置 → 写作包 → `switches` Tab |
| `"pack"` | `"products.*"` | `{ ok: true, target: { kind: "pack", packId, tab: "products", itemId } }` | 打开设置 → 写作包 → `products` Tab |
| `"pack"` | `"lexicon.*"` | `{ ok: true, target: { kind: "pack", packId, tab: "lexicon" } }` | 打开设置 → 写作包 → `lexicon` Tab |
| `"card"`（非自由聊天卡） | `"povText"` / `"persona.*"` | `{ ok: true, target: { kind: "workshop", cardId, tab: "card" } }` | 打开制卡工坊 → Tab 1「卡面与开场」 |
| `"card"`（非自由聊天卡） | `"lore.*"` / `"fiction.*"` | `{ ok: true, target: { kind: "workshop", cardId, tab: "prompts" } }` | 打开制卡工坊 → Tab 2「提示词」 |
| `"card"` | `"products.*"` | `{ ok: false, reason: "cardProductReadonly" }` | **只读展示「来自卡片《xxx》」，不跳工坊** |
| `"harness"` | 任意 | `{ ok: false, reason: "builtIn" }` | 只读展示内置基准说明 |

*(注：移除或降级原 `case "local"` 跳 `writing` 分支——重构后运行期不再产出任何 `kind === "local"` 的提示词 `SourceRef`。)*

### 4.4 侧边栏、移动端抽屉与制卡工坊收尾对齐

- [`switches.ts`](../packages/client/src/switches.ts)（服务 [`side.tsx`](../packages/client/src/side.tsx) 与 [`play-sheet.tsx`](../packages/client/src/play-sheet.tsx)）：
  - `chosen(w)` 移除 `pov === "custom"` 分支与 `extra` 参数（及 `switches.povCustom`、`switches.cardExtra` 词条）；
  - `writingLine(view, locals, card)` 直接读取生效 `view.layer.switches.value`（无 `view` 时读 `loc?.switches`），移除已失效的 `takenBy` 过滤与 `loc.entries` 检测。
- [`workshop.tsx`](../packages/client/src/workshop.tsx)：
  - 将 `SWITCH_SENTENCES[\`switch.pov.${p}\`]` 替换为 `DEFAULT_SWITCH_SENTENCES[\`pov.${p}\`]`；
  - 支持接收来自写作页 / Prompt Tree 的初始 Tab 请求（`card` vs `prompts`）。

---

## 五、形式化验证契约（EveryState TLA+）与分步验收清单

### 5.1 TLA+ 模型检验范围：`packages/runtime/spec/CrossPackProduct.tla`

接入 `vp run verify:spec`（[`tools/verify-spec.ts`](../tools/verify-spec.ts)），专门锚定**跨包单抽产物引用、同名 ID 竞争、多入口包变更（含包检查点回退）与服务端原子重置**的交错状态空间：

- **有界模型常量（Bounds）**：
  - 2 个写作包 `Packs = {"A", "B"}`（均可持有同名产物 `inner`，各自拥有工作态与检查点锚点态以建模 `RevertPackCheckpoint`），1 张卡片 `Card`（可选是否自带锁死 `cardHasInner`），本卡 `Local`（含 `mounts`、单抽引用 `localPick: "none" | ("A" | "B")`、纯开关 `localOn`、以及非装配元数据 `personaPick` / `hasTags`）。
- **交错动作集（`Next`）**：
  1. `CreateOrEditPackProduct(p, hasInner, defOn)`：对应 `packs.put`（含增删 `inner`）+ 触发 `prunePackReferences`；
  2. `PinPackCheckpoint(p)` / `RevertPackCheckpoint(p)`：对应 `checkpoints` `pin` / `revert`（验证回退路径同样触发 `prunePackReferences`，若漏调则在 `*Broken.cfg` 中暴露反例）；
  3. `DeletePack(p)`：对应 `packs.del(p)` + 触发 `prunePackReferences`；
  4. `ToggleDefaultPack(p)`：切换星标默认包；
  5. `ToggleMount(p)`：在本卡挂载/卸载包 `p`；
  6. `PickCrossPackProduct(p, on)` / `DropCrossPackProduct` / `FlipProductOn(on)`：对应写作页单抽、移除单抽与启停切换；
  7. `ToggleCardDefinesInner(b)`：卡片自身是否声明锁死 `inner`；
  8. `SetShelfMeta(persona, tags)` & `ResetLocalAssembly`：并发交错修改 `persona / tags` 与执行 `PUT /cards/<id>/local/assembly {}`。
- **核心安全不变量（`INVARIANTS`）**：
  - `TypeOK`：所有状态变量位于合法有限域内；
  - `NoCrossPackMasquerade`（反张冠李戴核心承诺）：任意可达状态下，若本卡生效产物 `effFrom = p`，则包 `p` 当前必定存活且工作行中真实持有完整的 `inner` 声明；特别地，经历「单抽 `A` → 挂载同名 `B` → 通过编辑、删包或检查点回退使 `A` 的原件消失」后，绝不允许把 `B` 的正文标为 `A`，也绝不允许用已失效的 `A` 单抽 `on` 状态篡改 `B` 自身的默认启停；
  - `CardProductImmutable`：当 `cardHasInner = TRUE` 时，无论包 `A / B` 如何挂载或单抽，生效产物正文归属恒为 `"card"`；
  - `NoDanglingLocalRefs`：`local.mounts` 与 `local.products.fromPack` 中绝不残留已删除包或已失去该产物的包引用；
  - `ResetPreservesShelfMeta`：执行 `ResetLocalAssembly` 的任意步前后，`personaPick` 与 `hasTags` 严格恒等不变。
- **变异反例配置（`CrossPackProductBroken.cfg`）**：
  - 通过布尔常量开关（如 `FallbackToBareIdOnMissingPack = TRUE` 或 `PruneOnCheckpointRevert = FALSE`）验证模型检验器以 `exit 12` 精准抓出「单抽 A → 挂载 B → 回退/删除 A 原件 → 串台或残留幽灵开关」的最短反例轨迹。
  - EveryState 0.4.1 以 `-workers auto` 检查正常配置，遍历 **86,400 个可达状态**，生成 2,059,441 个状态，深度 11，本机一次运行用时 0.99 秒，五条不变量全部通过。
  - 仓内变异仅关闭回退时的清理，退出码 12，命中 `NoDanglingLocalRefs`。最短反例含四次操作：新建空包 A（初始锚点为空）→ 添加 `inner` → 本卡单抽 A 的 `inner` → 回退 A。此时 A 仍在，工作行已经没有 `inner`，本卡仍指向 A。
  - 模型把包变更及清理视为一次提交，按提交顺序交错书架与装配写入。历史产物、其他装配字段及真实存储事务由 §5.2 的实现测试覆盖。

### 5.2 分步实施与确定性验收清单

#### PR 1 · Runtime / Server 单轨模型、双表开关决议、原子装配写口、TLA+ Spec 与 SQLite 迁移

- **改动范围**：
  - `packages/runtime/src/{fragment,layer,starter-pack,storage,session,preview}.ts`
  - `packages/runtime/spec/CrossPackProduct.{tla,cfg}` + `CrossPackProductBroken.cfg`
  - `packages/server/src/{library,serve,checkpoint,sqlite,sqlite-checkpoints,sqlite-entries}.ts`
  - `packages/runtime/test/*`、`packages/server/test/*`
- **硬性验收项**：
  - [x] `vp run verify:spec` 全绿：`CrossPackProduct.tla` 0 违规通过，`CrossPackProductBroken.cfg` 稳定触发 `exit 12` 反例；
  - [x] 《盐道》（`pov: "none", povText: "全知第三人称..."`）：默认命中卡句（`from: "card"`）→ `local.switches.pov = "first"` 命中包句（`from: "starter"`）→ 清空或切回 `"none"` 重新命中卡句；玩家手选任何档位时，`sources.frame` 中对应开关项 `from` 恒为写下该句的 `card / pack / harness`，绝不为 `"local"`；
  - [x] `pov === "none"` 时，无论写作包 `switchSentences` 如何改写文案，`persona`、`echo`、`agency` 均不进入请求，`holes` 不含 `"user"`，`record` 阶段元指令过滤与 `effectivePovLine` 展开正常；
  - [x] `shown(resolved)` 保留 `from === "card"` 的 `products[].text` 与 `frame[].text`；卡片自有 `products` 正文与 `trigger` 不可被包或 `local` 覆盖；
  - [x] 跨包单抽 `{ id: "inner", fromPack: "A", on: true }` 在未挂载 `A` 时正常解析；删除 `A`、编辑 `A` 删掉 `inner`、或通过 `POST /checkpoints/pack/A` 回退使 `inner` 消失时，`local` 上的该条 `fromPack` 引用均被同步清除，已挂载的同名包 `B` 维持 `B` 自身的正文、`from: "B"` 与 `B.on`；
  - [x] 并发回归测试：先写入 `persona: null` 与 `tags: ["喜爱"]`，再调用 `PUT /cards/<id>/local/assembly {}`（重置）或更新 `switches`，返回的 `local` 中 `persona === null` 且 `tags` 完好无损。反向提交旧书架行时，清空的装配保持为空。删包或回退后重放旧装配时，失效的引用及其启停位均不落盘。`CheckpointKind` 已彻底移除 `"local"`；
  - [x] SQLite 迁移回归（含 `v9.sql` 全链路升级 + `v13` 含 `extra` / 本地产物 / `pov: "custom"` / 旧 `pack` `custom` 检查点的专项夹具）：在用旧稿准确迁入已挂载的「`〈卡名〉· 迁移补充包`」，包检查点回退不抛解码错误，`checkpoint` 表中 `kind = 'local'` 清零且孤儿 `blob` 回收干净。

#### PR 2 · Client 写作包「叙事开关」Tab、单栏只读写作看台与统一溯源跳转

- **改动范围**：
  - `packages/client/src/{packs,pack,settings-navigation,writing,writing.css,switches,side,play-sheet,workshop,pages,prompt-tree,prompt-tree-state,wire}.ts(x)`
  - 删除 `packages/client/src/requirements.ts`
  - `packages/client/src/locales/{zh-CN,en}.ts`、`GLOSSARY.md`
  - `packages/client/test/*`
- **硬性验收项**：
  - [x] 设置 → 写作包新增「叙事开关」Tab：可独立设置每组默认档位（含「跟随下层」）与 11 句文案（支持单句恢复默认），文案中的 `{{hole}}` 实时出现在包顶部代称栏；
  - [x] 单卡写作页收敛为居中单栏只读看台：无「本卡补充」文本框、无「自定义」视角按钮、无 `<CheckpointControl kind="local" />`；顶栏「重置本卡装配」一键清空装配且不伤标签/人设；
  - [x] 写作页点击开关胶囊仅切档、点击下方预览句仅打开只读检视弹窗；点击「+ 添加产物」打开跨包产物引用选择器（准确展示卡片同名禁用、已随包生效、替换同名槽位提示）；
  - [x] 浏览器端到端验证（`vp run verify:ui`）：从写作页与 Prompt Tree 点击检视开关或产物正文 → 包来源精准落到对应包的 `switches` / `products` Tab，`card.povText` 落到工坊「卡面与开场」，`card.products` 只读展示来源卡名且无死链按钮 → 返回原卡状态一致；
  - [x] 全仓 `vp check`、`vp run verify`（含 `x18n check` 零未用/缺失词条、`mdlint` 零格式错误）与 `packages/client` `vp run verify:ui`（无障碍名称与 Solid 2.0 诊断零告警）全绿。
