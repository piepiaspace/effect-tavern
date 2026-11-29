# 单局写作包、资产直存与横向流转 · #282 SDD 定稿契约

2026-11-29，基于主干 `bad02ff`。对应 [#282](https://github.com/piepiaspace/effect-tavern/issues/282)（统一整合 #279、#280、#281），衔接 [#273 写作台](writing-stand-sdd-brief.md) 与 [#275 人设](persona-sdd-brief.md)，作为直接实施与验收契约。

**核心定论：一局只选零个或一个写作包，条目开关直接存在资产本身，绝不叠覆盖层。** 两个自由对话可以一局裸跑问代码、一局挂基础包写小说；两局共用基础包时，在看台关掉「转述」对两局下一回合同时生效；要为一局单独调整，从选包面板进入「管理」，在设置页复制整包，再回到该局选中副本。

---

## 1. 选包模型与写作台（`Story` / `Local` / `Shelf`）

| 操作 | 写入目标与确定性行为 |
| --- | --- |
| 卡页选包（未开局） | `Local` 仅存单标量偏好 `pack?: string \| null`（缺省跟随此刻全局默认，`null` 表示不用写作包，与 `local.persona` 对称）。无局预览与卡页看台直接读此解析结果 |
| 新建故事开局 | `Story` 存解析后的 `pack: string \| null`。普通卡开局取 `local.pack !== undefined ? local.pack : (defaultPack ?? null)`（含动态开场第 0 轮）；首页新建自由对话直接取 `defaultPack ?? null` |
| 写作台页头与选包 | 页头显示包名与代称。点击包名打开选包面板。局内列出「不用写作包」和现存各包，星标标出当前默认包。选中某包只写当局 `story.pack`。未开局卡页另有「跟随全局默认」，副标题显示当前解析结果。面板底部「管理」打开设置页 |
| 包内提示词 | `PackEntry.tag?: PaletteTag` 仅用于调色盘。设置页可选「不加入调色盘」或一个固定分组。看台按叙事视角（`perspective`，4 项）、开头衔接（`echo`，2 项）、代写边界（`agency`，2 项）、单轮篇幅（`length`，3 项）排列，组内保持包内原序。已停用词条也占位置。组满后先移出一条才能加入新词条。各按钮独立启停并直接更新包条目，组内预览展示启用词条原文。卡片词条、无分组词条及禁词继续按各自运行规则生效 |
| 产物 | 产物区列出生效的非世界产物声明、来源与类型，支持筛选已启用与翻页。`chronicle / theater` 开关直接更新来源包或书架卡（书架写入走 `shelf` 并标 `origin.edited: true`）。`world` 状态产物由卡片规则管理 |
| 复制写作包 | 从设置页复制整包并选中新副本。用户可在故事或卡页重新选中副本，专用于本局或该卡的新故事 |
| 删除包 | 在删包事务内，将 `story.pack = id` 置为 `null`（裸跑），清除指向它的 `local.pack`（恢复缺省跟随默认）与 `pack_default`。切包写口只接受现存包 ID 或 `null` |

`Local` 仅保留书架 `tags`、`persona?: string | null`、`pack?: string | null` 与非 `user` 代称绑定 `names`。彻底删除旧装配写口（`PUT /cards/<id>/local/assembly`）、多包数组 `mounts`、多包排序、跨包单抽（`fromPack`）及一切按卡/按局启停覆盖表。[开局与预览](../packages/server/src/library.ts) · [装配写入](../packages/server/src/sqlite-pack-edits.ts)

---

## 2. 卡片与所选包的决议规则（`packages/runtime`）

- **提示词回归普通词条。** `starter-pack.ts` 的 11 句改为普通 `head` 常驻 `PackEntry`，初始开启「第二人称、转述开、严格代写」三句，其余八句 `enabled: false`。四个标签为「叙事视角」「开头衔接」「代写边界」「单轮篇幅」。玩家可自由改写、增删或同时开启任意多句。同一位置按卡内顺序、再按所选包内顺序投递；关闭的词条从常驻头尾、`lookup` 目录和 `@` 手动调用入口一并移除。删除 `Writing`、`LocalSwitches`、`SwitchSentences`、`DEFAULT_SWITCH_SENTENCES`、写作包第 5 个「叙事开关」页签与 `<writing_switches>` 块。[词条解析](../packages/runtime/src/layer.ts) · [基础包](../packages/runtime/src/starter-pack.ts)
- **五类资产统一补齐不透明 `id`。** `entries`、`products`、`lexicon`（含 `Card.lexicon`）、`snippets`、`format` 均具备稳定 `id`，同一来源同分区内唯一（写入时重 `id` 拒收）。改标题、按钮名或禁词 `pattern` 均保持 `id` 不变；不同来源或同包内允许同名按钮、同 `pattern` 禁词并存。`snippets` 与 `format` 的 `id` 仅用于稳定编辑与跨包流转，不增设 `enabled` 字段，也不进入看台开关列表。代称依次按 `Card → 所选 Pack → Local.names` 覆盖，`{{user}}` 由 `#275` 生效人设独占。
- **产物完整自包含。** 卡和包提交的每条产物均必填完整 `id / text / role / shape`（包侧继续限制为 `chronicle / theater` 与 `text / list`），彻底删除 `ProductPatch` 逐字段合并与 `standaloneProducts` 兜底推导。卡与包的 `product.id` 相同时，整条采用卡声明并读卡自身的 `on`（卡关闭则该结果槽位关闭，玩家可在看台直接拨开书架卡的该开关）；历史节点仍按 `product.id` 读写。仓库内《盐道》的 `notes` 补全 `role: chronicle`、`shape: { kind: "text" }`、`fold: "append"`、`feed: true` 与 `on: false`。[产物结构](../packages/runtime/src/product.ts) · [盐道](../packages/runtime/test/cards/yandao.yaml)
- **最小 1-bit 玩家角色位。** 砍掉 `Card.pov` 四档枚举与 `Card.povText`，`Card` 顶层仅保留 `hasPlayerCharacter?: boolean`（缺省为 `true`）。《盐道》设为 `false`，原全知第三人称措辞迁入卡内普通 `head` 常驻词条。`hasPlayerCharacter === false` 时：所有阶段与独立 Decision 核查器停用 `<persona>` 与 `names.user`，`holes` 排除 `"user"`，逐轮 `record` 不加 `Player's line:` 归因前缀。普通角色卡选「无人设」仍保留玩家台词归因。工坊、书架筛选、人设预览统一读此布尔事实。
- **润色纯数据驱动。** 有 `enabled !== false` 的生效禁词才扫描，命中才调模型（保留短文门槛、对话引号掩码、截断与手动改稿跳过逻辑）。润色直接从共享 `<standing_context>` 读取常驻文风与人称词条，删除 `Writing.polish` 总开关、`effectivePovLine` 与 `<perspective>` 标签。[禁词扫描](../packages/runtime/src/polish.ts) · [阶段调用](../packages/runtime/src/session.ts)
- **标题、摘要与内容驻留解耦。** 卡与包词条统一按 `revision({ text, depth })` 计算驻留哈希，`section` 按 `revision({ text })` 计算，修改 `title` 或 `summary` 绝不触发已驻留正文重发。无显式 `summary` 则省略；无显式 `title` 时 `Resource.title` 为空串 `""`（绝不拿 `entry.id` 或 `shortEntryId` 回退冒充标题），`<recalled_context>` 渲染无属性的纯 `<entry>`，并删除 `request.ts` `entryOpening` 按 `!d.text.startsWith(d.title)` 猜正文前缀的逻辑；UI 列表对空标题展示本地化「未命名」。删除词条/小节目录、预览、工坊与 `lint.ts` 中的 `hook()` 首句推断及 `isGeneratedSlug` 正则（保留 `card.ts` 中 `#275` 无名人设 UI 展示摘要 `personaLabel`）。[资源与驻留](../packages/runtime/src/context.ts) · [工坊读写](../packages/client/src/manuscript.ts)

---

## 3. 当轮输入与主叙事最小外壳

| 路径 | 请求契约 |
| --- | --- |
| 玩家当轮发送 | `input.text` 或 `input.note` 去空白后至少一项非空（正文优先，仅填附言时以附言作为当轮 `user` 消息）。`@` 手动词条仅追加 `<recalled_context>` 召回材料，单独选 `@` chip 而无文字时前端禁发、服务端/CLI 在调模型前统一以 `empty input` 拒绝。删除当轮 `inputText()` 的 `"Continue the story."` 兜底 |
| 卡片开场与转场 | 静态开场直接落库卡片原文；带 `note` 的动态开场或 `Passage` 转场以该 `note` 作为当轮生成输入 |
| 后续回合重建历史 | 纯场外 `note` 仅当轮可见；后续回合拼装 `narratorHistory` 遇到无 `input.text` 的历史节点（含历史遗留纯 chip 节点）时，使用中性 `"Continue."` 维持 `user / assistant` 消息交替边界 |
| 无玩家角色的区间 `record` | `hasPlayerCharacter === false` 时剥离场外输入，在区间摘要提取请求中为每段已发表 `assistant` 场景前补中性 `"Continue."` 作为 `user` 边界（含无输入的静态开场） |

主叙事（`narrate`）仅在对应块非空时输出 `<standing_context>`、`<fiction>`、`<writing_tail>`、`<story_summary>`、`<persona>` 标签与正文，删除 `NOTE.standing`、`NOTE.fiction`、`NOTE.tail`、`NOTE.summary` 等解释标签的英文 HTML 注释；当轮存在场外召回、状态或导演指令时保留单条 `NOTE.turn` 边界说明。全新自由对话在零包、无人设、无帽子、无场外材料时发送一句话，`messages` 严格只有一条逐字相同的原生 `user` 消息。[输入框](../packages/client/src/composer.tsx) · [请求构造](../packages/runtime/src/request.ts) · [历史重建](../packages/runtime/src/history.ts)

---

## 4. 写作包横向细粒度流转（#281）

1. **整包一键 Fork**：分配新包 `id` 与唯一包名，完整克隆四页签下的五类资产、内部顺序、条目 `id` 与 `names`；新包建立独立检查点锚点，原包的全局默认星标保持不动。设置页 Fork 新建并选中副本。故事与卡页选择副本后使用该包。
2. **单条目跨包复制与移动**：覆盖五类资产（`entries / products / lexicon / snippets / format`），与局部导入共用同一追加规则——目标包同分区 `id` 空闲时保留原 `id`，冲突时为新入条目分配新 `id`（产物变更 `id` 时在 UI 提示将使用新结果槽位）。移动在单事务内写入目标包并从源包移除，只涉及这两个包本身，正在使用任一包的存档在下一回合自然读到最新包内容。
3. **细粒度局部导出与导入**：支持单条、多选或单分区导出，文件沿用标准包 JSON 子集（仅包含所选分区数组及其原始顺序与完整字段；整包导出带 `names`，局部导出保留正文中的 `{{key}}` 交由目标环境展开）。导入时可选「新建写作包」或「合入指定现有包」，整批校验不合法时返回具体分区与条目位置，不写入半截数据。

---

## 5. 单次 SQLite 迁移与两阶段 PR 切分

### PR 1 · 内部去开关特例 + 单局单包/裸跑 + ID 纯化 + 单轨库迁移
- **范围**：`packages/runtime`、`packages/server`、`packages/client`（看台、设置写作包 4 页签、制卡工坊、Prompt Tree）、CLI、仓库内全部卡片 YAML / 示例 / 制卡技能文档，并移除 `CrossPackProduct` 旧 TLA+ 规范与 `sqlite-assembly.ts` 单抽逻辑。
- **SQLite 升级步（追加于 `sqlite.ts` `steps` 末尾，单事务完成）**：
  1. `story` 表新增可空列 `pack text`：存量故事按所属卡原 `local.mounts` 顺序取最后一个仍存在的包 ID；原卡有显式挂载但包已全删则置 `null`；原卡无显式挂载则取升级当刻的 `pack_default`（无默认则为 `null`）。`local` 行将原显式挂载收口为单标量 `pack`（无显式挂载则省略 `pack` 键以保持跟随默认），清理已废弃的 `mounts / switches / products`。
  2. 存量包将非空 `switchSentences` 转为普通 `head` 常驻 `PackEntry`（初始 `enabled` 由该包原 `switches` 对应档位决定，未声明档位默认 `false`），移除 `switches` 与 `switchSentences`。存量卡 `pov === "none"` 转为 `hasPlayerCharacter: false`，自写 `povText` 迁入卡内常驻词条，移除 `pov` 与 `povText`。为存量 `lexicon / snippets / format` 确定性分配稳定 `id`。
  3. 存量卡与包中的半残产物按已知基础声明（`options / notes / inner`）或默认 `theater + text` 补全完整字段；纯启停无正文的旧补丁直接丢弃；若存在无法补全结构但含手写正文的异常条目，将原文存为同来源下的停用普通词条，零文字丢失。
  4. 同步用同一套确定性纯函数转换 `card` 与 `pack` 的可回退检查点 `blob` 并更新哈希，保证升级后点「恢复」得到的也是合法新格式。历史回合节点与投递快照原样保留。旧版升级步若引用了即将删除的运行时旧函数，将其最小逻辑内联冻结在升级脚本内，确保老库跨版本升级畅通。

### PR 2 · 写作包横向资产流转工作台
- **范围**：在 PR 1 已定型的四页签同构模型与稳定 `id` 之上，交付设置页的跨包单条/多选复制与移动、局部导出、以及导入时「新建包 / 合入已有包」工作流（整包克隆直接复用 PR 1 已落地的 Fork 能力）。

---

## 6. 确定性验收清单

| 场景 | 验收判据 |
| --- | --- |
| 两个自由对话隔离与裸跑净度 | 自由对话甲选基础包、乙选「不用写作包」，重启后把全局默认改为包 B 再开丙局：甲、乙、丙分别保持基础包、`null`、包 B；乙局在无人设、无帽子、无场外材料下首轮发「帮我看这段代码」，主叙事 `messages` 仅有 1 条同文 `user` 消息，零英文注释、零伪造词 |
| 卡页开局前选包与动态开场 | 在新卡页面未开局时切为「不用写作包」或包 B，无局预览即时反映；点击带 `note` 的动态开场白，第 0 轮即按所选包运行并落入该局 `story.pack` |
| 共用包直改、一键复制分叉与书架卡开关 | 两局共用包 A，在甲局关掉「转述」，两局下轮均不发转述；在设置页复制包 A，回甲局选中副本并打开转述，仅甲局发出转述，乙局仍用包 A；在《盐道》看台打开卡自带的 `notes`，书架卡 `notes.on` 变为 `true`（`origin.edited: true`）且下轮正常提取记事 |
| 调色盘分组与看台 | 组内各条按声明顺序独立启停。每包各组最多 4／2／2／3 项，含停用条目。编辑器禁选其他已满组，移出一条即可补位。包写入、导入与跨包复制或移动均校验分组与容量。将词条移出调色盘后仍可按原有激活方式投递。分组修改不影响请求正文与驻留 |
| 发送门禁与场外历史边界 | 仅挂 `@` 词条或填纯空白时前端禁发、服务端拒收 `empty input`；仅填场外 `note` 时当轮以 `note` 原文作 `user` 消息发送，下一轮历史隐去该 `note` 并以 `"Continue."` 维持消息交替 |
| 纯 `ID` 身份与驻留稳定性 | 修改词条 `title` 或 `summary` 不触发窗口内已驻留快照重发；无 `title` 词条召回时输出纯 `<entry>`（不含机器 `id`），UI 显示「未命名」；重命名快捷按钮或复制同 `pattern` 禁词均保持各自独立 `id` |
| 存量库单轨迁移与检查点回退 | 含旧 `mounts`、`switchSentences`、`povText`、半残产物与检查点的旧库一步升级成功，在包或卡上执行检查点回退后仍为合法新结构，全仓 `vp check`、`vp run verify` 与 `verify:ui` 全绿 |
