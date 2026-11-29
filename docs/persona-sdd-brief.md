# Persona 整份模型、`<persona>` 双子项协议与扁平代称边界 · SDD 定稿契约（#275）

2026-11-28。对应 [Issue #275](https://github.com/piepiaspace/effect-tavern/issues/275)（承接 [#271](https://github.com/piepiaspace/effect-tavern/issues/271)、[#274](https://github.com/piepiaspace/effect-tavern/issues/274)，并与 [#273](https://github.com/piepiaspace/effect-tavern/issues/273) 正交衔接）。本文基于前后端交叉审阅收敛定稿，作为 `#275` 的直接实施与验收契约。

---

## 0. 核心判断与架构收敛原则

1. **先定一份完整人设，表里同进退，`{{user}}` 只读它的名字**：
   - 玩家角色设定在领域上只有两个可留空字段：`name`（角色名）与 `text`（角色设定正文）。制卡工坊「默认玩家人设」与设置「玩家人设库」100% 同构。
   - 每局在装配时先确定唯一一份生效人设（或确定本局无人设），`name` 与 `text` 整份取用、整份退让，彻底根除「全局张三头 + 卡片牧师身」或反向「卡片罗伊头 + 玩家剑客身」的跨源缝合怪。
   - `{{user}}` 由生效人设的 `name` 独占供给；生效人设无名（或本局无人设）时，`names.user` 不赋值，绝不跨源借名，同时删除单卡 `UserChip` 与各层 `names.user` 的重复赋值入口。
2. **守住纯净 `user / assistant` 消息流，用结构化 `<persona>` 双子项补齐表达力**：
   - 玩家在同一输入框既可发送戏内言行（「我推开门」），也可发送叙事推进（「这段跳到第二天」），二者均为合法的原生 `role: "user"` 消息；Harness 绝不把角色名塞进每条消息头污染底层角色边界。
   - 生效人设统一渲染为 `<persona role="player_character">` 容器下的 `<name>` 与 `<profile>` 两个可选子项：哪项非空就输出哪项，两项皆空则整块省略。即使全卡零 `{{user}}` 洞、或只填了名字没写设定，`narrate`、6 个幕后分析阶段与独立 Decision 核查器都能 100% 看到角色名。
3. **从 Harness 层砍掉「伪自由度」与过度防御，回归扁平透明**：
   - **代称无归属权、不吞词条**：废除 `names.ts` 的 `Author` 区分、`omitted: unfilled_hole` 静默丢弃与 `Product.unasked` 拦截。任何层级的文本统一走单遍替换——已知键替换，未知键原样透传字面量 `{{key}}`。
   - **输入代称在发送时刻由运行时统一展开落库**：玩家输入（`act` / `begin` / `reword` 新增附言 / `edit` 改写输入）在 `session.ts` 落库前统一展开，移除前端 `turn.ts` 私自调用的 `fillKnown`，保证 Web 与 CLI 一致且历史台词的名字定格在发言当刻。
   - **自由叙事（`pov === "none"`）一律停用所有人设**：无论继承默认还是显式手选，自由叙事下生效人设恒为空，兑现 `author mode has none` 的领域定义。
   - **单轨演进**：与 `#271` 一致，运行时与前端不保留旧格式分支；存量 SQLite 数据库（含 `checkpoint` 快照）通过 `sqlite.ts` 一步确定性迁移，仓库内全部卡片 YAML 同步一步改写到位。

---

## 一、目标数据模型与存储契约（Single-Track Schema）

### 1.1 同构的 `CardPersona` 与玩家库 `Persona`

在 [`packages/runtime/src/card.ts`](../packages/runtime/src/card.ts) 与 [`packages/runtime/src/library.ts`](../packages/runtime/src/library.ts) 中统一角色设定的两字段模型：

```ts
// packages/runtime/src/card.ts
export const CardPersona = Schema.Struct({
  name: Schema.optionalKey(Schema.String), // 默认角色名（单行、不含 {{）；缺省表示无特定姓名
  text: Schema.optionalKey(Schema.String), // 默认角色设定正文；缺省表示仅设定角色名
})
export type CardPersona = typeof CardPersona.Type

// Card 顶层：
persona: Schema.optionalKey(CardPersona),
```

```ts
// packages/runtime/src/library.ts
export interface Persona {
  id: string
  name: string      // 允许空字符串 ""（无名纯设定）
  text: string      // 允许空字符串 ""（纯名字人设）
  default?: boolean // 库内默认星标（最多一张）
}
```

| 维度 | 卡片侧 `Card.persona` | 玩家侧 `Persona`（`/personas`） |
| :--- | :--- | :--- |
| **合法形态** | `name` 与 `text` 任一非空即可独立存在；在工坊两者均留空时整键 `persona` 从卡片上省略；手写 YAML 若写了空对象 `{}` 或空白串由 `lint.ts` 报错拦截 | `name` 与 `text` 均可为空字符串 `""`；新建人设不再强塞不可清空的假名，允许先建空壳再填任一字段 |
| **`name` 约束** | 单行、不含 `{{`（复用 `nameOk` 锁） | 单行、不含 `{{`（服务端 `PersonaBody` / `checkpointPersona` 校验允许 `""`，拒绝换行与 `{{`） |
| **卡片是否存在默认人设** | `hasCardPersona(card) = Boolean(card.persona?.name?.trim() \|\| card.persona?.text?.trim())` | — |

### 1.2 代称字典 `Names` 的职责边界

- **`{{user}}` 归人设独占**：
  - `Card.names`、`Pack.names`（`Layer.names`）、`Local.names` **不再承载 `user` 键**；
  - `lint.ts` 对 `Card.names.user` 给出明确错误诊断（提示移至 `persona.name`）；
  - `layer.ts` 合并 `row.names` 时若遇到历史残留或外部手写的 `k === "user"`，按非法键拒收并记入 `dropped`（`kind: "name"`），确保运行期 `names.user` 永远只有生效人设这唯一一个写入源。
- **保留非 `user` 专名代称**：
  - `Card.names`（如 `char: 理`）、`Pack.names`（如写作包跨词条复用的 `char_place: 贝克兰德`）与 `Local.names`（单卡对非 `user` 代称的绑定覆盖）原样保留。

---

## 二、运行时确定性决议与协议装配（`packages/runtime`）

### 2.1 本局生效人设的原子决议（`layer.ts`）

```mermaid
flowchart TD
  Start["输入: card, rows.persona (worn), effectivePov"] --> CheckPov{"effectivePov === 'none'?"}
  CheckPov -->|"是 (自由叙事)"| Empty["生效人设 = undefined<br/>(names.user 不设, <persona> 不输出)"]
  CheckPov -->|"否"| CheckNone{"worn === null?<br/>(显式选『无人设』)"}
  CheckNone -->|"是"| Empty
  CheckNone -->|"否"| CheckPick{"worn 存在且 !worn.yields?<br/>(显式手选某张玩家人设)"}
  CheckPick -->|"是"| UsePlayer["整份采用玩家人设 worn<br/>{ from: 'local', id: worn.id, name: trim(worn.name), text: trim(worn.text) }"]
  CheckPick -->|"否 (跟随默认)"| CheckCard{"hasCardPersona(card)?"}
  CheckCard -->|"是"| UseCard["整份采用卡片 card.persona<br/>{ from: 'card', name: trim(card.persona.name), text: trim(card.persona.text) }"]
  CheckCard -->|"否"| CheckDefault{"worn 存在 (继承全局默认)?"}
  CheckDefault -->|"是"| UseDefault["整份采用全局默认 worn<br/>{ from: 'local', id: worn.id, name: trim(worn.name), text: trim(worn.text) }"]
  CheckDefault -->|"否"| Empty
```

**精确装配顺序（消除自引用与顺序歧义）**：

1. **合并视角与开关**：按 `defaultPack → card → mountedPacks → local` 得出 `value.pov`（即 `effectivePov`）。
2. **决议生效人设 `effectivePersona`**：严格按上图决策树得出唯一一份 `{ from, id?, name?, text? }` 或 `undefined`：
   - 若 `effectivePersona?.name` 非空但未通过 `nameOk(name)`，记入 `dropped` 并视为无名；
   - **绝不跨源拼装**：手选无名人设（`name` 为空、`text` 为「一个剑客」）时，`effectivePersona.name` 就是 `undefined`，绝不回退读取 `card.persona?.name`；跟随默认且卡片声明了无名 `card.persona`（如《理》）时，全局默认 `Persona` 的 `name` 与 `text` 一并退让，绝不偷取全局默认的名字。
3. **构建扁平代称表 `names`**：
   - 按层序合入 `defaultPack → card → mountedPacks → local` 中的非 `user` 合法键值；
   - 若 `effectivePersona?.name` 非空，写入 `names.user = effectivePersona.name`。
4. **展开生效人设正文 `text`**：
   - 对 `effectivePersona.text` 执行 `expand(text, names)`（使《渡口》卡片人设里的 `{{char}}` 或玩家人设正文里的 `{{user}}` / `{{char}}` 均能正常替换）。

### 2.2 `<persona role="player_character">` 结构化渲染（`request.ts`）

抽取单一共享渲染函数，同时服务于主请求 `<standing_context>`（`narrate` + 6 个幕后阶段共享缓存头）与独立 Decision 核查器的 `<world>`（[`worldBlock`](../packages/runtime/src/request.ts#L229)）：

```xml
<persona role="player_character">
<!-- The player character's profile; pronouns here ("you"/"你"/"我") describe the player character, not the narrator. -->
<name>张三</name>
<profile>一个剑客</profile>
</persona>
```
*(注：Decision 核查器 `<world>` 内沿用紧凑约定，不重复输出 `NOTE.persona` 注释行，但 `<persona role="player_character">` 外壳与 `<name>` / `<profile>` 子标签跟 `<standing_context>` 完全一致。)*

**四象限输出表**：

| `name`（trim 后） | `text`（展开并 trim 后） | 渲染输出 |
| :--- | :--- | :--- |
| `"张三"` | `"一个剑客"` | 输出 `<name>张三</name>` 与 `<profile>一个剑客</profile>` |
| `"张三"` | `""` | 仅输出 `<name>张三</name>` |
| `""` | `"你是新来到小镇的牧师。"` | 仅输出 `<profile>你是新来到小镇的牧师。</profile>` |
| `""` | `""`（或无生效人设） | **整块 `<persona>` 不输出** |

**`Span` 溯源精度**：
- `<name>` 内容与 `<profile>` 内容分别通过 `writer.push()` 记录独立的 `Span`（`kind: "persona"`，`source.path` 分别指向 `persona.name` / `persona.text`，携带各自展开前的 `rawText`），Prompt Tree 点击任一子项均可精确切回源字段。

### 2.3 全局扁平代称替换与发送时刻输入展开（`names.ts` & `session.ts`）

1. **`names.ts` 纯化**：
   ```ts
   declare function expand(text: string, names?: Names): string
   ```
   - 移除 `Author` 类型参数、`expand` 返回 `undefined` 的分支、`fill` 的过滤丢弃逻辑；
   - 移除 `trace.ts` / `layer.ts` / `request.ts` / `preview.ts` 中的 `reason: "unfilled_hole"` 省略项（保留 Hat 工具描述在非 `wrap` 模式下误写专用 `{{context}}` 回退默认描述的既有保护，可归入明确的协议提示而非通用专名吞词条）；
   - 移除 `layer.ts` 与 `session.ts` 中的 `Product.unasked` 标记及 `demand` 对未填洞小剧场的抛错拒绝；
   - `Resolved.holes` 保留用于 UI / CLI 提示当前文本中尚未绑定的非内置占位符（当 `effectivePov === "none"` 时排除无意义的 `"user"` 洞）。
2. **发送时刻展开玩家输入（`session.ts`）**：
   - 在运行时写入或派生新回合节点的入口，使用当刻 `layer().names` 对本次新增的玩家文本执行单遍展开后再写入 `Log`：
     - `act(parent, input)`：展开 `input.text` 与 `input.note`；
     - `begin(a)`：展开卡片 `g.text` / `g.note` 与玩家传入的 `a.note`；
     - `reword(nodeId, note)`：仅对本次新追加的 `note` 展开（保留原节点已落库的 `i.text` 与 `i.note`）；
     - `edit(nodeId, patch)`：若传入 `patch.input`，展开 `patch.input.text` 与 `patch.input.note`（`patch.text` 正文改写同理按需或原样落库；`swipe` 直接复用原节点已展开落库的 `node.input`，不二次展开）。
   - 删除前端 [`packages/client/src/turn.ts`](../packages/client/src/turn.ts#L197-L199) 中的 `fillKnown` 调用，消除前后端双轨不一致。

---

## 三、服务端故事人设三态闭环、CLI 与 SQLite 迁移（`packages/server`）

### 3.1 修复故事人设三态与 `dropPersona` 误静音漏洞

在数据库 `story` 表中复用既有 `(persona: string | null, yields: 0 | 1)` 两列，精确编码故事人设的完整三态，消除此前「一旦手选过人设就再也切不回卡片默认人设」以及「删除人设连带静音卡片人设」的缺陷：

| 业务状态 | `story.persona` | `story.yields` | `library.ts` `personaOf` 传给 `Rows.persona` | 运行时决议结果 |
| :--- | :--- | :--- | :--- | :--- |
| **1. 跟随默认（Follow）** | 创建/重置时快照的全局默认 ID（若本卡已有 `card.persona` 或无全局默认则为 `null`） | `1` | 若有对应人设则为 `{ ...p, yields: true }`，无则为 `undefined` | 有 `card.persona` 则整份用卡片；无则整份用快照的默认人设 |
| **2. 显式无人设（None）** | `null` | `0` | `null` | 强制无人设（卡与人都不用） |
| **3. 显式指定人设（Picked）** | `<personaId>` | `0` | `{ ...p, yields: false }` | 整份采用所选玩家人设 |

- **`personaFor(card, pick)` 修正（[`library.ts`](../packages/server/src/library.ts#L354)）**：
  - `pick !== undefined`（单卡 `local.persona` 已显式选了某 ID 或 `null`）→ `{ id: pick, yields: false }`；
  - `pick === undefined`（单卡跟随默认）→ `{ id: effectivePov === "none" || hasCardPersona(card) ? null : data.personas.fallback(), yields: true }`。
- **`dropPersona(id)` 修正（[`sqlite.ts`](../packages/server/src/sqlite.ts#L674)）**：
  - 当用户在设置页删除某张人设时，执行 `update story set persona = null, yields = 1 where persona = ?`——让原本佩戴该人设的故事平滑回退至跟随卡片默认（与 `library.ts` 注释语义一致），而不再误设为 `yields = 0`（显式无人设）。
- **`CardView` 投影对齐**：
  - `CardView.persona`：当本局实际生效的是某张玩家库 `Persona` 时返回其 `id`，当生效的是卡片 `card.persona` 或无人设时返回 `null`；
  - 新增或明确布尔标记（或在 `layer.frame` 中保留 `id: "persona", from: "card" | "local"`），供侧栏与选择器准确区分「当前处于跟随态 vs 显式无人设态」（可在 `CardView` 暴露 `personaChoice: "follow" | "none" | string` 或复用 `story` 行状态）。

### 3.2 CLI `tavern play --user <name>` 通道迁移

- 移除 `CliHost.name(card, user)` 往 `local.names.user` 写值的旧接口（[`cli-host.ts`](../packages/server/src/cli-host.ts#L14)、[`play.ts`](../packages/server/src/play.ts#L43)）；
- `tavern play <target> --user <name>` 改为走标准人设通道：在库内查找 `name === <name> && text === ""` 的纯名字人设（不存在则创建一张，沿用人设库的星标规则，首份自动成为默认，后续新建保留当前默认），并通过 `PUT /stories/<story> { persona: id }` 仅绑定到当前这局故事上。
- 收益：保留其他既有故事的人设快照，并能在全卡零 `{{user}}` 洞时通过 `<persona><name>阿青</name></persona>` 把名字确定性送达模型。

### 3.3 SQLite 一步确定性迁移（`v12 → v13`）

在 [`packages/server/src/sqlite.ts`](../packages/server/src/sqlite.ts) `steps` 末尾新增迁移步骤 `migrateStructuredPersona(db)`：

1. **卡片 `card` 表转换**：
   - 读取旧 `card.persona`（若为非空字符串则取为 `text`）与旧 `card.names?.user`（若为非空单行合法名则取为 `name`）；
   - 从 `card.names` 中删除 `user` 键（若删后 `card.names` 为空对象则删除 `names` 键）；
   - 若 `name` 或 `text` 任一非空，写入结构化 `card.persona = { ...(name && { name }), ...(text && { text }) }`，否则删除 `persona` 键。
2. **玩家层 `pack` 与 `local` 表清理**：
   - 从所有 `pack` 与 `local` 行的 `names` 对象中移除历史遗留的 `user` 键（若删后 `names` 为空则删除 `names` 键）。
   - 玩家库中含换行或 `{{` 的存量角色名清空，保留该人设的 ID、正文与星标。
3. **检查点快照同步（`checkpoint` + `blob`）**：
   - 与 `sqlite-entries.ts` 相同，遍历 `kind in ('card', 'pack', 'local', 'persona')` 的 `checkpoint` 锚点，对 `blob.body` 执行完全相同的纯函数转换并更新哈希，最后运行 `gcSteps` 清理孤儿 blob，确保点击「恢复」绝不会带回旧字符串版 `card.persona` 或 `names.user`。
4. **仓库内卡片与模板同步更新**：
   - 一次性更新 `packages/runtime/test/cards/{ri,wuxia}.yaml`、`samples/{ferry,life-of-pi}/*.yaml`、`skills/card-author/examples/starter.yaml` 及 [`packages/runtime/support/author.ts`](../packages/runtime/support/author.ts) `rp` 模板中的顶层 `persona` 为 `{ text: ... }`（或 `{ name, text }`）。

---

## 四、客户端同构交互与模块精简（`packages/client`）

### 4.1 统一展示纯函数 `personaDisplayName`

在客户端抽取共享纯函数（复用于设置页列表、删除确认框、头像首字、阅读器侧栏状态行、人设选择弹窗）：

```ts
export const personaDisplayName = (p: { name: string; text: string }): string =>
  p.name.trim() || hook(p.text.trim()) || t("settings.unnamedPersona")
```

- **`Avatar` 无名兜底（[`controls.tsx`](../packages/client/src/controls.tsx#L238)）**：当 `p.name.trim()` 非空时显示首字符；当 `p.name.trim()` 为空（无名纯设定或新建空人设）时渲染 `<User />` 图标，不从长句设定或「未命名人设」里硬截首字做头像。
- **可清空标题输入**：设置页人设详情头部不再复用强迫非空弹回的 `Name` 模块（或为 `Name` 增加 `allowEmpty?: boolean`），允许用户将角色名清空并提交 `""`，`placeholder` 显示 `t("settings.personaNamePlaceholder")`（「角色名（留空则不设姓名）」）。新建人设直接创建 `{ name: "", text: "" }` 并聚焦名字框，不再硬塞 `"新人设"`。

### 4.2 制卡工坊「默认玩家人设」同构化（`manuscript.ts` & `workshop.tsx`）

- `Manuscript` 将原 `persona: string` 升级为 `personaName: string` + `personaText: string`（从 `card.persona?.name ?? ""` 与 `card.persona?.text ?? ""` 读取，`cardOf` 回写时保持未改动字段无损、全空时删除 `card.persona` 键）；
- 工坊 Tab 1「默认玩家人设」区块不再暴露内部代称语法标签 `{{user}}`，改为与设置页完全对应的两个纯粹创作控件：
  1. 单行输入：**角色名**（占位提示：「默认角色名（可选，同时填充 {{user}}）」）；
  2. 多行文本框：**角色设定**（占位提示：「描述玩家在这张卡里的默认身份、处境或性格（可选）……」）；
- 工坊「本卡代称」区块（`cardHoles`）固定排除 `"user"`，仅展示 `{{char}}` 等卡片自定义代称。

### 4.3 单卡写作页与人设选择器收口（`writing.tsx` & `dialogs.tsx` & `stories.ts`）

1. **删除 `UserChip`（[`writing.tsx`](../packages/client/src/writing.tsx#L51-L92)）**：
   - `cardNameKeys` 与 `packHoles` 统一过滤 `k !== "user"`；
   - 单卡写作页与写作包编辑页的「代称」面板不再渲染 `{{user}}` 行，彻底消灭「选了人设变只读 span、没选变 input、选了无名人设变成空白死锁」的变形控件。
2. **人设选择器支持故事内切回「跟随默认」（[`dialogs.tsx`](../packages/client/src/dialogs.tsx#L101-L127)）**：
   - 移除 `!story()` 对 `showFollow()` 的限制：只要当前不处于自由叙事（`effectivePov !== "none"`），无论在卡片页还是已打开的故事里，选择器顶部均提供 **「跟随默认」**（副标题动态显示本卡自带人设摘要或全局默认人设展示名）与 **「无人设」** 两个固定项，在已打开的故事里点击「跟随默认」调用 `followStoryPersona(story.id)`。
   - 无卡片人设时，若故事快照与当前全局默认不同，勾选本局实际使用的人设（快照为空则勾选「无人设」）。「跟随默认」显示当前默认，点选后重新快照。
   - 当 `effectivePov === "none"`（自由叙事）时，阅读器侧栏人设行置灰/隐藏或标注自由叙事停用状态，避免误导玩家手选无效人设。

### 4.4 与 `#273` 的协同：顺手清理内置包 `心声`（`thought-syntax` + `⦅⦆`）历史包袱

- 按 `#273` / `#275` 联调结论，不再为 `starter-pack.ts` 中的 `thought-syntax` 词条与 `心声`（`⦅⦆`）快捷输入编写跟随人设或视角的显隐特判；
- 若 `#273` 尚未先行合入，可在实施时一并从 [`starter-pack.ts`](../packages/runtime/src/starter-pack.ts) 移除 `thought-syntax` 与 `{ name: "心声", text: "⦅", after: "⦆" }`，并清理 [`composer.tsx`](../packages/client/src/composer.tsx) 中 `⦅` 自动补全 `⦆` 的历史硬编码与对应测试断言。

---

## 五、分步实施与确定性验收清单

### PR 1 · Runtime / Server 单轨模型、`<persona>` 双子项、扁平代称与 SQLite 迁移

- **改动范围**：`packages/runtime/src/{card,library,names,layer,request,session,preview,view,lint,trace,workshop}.ts`、`packages/runtime/support/author.ts`、`packages/server/src/{sqlite,sqlite-queries,library,serve,checkpoint,cli-host,play}.ts`、仓库卡片 YAML 及 `runtime` / `server` 单测。
- **硬性验收项**：
  - [ ] 《理》（仅 `persona.text = "你是新来到小镇的牧师。"`，无 `name`）：
    - 跟随默认时：即使全局默认人设叫「张三」，`<persona>` 仅输出 `<profile>你是新来到小镇的牧师。</profile>`（无 `<name>`），`names.user` 未绑定，零跨源借名；
    - 手选纯名字人设 `{ name: "张三", text: "" }` 时：`<persona>` 输出 `<name>张三</name>`（无 `<profile>`），全卡零 `{{user}}` 洞下 `narrate`、幕后阶段与 Decision `<world>` 均包含 `<name>张三</name>`；
    - 手选无名人设 `{ name: "", text: "一个剑客" }` 时：`<persona>` 仅输出 `<profile>一个剑客</profile>`，`{{user}}` 保持原样不回退卡片名字。
  - [ ] `effectivePov === "none"` 时，无论继承默认还是手选人设，`<persona>` 均不输出、`names.user` 均不赋值。
  - [ ] 写作包词条、本地词条、Hat 消息或小剧场含未绑定 `{{foo}}` 时不再被静默吞掉，字面量 `{{foo}}` 原样透传；`user` 键在 `Card/Pack/Local.names` 中被拦截或迁移，唯一由生效人设 `name` 决定。
  - [ ] `session.ts` 在 `act / begin / reword / edit` 发送时刻展开输入中的已知代称并落库；后续切换故事人设不改变已落定历史节点的台词文本；`tavern play --user 阿青` 通过人设通道生效，其他既有故事保留各自的快照。
  - [ ] 故事切换人设后可通过 `follow` 切回卡片默认人设；删除已选人设后故事自动回退至跟随态（不误静音 `card.persona`）；存量数据库升级（含 `v9.sql` 与 `checkpoint` 恢复）全绿。

### PR 2 · Client 工坊与人设页同构、无名人设展示与 `UserChip` 移除

- **改动范围**：`packages/client/src/{manuscript,workshop,settings,controls,writing,dialogs,stories,pack,packs,turn,prompt-tree,inspector}.ts(x)`、`locales/{zh-CN,en}.ts`、样式表及客户端单测 / `verify:ui`。
- **硬性验收项**：
  - [ ] 工坊打开未改动的存量卡片，`same(cardOf(card, manuscriptOf(card)), card)` 严格恒真；编辑默认角色名与角色设定可独立留空或同时填写；
  - [ ] 设置页新建人设默认空名空文，支持保存无名人设与纯名字人设；列表、侧栏、选择器弹窗统一走 `personaDisplayName`，无名人设 `Avatar` 显示默认图标；
  - [ ] 单卡写作页移除 `UserChip`，代称区仅展示非 `user` 占位符；故事内人设选择器可切回「跟随默认」；
  - [ ] 全仓 `vp check`、`vp run verify` 与 `packages/client` `vp run verify:ui`（无障碍名称与 Solid 2.0 诊断零告警）全绿。
