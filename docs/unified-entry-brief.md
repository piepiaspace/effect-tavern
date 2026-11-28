# 提示词权限精简、Entry 同构统一与工坊收敛 · SDD 定稿契约（#271）

2026-11-28。对应 [Issue #271](https://github.com/piepiaspace/effect-tavern/issues/271)（承接 [#268](https://github.com/piepiaspace/effect-tavern/issues/268)，外围 CLI 与 Skill 配套见 [#270](https://github.com/piepiaspace/effect-tavern/issues/270)）。本文经前后端交叉评审收敛定稿，作为 #271 的直接实施与验收契约。

---

## 0. 已拍板的核心原则与方法论边界

1. **单轨演进，拒绝运行时新旧双轨兼容**：
   - 运行时与前端代码**只认唯一一套新数据模型**，绝不在 `layer.ts`、`session.ts`、`sqlite.ts` 读取路径或前端投影中长期背负“旧 `frame` / 旧 `fragments` / 旧 `input: "note"` 兼容分支”。
   - 仓库内的 8 张卡片 YAML（`packages/runtime/test/cards/*`、`samples/*`、`skills/card-author/examples/*`）与 [`starter-pack.ts`](../packages/runtime/src/starter-pack.ts) **直接一步到位改写为新格式**。
   - 存量 SQLite 数据库仅在 [`sqlite.ts`](../packages/server/src/sqlite.ts) `steps` 中做**一次性确定性机械数据搬运**（同步搬运 `card / pack / local` 工作行及其对应的 `checkpoint` + `blob` 快照，保留 `v9.sql` 夹具验证真实升级路径）。
2. **三次减法换一套彻底同构的模型**：
   - **砍掉通用提示词槽位权限代数**：废除 `SLOTS` 碰撞与 `Fragment.mode`（`yield | override | both | mute`）四态策略矩阵，跨层提示词一律回归「**天然并存 + 各自 `enabled` 布尔开关**」；自动退让严格收缩到 `persona` 与 `switches`（`pov` / `verbosity`）两处结构化锚点。
   - **拉齐卡片与写作包的 `Entry` 原语**：两边共享同一套提示词主干（`id, title?, summary?, enabled?, at?, sections?, ...ContextPolicy`），卡片仅保留可选的 `layers / unlock / offer` 剧情锁扩展；前端制卡工坊拆为「卡面与开场 + 提示词」双页，与写作包直接共用同一个提示词工作台。
   - **撕掉传统酒馆防御补丁，收敛双坐标**：移除 `switch.pov.none` 中预判用户输入形态的防御禁令，废除 `Card.input: "act" | "note"` 二元锁死与 2×2 四象限模板；日常创作输入统一走 `input.text` 留存上下文，`note` 回归任何卡按需手点的单轮临时场外附言。

---

## 一、目标数据模型与存储契约（Single-Track Schema）

### 1.1 共享 `Entry` 原语：写作包 `PackEntry` 与卡片 `LoreEntry`

定义共享分节与公共提示词主干（位于 `packages/runtime/src/lore.ts` / `layer.ts` / `card.ts`）：

```ts
export const EntrySection = Schema.Struct({
  id: Schema.String,
  title: Schema.optionalKey(Schema.String),
  text: Schema.String,
})

const BaseEntryFields = {
  id: Schema.String,
  title: Schema.optionalKey(Schema.String),                  // 显式标题；缺省回退首句 hook() 或短 id
  summary: Schema.optionalKey(Schema.String),                // 目录线索；按需项缺省回退正文首句 hook()
  enabled: Schema.optionalKey(Schema.Boolean),               // 备选启停开关（缺省 true）
  at: Schema.optionalKey(Schema.Literals(["head", "tail"])), // 仅无分节、无锁的 always 常驻项可用 tail
  sections: Schema.optionalKey(Schema.Array(EntrySection)),  // 0..8 个按需下钻子分节
  ...ContextPolicy.fields,                                   // activation ("always" | "on_demand"), access, residency
}
```

两侧的具体 Schema 边界：

| 维度 | 玩家层 `PackEntry`（`Pack` / `Local`） | 卡片层 `LoreEntry`（`Card.lore`） |
| :--- | :--- | :--- |
| **正文字段** | `text: Schema.String`（单层） | 单层写 **`text: Schema.String`**（与写作包字面 100% 一致），多层递进写 **`layers: Schema.Array(Schema.String)`**（两者择一；运行时将单层 `text` 视为深度 1 的 `layers: [text]`，保住资源 ID `card:<id>` 与既有 `revision({ text, depth })` 哈希） |
| **状态门控（Card 特权）** | 无（[`locked()`](../packages/runtime/src/layer.ts) 剥除一切条件与多层字段） | **`unlock?: Cond \| Cond[]`**（缺省等价于恒真 `{ all: [] }`）、**`offer?: Cond`**（缺省等价于不开窗 `{ any: [] }`） |
| **`access.player` 缺省值** | 按需词条缺省 **`true`**（允许玩家 `/` 手动调用） | 按需词条缺省 **`false`**（防止未揭示卡片秘密泄漏进玩家 `/` 菜单；由 [`context.ts`](../packages/runtime/src/context.ts) `policy(source, entry)` 统一裁决） |
| **跨层身份与关系** | `pack:<packId>/<id>`（单卡本地为 `pack:local/<id>`），天然并存 | `card:<id>`，天然并存（零跨层 ID 覆盖、零槽位抢占） |

### 1.2 玩家层 `Layer`（`Pack` / `Local`）：彻底移除 `fragments`

```ts
export const Layer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  switches: Schema.optionalKey(Writing),
  products: Schema.optionalKey(Schema.Array(ProductPatch)),
  entries: Schema.optionalKey(Schema.Array(PackEntry)), // 唯一提示词数组（含 always head/tail、auto、manual）
  lexicon: Schema.optionalKey(Schema.Array(LexiconEntry)),
  snippets: Schema.optionalKey(Schema.Array(Snippet)),
  format: Schema.optionalKey(Schema.Array(Format)),
  names: Schema.optionalKey(Names),
})
```

- 移除 `Layer.fragments` 与 `Fragment.mode`（`yield | override | both | mute`）及 `SLOTS` 常量表；
- [`starter-pack.ts`](../packages/runtime/src/starter-pack.ts) 中的「语言」与「心声记号」直接声明为 `entries` 中的 `activation: "always"` 常驻项；
- 单卡 `Local` 的「本卡补充」（原 `id: "extra", at: "tail"` fragment）直接作为 `Local.entries` 中 `id: "extra", activation: "always", at: "tail"` 的常驻末尾项读写。

### 1.3 卡片 `Card`：移除 `frame` 与 `input`，提纯顶层 `persona` 与 `pov`

```ts
export const CardPov = Schema.Literals(["first", "second", "third", "none"])

// Card 顶层新增两个结构化可选字段，移除 frame 与 input：
persona: Schema.optionalKey(Schema.String), // 卡片自带的默认玩家角色描述（扮演模式下玩家未手选人设时生效）
pov: Schema.optionalKey(CardPov),           // 卡片默认叙事视角；小说/沙盒卡声明为 "none"（自由叙事 / 编剧视角）
fiction: Schema.Array(Fragment),            // 仅 narrate 阶段可见的叙事设定、示例对话（role）与状态分段（when）
lore: Schema.Array(LoreEntry),              // 与写作包同构的提示词与渐进知识条目（常驻 always / 按需 / 手动 / 多层锁）
```

- **仓库 8 张卡片直接对齐**：
  - 原 `frame.persona` → 提至顶层 `card.persona`；
  - 原 `yandao.yaml` 的 `input: note` + `frame.pov` → 提至顶层 `pov: "none"`，其「全知群像视角」说明与「冷峻白描」（`frame.style`）归入 `fiction`（因二者均为纯 `narrate` 叙事笔法指导，无需进入独立 Decision 核查器）；`banxing.yaml` 的 `frame.style` 同理归入 `fiction`；
  - 其余卡片（`wuxia`、`ri`、`ferry`、`life-of-pi`、`starter`、`status-view`）的原 `frame.setting` → 转为 `lore` 中的静态单层常驻项 `{ id: "setting", title: "...", activation: "always", text: "..." }`，进入全阶段共享 `<standing_context>` 缓存头与独立 Decision `<world>`。
- **离线脚手架精简（[`author.ts`](../packages/runtime/support/author.ts)）**：`tavern card init --template` 从原 2×2 四象限（`chat | readout | rpg | world`）收敛为 **`rp`**（默认，带顶层 `persona` 示例）与 **`novel`**（设顶层 `pov: "none"`，无 `persona`）两档。

---

## 二、运行时确定性语义与装配契约（`packages/runtime`）

### 2.1 常驻共享头 `<standing_context>`、`<writing_tail>` 与 Decision `<world>`

```mermaid
flowchart LR
  CardPersona["Card.persona / Player Persona"] -->|"生效人设"| Standing["<standing_context> (全阶段共享前缀缓存)"]
  CardStaticAlways["Card.lore (静态单层 always, at != tail)"] --> Standing
  PackAlwaysHead["Pack/Local.entries (always, at != tail)"] --> Standing

  Standing -->|"取生效 persona + 卡片自身静态 always 主干"| DecisionWorld["Decision 核查器 <world>"]

  CardTail["Card.lore (静态单层 always, at == tail)"] --> Tail["<writing_tail> (仅 narrate 轮末)"]
  PackTail["Pack/Local.entries (always, at == tail)"] --> Tail

  CardFiction["Card.fiction (仅 narrate, 支持 role 与 when Band)"] --> NarrateFiction["<fiction> (仅 narrate)"]
  CardDynamicLore["Card.lore (多层 layers 或带 unlock/offer 的项)"] --> LookupOrRecalled["lookup 目录 / gate / <recalled_context>"]
```

1. **进入 `<standing_context>` 共享头的精确判据（`inStandingHead`）**：
   - 无论是 `source === "pack"` 还是 `source === "card"`，进入 `<standing_context>` 头部的充要条件统一为：
     - `enabled !== false`、`access.model !== false`、`activation === "always"`、`at !== "tail"`；
     - **且正文不随剧情动态变化**：对卡片词条而言，必须是**单层（`layers.length === 1`）且无非恒真的 `unlock` / `offer` 条件**。
   - 凡是带多层递进（如第 1 层常驻、第 2 层靠 `offer` 开窗）或带动态 `unlock` 条件的卡片 `always` 词条，因正文深度会随回合演进改变，继续走 `turnDeliveries` 落入轮末 `<recalled_context>`，确保多阶段头部 KV 缓存前缀逐字节稳定。
   - 进入 `<standing_context>` 的静态常驻卡片词条与写作包 `always` 词条完全一致：**不写入每轮 `Turn.deliveries`，不计入剧情揭秘（`disclosures` / `shown` / `since`），若挂载了 `#sections` 则从第 1 轮起直接作为 `resident: true` 暴露未读子分节给 `lookup` 下钻**。
2. **轮末常驻项 `<writing_tail>`**：
   - 满足静态单层 `activation === "always"` 且显式标有 `at === "tail"`（无 `sections`）的卡片或玩家词条，按 `defaultPack → card → mounted packs → local` 顺序直接组装入 `narrate` 阶段末尾的 `<writing_tail>`。
3. **独立 Decision 核查器 `<world>` 直接复用共享头筛选结果**：
   - 删除旧 `checkBackground` 对 `SLOTS` 名单的依赖；
   - Decision `checkQuestions` 的 `<world>` 直接取**本局生效的 `<persona>` + `<standing_context>` 中 `source === "card"` 的静态常驻词条主干**——`enabled: false`、`access.model: false`、`at: "tail"`、动态锁词条、未读 `#sections`、玩家文风包与 `card.fiction`（纯叙事笔法/对话样本）天然被排除在外。

### 2.2 `enabled: false` 全链路关停与驻留拦截

1. **源头过滤**：卡片词条与写作包词条在生成本轮有效词条列表时统一过滤 `e.enabled !== false`（同时记入 `resolveWithTrace` 的 `omitted: { reason: "disabled" }`）。父条目一旦关停，其主干、全部 `#sections` 以及卡片 `gate` 的 `offer` 开窗候选自动一并退出本轮可用集。
2. **统一驻留拦截（[`derived.ts`](../packages/runtime/src/derived.ts) `resident`）**：
   - 移除 `resident()` 中原有的 `s.source === "card" ||` 特判，统一简化为：
     ```ts
     const resident = (path: readonly Turn[], start: number) => {
       const active = new Set(resourcesOn(path).map((r) => r.resourceId))
       return residentOn(path, start).filter((s) => active.has(s.resourceId))
     }
     ```
   - 效果：无论卡片词条还是写作包词条，哪怕此前回合已读过主干和 `#sections` 并处于 `window` / `permanent` 驻留期内，一旦作者或玩家将其设为 `enabled: false`，**下一轮新请求中主干与子分节均立即停止注入**；而已落定的历史节点 `node.deliveries` 及 `reword / edit` 重放仍完整保留当时的冻结快照证据。

### 2.3 结构化自动退让（`persona` 与 `switches`）与自由叙事 `record` 边界

1. **`persona` 决议（[`library.ts`](../packages/server/src/library.ts) `personaFor` & [`layer.ts`](../packages/runtime/src/layer.ts)）**：
   - 本局最终生效的 `pov` 按 `defaultPack.switches → card.pov → mountedPacks.switches → local.switches` 决议（其中 `defaultPack.switches.pov` 对显式声明的 `card.pov` 自动退让；挂载包或单卡 `local.switches.pov` 若玩家主动指定则覆盖 `card.pov`）。
   - 当玩家未在该卡/该局显式手选人设（`pick === undefined`）时：
     - 若本局生效 `pov === "none"`：**不继承全局默认人设**（且不注入 `card.persona`）；
     - 若 `card.persona` 非空：使用 `card.persona`，全局默认人设自动退让（仅在缺省时由 `yields` 填充最低优先级的 `names.user`）；
     - 若 `card.persona` 为空且 `pov !== "none"`：继承全局默认人设。
2. **`switches.pov === "none"` 去防御化与双路径 `record` 保护**：
   - 保留枚举字面量 `"none"`（零存档迁移），界面展示名改为「**自由叙事**」（英文 `"Free narration"` / 副标题说明无固定玩家角色、按输入推进故事）；
   - `SWITCH_SENTENCES["switch.pov.none"]` 改为极简中性表述：`"故事中没有固定的玩家角色，根据本轮输入自然推进叙事。"`（移除 `"不是任何人物的话，不要把它写进故事"` 的防御禁令），同时 `echo` 与 `agency` 自动置为 `moot`；
   - **叙事历史完整保留，结算两路严格只看正文**：
     1. **`narrate` 历史（[`history.ts`](../packages/runtime/src/history.ts) `narratorHistory`）**：日常创作输入统一走 `input.text`，作为原生 `role: "user"` 消息完整保留在多轮上下文中，跨轮不失忆；
     2. **普通回合 `record`（[`request.ts`](../packages/runtime/src/request.ts) `sceneBody`）**：当本局生效 `pov === "none"` 时，`sceneBody` **仅传入 `prose` 正文**（不拼 `Player's line: ${i.text}`）；
     3. **过场区间摘要 `record`（[`session.ts`](../packages/runtime/src/session.ts) `sceneRequest` `interval === true`）**：当本局生效 `pov === "none"` 时，传给区间 `record` 的历史列表将 `user` 回合的创作计划文本替换为中性占位（或仅抽取已落定的场景正文），确保「下一幕让县令辞官，这幕先写送信」在下一轮 `narrate` 中被清晰记住，而在当轮结算与过场区间摘要中都**绝不会被误记为已发生事实**。

---

## 三、SQLite 一次性确定性迁移契约（`packages/server`）

在 [`packages/server/src/sqlite.ts`](../packages/server/src/sqlite.ts) 的 `steps` 末尾新增一步迁移函数 `migrateUnifiedEntries(db)`：

1. **纯机械 JSON 转换函数**：
   - **`transformLayer(raw)`**（用于 `pack` 与 `local`）：
     - 若存在 `fragments` 数组，过滤掉旧版 `mode === "mute"` 或空白无文本项；
     - 其余每项转为 `PackEntry`：`{ id, ...(f.label?.trim() && { title: f.label.trim() }), text: f.text, ...(f.enabled === false && { enabled: false }), ...(f.at === "tail" && { at: "tail" }), activation: "always", access: { model: true, player: false }, residency: "window" }`；
     - 合并至 `entries`（原 `entries` 的 ID 优先保留；搬入的 fragment 若遇同 ID 冲突则追加确定性后缀 `-2`, `-3`…），删除 `fragments` 键。
   - **`transformCard(raw)`**（用于库内已安装的旧 `card` 行）：
     - 若存在顶层 `input: "note"` 且未设 `pov`，设顶层 `pov: "none"`，删除 `input` 键；
     - 若存在 `frame` 数组，忽略静音及无正文项。带 `when`、非 system 角色或 `id === "pov"` 的项移入 `fiction`。普通 `persona` 项提至顶层 `persona`，其余项转为静态单层 `always` 条目并入 `lore`（遇同 ID 冲突追加确定性后缀），删除 `frame` 键；
     - 旧 `lore` 中恒真锁 `{ unlock: { all: [] }, offer: { any: [] } }` 且 `layers.length === 1` 的单层项，可归一化为简洁的 `text: layers[0]`（其余多层或带锁项保留 `layers / unlock / offer`）。
2. **工作表与检查点（`checkpoint` + `blob`）同步更新**：
   - 遍历 `card`、`pack`、`local` 三张表更新工作行 JSON；
   - 同步遍历 `checkpoint` 表中 `kind in ('card', 'pack', 'local')` 的锚点记录：读取其指向的旧 `blob.body` 执行同一机械转换，通过 `checkpointObject(checkpointValue(kind, migrated))` 写入新 `blob` 并更新 `checkpoint.hash`（保留原有的 `origin_edited` 与 `updated_at`），最后执行 `gcSteps` 清理孤儿旧 blob——彻底杜绝用户点击「恢复」时把已废弃的 `frame / fragments` 旧结构带回运行时。
   - `packages/server/test/fixtures/v9.sql` 原样保留作为旧版输入，在 `packages/server/test/data.ts` 中新增升级断言覆盖工作行与检查点恢复。

---

## 四、前端架构：删空冗余权限控件，工坊拆出同构「提示词」页（`packages/client`）

### 4.1 精简 `PromptsTab` 与单卡 `WritingPage`

1. **`PromptsTab` & `pack.ts`**：
   - 删除 `PromptSlot`、`SlotStrategy`（`yield | override | both | mute`）类型、二级 `⋯` 菜单中的「标准槽位绑定 + 槽位策略」整块 UI，以及 `pack.ts` 中 `fragments ↔ entries` 的双轨分流代码；
   - `PromptsTab` 接收 `source: "card" | "pack"` 参数，内部调用运行时的 `policy(source, entry)` 决定缺省 `access.player`（`pack` 为 `true`，`card` 为 `false`），确保在工坊中编辑卡片隐藏按需词条不会误开玩家 `/` 访问权限；
   - 卡片无锁、无分节的常驻项在二级 `⋯` 菜单可切换「仅叙事」。其余调度项：无分节无锁常驻项可选位置 `[头部 | 每轮末尾]`，按需项可选 `驻留时长` 与 `允许玩家 / 调用`。
2. **`writing.tsx` & `layer-tabs.tsx` & `switches.ts`**：
   - 删除 `writing.tsx` 中的「本卡覆盖」按钮/弹窗及 `layer-tabs.tsx` 中整块遗留的 `ProseTab` 组件（约 300 行旧代码）；单卡「本卡补充」文本框直接读写 `Local.entries` 下的 `extra`（`at: "tail"`）；
   - `locales/{zh-CN,en}.ts` 中 `switches.povNone` 更新为 `自由叙事` / `Free narration`。

### 4.2 制卡工坊（`workshop.tsx`）：升级为双 Tab 同构工作台

将单卡编辑页从旧版三段纯文本流升级为顶栏两页（复用统一的 `desk` 防抖自动保存、`rev` 乐观锁与 `CheckpointControl`）：

| 工坊页签 | 承载内容与交互 | 存储映射与无损保护 |
| :--- | :--- | :--- |
| **Tab 1 · 卡面与开场** | 1. 卡名 `title` 与一句话简介 `summary`<br>2. **默认视角选择**（跟随玩家 / 第一 / 第二 / 第三人称 / 自由叙事）<br>3. **默认玩家人设 `persona`**（视角非「自由叙事」时展示自适应文本框）<br>4. **开场白列表 `greetings`** | `from` 原对象回写：仅带 `note` 或带 `do` 效果的开场白在编辑 `text` 时完整保留原有 `note / do` 字段，未触碰项逐键不变 |
| **Tab 2 · 提示词** | **直接复用 `PromptsTab`（`source="card"`）**：<br>顶栏 `[全部 \| 常驻 \| 按需 \| 手动]` 筛选、搜索框、`+ 新建提示词`；行内仅展示纯粹可编辑的标题、摘要/首行、字数、模式列与 `Switch` 启停开关（**不渲染无法在工坊编辑的 `when / unlock / offer` 硬编码条件胶囊**；变量与条件留待独立的第三页「变量与条件」承载） | 1. **新建项**默认写入 `card.lore`（常驻即 `activation: "always"` 单层 `text`，增删 `#sections` 或切换三档均在同一对象内完成，零 ID 跳变）。作者显式开启「仅叙事」后写入 `card.fiction`；<br>2. **存量 `card.fiction` 项**编辑标题/正文/开关后原位写回 `card.fiction`，无损保留底层 `role / when` 与顺序；<br>3. **带锁或多层 `card.lore` 项**支持按层编辑正文（锁定模式与分节结构），保存时底层 `unlock / offer` 原封不动无损透传 |

---

## 五、两步实施与验收清单

### PR 1 · Runtime 单轨模型、SQLite 一步迁移与仓库卡片更新

- **改动范围**：`packages/runtime/src/{card,fragment,lore,layer,context,derived,session,request,view,preview,lint,workshop,author,starter-pack}.ts`、`packages/server/src/{sqlite,sqlite-checkpoints,checkpoint,library}.ts`、8 张仓库 `.yaml` 卡片及对应 `runtime` / `server` 测试。
- **硬性验收项**：
  - [ ] 卡片静态单层 `always` 词条进入 `<standing_context>` 共享缓存头（不写 `Turn.deliveries`、不计 `shown/since`），首轮向 `lookup` 暴露未读 `#sections`；带多层 `layers` 或非恒真 `unlock / offer` 的卡片词条仍走 `<recalled_context>`，前缀缓存断点零回退；
  - [ ] Decision 核查器 `<world>` 精确等于生效 `<persona>` + `<standing_context>` 中的卡片静态常驻主干（《盐道》的文风在 `fiction` 中，不进入核查请求）；
  - [ ] 父词条设 `enabled: false` 后，主干、`#sections`、`offer` 窗口及历史已驻留快照在下一轮新请求中全部消失，旧节点 `deliveries` 证据保留不变；
  - [ ] `pov === "none"` 下输入「下一幕让县令辞官，这幕先写送信」（假设当轮正文只写了送信）：下一轮 `narrate` 历史记得该创作计划，而当轮普通 `record` 与过场区间 `digest` `record` 均只将送信记为已发生；
  - [ ] `v9.sql` 升级至最新 `user_version` 后，`card / pack / local` 工作行与 `checkpoint` 恢复快照均已转为新结构，点击恢复不回退旧字段。

### PR 2 · Client 权限控件清理与制卡工坊双 Tab 同构工作台

- **改动范围**：`packages/client/src/{pack,prompts-tab,writing,layer-tabs,requirements,switches,workshop,manuscript,prompt-tree-state}.ts(x)`、`locales/{zh-CN,en}.ts`、样式表及客户端单测 / UI 测试。
- **硬性验收项**：
  - [ ] 写作包 `PromptsTab` 移除槽位绑定与四态策略菜单，单卡写作页移除「本卡覆盖」弹窗与旧 `ProseTab`；
  - [ ] 工坊拆分为「卡面与开场」+「提示词」两页，共用 `PromptsTab(source="card")`；打开含未揭示按需秘密的卡片仅改标题再保存，`access.player` 仍为 `false`（不泄漏进玩家 `/` 菜单），且未编辑卡片打开不会触发重写或改变 `rev`；
  - [ ] 存量 `when` / `unlock` / `offer` / `role` 底层属性在编辑保存后零丢失（不在 `PromptsTab` 渲染硬编码只读条件徽章）；全仓 `vp check`、`vp run verify` 与 `packages/client` `vp run verify:ui`（零无障碍缺名、零 Solid 2.0 诊断告警）全绿。
