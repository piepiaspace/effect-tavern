import type { PackId, ProductId } from "./ids.ts"
// The first-party writing pack (#239): what a new library mounts as its default, an ordinary pack the player may edit,
// rename or delete. Its words are a player's, never the harness's: the harness ships no product, quick input or fragment.
import type { Layer } from "./layer.ts"

/** The lexicon: a dozen stock phrases of Chinese web fiction for the polish stage (src/polish.ts). */
const lexicon = [
  { id: "lex-1", pattern: "指节*白", hint: "套路微表情" },
  { id: "lex-2", pattern: "喉结*滚动", hint: "套路微表情" },
  { id: "lex-3", pattern: "嘴角*勾起", hint: "套路微表情" },
  { id: "lex-4", pattern: "眼底*闪过一丝", hint: "套路微表情" },
  { id: "lex-5", pattern: "不易察觉", hint: "叙述者替读者察觉" },
  { id: "lex-6", pattern: "深吸一口气", hint: "填充动作" },
  { id: "lex-7", pattern: "绷紧的弦", hint: "陈词比喻" },
  { id: "lex-8", pattern: "石子*湖", hint: "陈词比喻" },
  { id: "lex-9", pattern: "空气*凝固", hint: "陈词比喻" },
  { id: "lex-10", pattern: "漏了一拍", hint: "陈词比喻" },
  { id: "lex-11", pattern: "仿佛*静止", hint: "陈词比喻" },
  { id: "lex-12", pattern: "不是*而是", hint: "先否定再肯定的八股句式" },
]

// oxlint-disable-next-line tavern/no-id-assertion -- the built-in pack name is a nonempty trimmed literal.
export const createStarterPack = (id: PackId = "starter" as PackId): Layer => ({
  id,
  name: "基础写作包",
  // the player is 你, the narrator restates their line before the reaction and writes nothing they did not give
  // (without the last, Haiku wrote the player's answer to the confession for them, docs/provider-reading.md §10)
  entries: [
    { id: "language", title: "语言", text: "使用自然、舒展的现代中文写作。", activation: "always" },
    {
      id: "pov.first",
      tag: "perspective",
      title: "第一人称",
      text: "用第一人称「我」写玩家。",
      activation: "always",
      enabled: false,
    },
    { id: "pov.second", tag: "perspective", title: "第二人称", text: "用第二人称「你」写玩家。", activation: "always" },
    {
      id: "pov.third",
      tag: "perspective",
      title: "第三人称",
      text: "用玩家角色的名字、以第三人称写玩家。",
      activation: "always",
      enabled: false,
    },
    {
      id: "pov.none",
      tag: "perspective",
      title: "自由叙事",
      text: "故事中没有固定的玩家角色，根据本轮输入自然推进叙事。",
      activation: "always",
      enabled: false,
    },
    {
      id: "echo.true",
      tag: "echo",
      title: "转述输入",
      text: "开头可先用一句转述玩家本轮的言行，再写对方的反应。",
      activation: "always",
    },
    {
      id: "echo.false",
      tag: "echo",
      title: "直接回应",
      text: "不要转述或扩写玩家本轮已输入的话，直接从对方或周遭的反应写起。",
      activation: "always",
      enabled: false,
    },
    {
      id: "agency.strict",
      tag: "agency",
      title: "严格代写",
      text: "只承接玩家已给出的言行，不要替玩家扩写未说出口的话、未声明的动作或下一步决定。",
      activation: "always",
    },
    {
      id: "agency.free",
      tag: "agency",
      title: "自由代写",
      text: "可以替玩家续写言行与决定，像合写一部小说那样推进。",
      activation: "always",
      enabled: false,
    },
    {
      id: "verbosity.concise",
      tag: "length",
      title: "简短篇幅",
      text: "每轮篇幅简短，一两段，点到即止。",
      activation: "always",
      enabled: false,
    },
    {
      id: "verbosity.medium",
      tag: "length",
      title: "适中篇幅",
      text: "每轮三四段，写到对方的反应落定为止。",
      activation: "always",
      enabled: false,
    },
    {
      id: "verbosity.detailed",
      tag: "length",
      title: "详细篇幅",
      text: "每轮篇幅从容，把动作、神态与周遭风物写足。",
      activation: "always",
      enabled: false,
    },
  ],
  products: [
    {
      // oxlint-disable-next-line tavern/no-id-assertion -- built-in product name is a nonempty trimmed literal.
      id: "options" as ProductId,
      label: "行动选项",
      role: "theater",
      surface: "composer",
      shape: { kind: "list", max: 4 },
      on: true,
      text: "Four inputs that could come next, each one short line and distinct in kind: something the player character says (the exact words, in quotes) or does, or a direction for where the story goes next.",
    },
    {
      // oxlint-disable-next-line tavern/no-id-assertion -- built-in product name is a nonempty trimmed literal.
      id: "notes" as ProductId,
      label: "事件摘要",
      role: "chronicle",
      shape: { kind: "text" },
      fold: "append",
      feed: true,
      on: false,
      text: "One or two plain sentences in the third person recording what <scene> settled on the page: what was done, decided, promised, refused or learned, or, where <scene> was talk, what was raised and how it was met. Name characters by name. Keep only what later scenes will stand on; never continue the story, infer what comes after <scene>, or repeat Known. When nothing was settled, an empty string.",
    },
    {
      // oxlint-disable-next-line tavern/no-id-assertion -- built-in product name is a nonempty trimmed literal.
      id: "inner" as ProductId,
      label: "人物心声",
      role: "theater",
      surface: "theater",
      shape: { kind: "text" },
      on: false,
      text: "What the character thought this scene but did not say, one short paragraph.",
    },
  ],
  // quick inputs with a meaning in play: the note channel, directions to the narrator; inserted at the
  // caret, never sent; an empty note snippet only switches the channel
  snippets: [
    { id: "quick-1", name: "场外", text: "", note: true },
    { id: "quick-2", name: "继续", text: "继续。", note: true },
    { id: "quick-3", name: "推进剧情", text: "推进剧情到下一个场景。", note: true },
    { id: "quick-4", name: "时间流逝", text: "时间流逝，跳到下一件有事发生的时刻。", note: true },
    { id: "quick-5", name: "详细描写", text: "把这一段写得更细。", note: true },
  ],
  // typing conveniences with no meaning in play: a key is its glyph, the caret between `text` and `after`
  format: [
    { id: "format-1", label: "「」", text: "「", after: "」" },
    { id: "format-2", label: "『』", text: "『", after: "』" },
    { id: "format-3", label: "“”", text: "“", after: "”" },
    { id: "format-4", label: "（）", text: "（", after: "）" },
    { id: "format-5", label: "《》", text: "《", after: "》" },
  ],
  lexicon,
})
