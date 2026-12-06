import type { PackId, ProductId } from "./ids.ts"
// The first-party writing pack (#239): what a new library mounts as its default, an ordinary pack the player may edit,
// rename or delete. Its words are a player's, never the harness's: the harness ships no product, quick input or fragment.
import type { Layer } from "./layer.ts"

/** The lexicon: three tiers distilled from live RP corpora (zero-tolerance clichés, sentence skeletons, density caps). */
const lexicon = [
  // 零容忍套路词与微表情（标准正则）
  { id: "lex-1", label: "指节发白", pattern: "指节.{0,18}?白", tag: "cliche" as const },
  { id: "lex-2", label: "喉结滚动", pattern: "喉结.{0,18}?滚动", tag: "cliche" as const },
  { id: "lex-3", label: "嘴角勾笑", pattern: "嘴角.{0,18}?(勾起|挂着|扬起).{0,18}?(弧度|笑)", tag: "cliche" as const },
  { id: "lex-4", label: "眼底闪过", pattern: "眼底.{0,18}?闪过一丝", tag: "cliche" as const },
  { id: "lex-5", label: "不易察觉", pattern: "(不易察觉|微不可察)", tag: "filler" as const },
  { id: "lex-6", label: "深吸一口气", pattern: "深吸.{0,18}?一口气", tag: "filler" as const },
  { id: "lex-7", label: "绷紧的弦", pattern: "(绷紧|紧绷)的弦", tag: "cliche" as const },
  { id: "lex-8", label: "石子落湖", pattern: "石子.{0,18}?湖", tag: "cliche" as const },
  { id: "lex-9", label: "空气凝固", pattern: "空气.{0,18}?凝固", tag: "cliche" as const },
  { id: "lex-10", label: "漏了一拍", pattern: "漏了一拍", tag: "cliche" as const },
  { id: "lex-11", label: "仿佛静止", pattern: "仿佛.{0,18}?静止", tag: "cliche" as const },
  { id: "lex-12", label: "不是而是", pattern: "不是.{0,18}?而是", tag: "cliche" as const },
  { id: "lex-17", label: "四肢百骸", pattern: "四肢百骸", tag: "cliche" as const },
  { id: "lex-18", label: "生理性", pattern: "生理性", tag: "cliche" as const },
  { id: "lex-19", label: "薄茧", pattern: "薄茧", tag: "cliche" as const },
  { id: "lex-20", label: "像只小兽", pattern: "像只[^，。；！？\\n]{0,8}?小兽", tag: "cliche" as const },
  { id: "lex-21", label: "取而代之", pattern: "取而代之", tag: "filler" as const },
  { id: "lex-22", label: "不容置疑", pattern: "不容(置疑|分说)", tag: "cliche" as const },
  { id: "lex-23", label: "死死", pattern: "死死", tag: "cliche" as const },
  { id: "lex-24", label: "严丝合缝", pattern: "严丝合缝", tag: "cliche" as const },
  { id: "lex-25", label: "毫无保留", pattern: "毫无保留", tag: "cliche" as const },
  { id: "lex-26", label: "溺水浮木", pattern: "(溺水|浮木)", tag: "cliche" as const },
  { id: "lex-27", label: "弓起", pattern: "弓起", tag: "cliche" as const },
  { id: "lex-28", label: "头皮发麻", pattern: "头皮发麻", tag: "cliche" as const },
  { id: "lex-31", label: "不可思议", pattern: "不可思议", tag: "cliche" as const },
  { id: "lex-32", label: "惊心动魄", pattern: "惊心动魄", tag: "cliche" as const },
  // 频次上限：单次自然，刷屏发腻
  { id: "lex-13", label: "破折号", pattern: "——", tag: "density" as const, max: 1 },
  { id: "lex-14", label: "书面比喻", pattern: "(仿佛|宛如|犹如)", tag: "density" as const, max: 1.5 },
  { id: "lex-15", label: "修饰副词", pattern: "(微微|轻轻|缓缓)", tag: "density" as const, max: 1.5 },
  { id: "lex-16", label: "彻底", pattern: "彻底", tag: "density" as const, max: 1 },
  { id: "lex-29", label: "抽象量词", pattern: "(一丝|一抹|一股|一阵)", tag: "density" as const, max: 1.5 },
  {
    id: "lex-30",
    label: "口语比喻",
    pattern: "(像[^，。；！？\\n]{1,12}?一样|似地)",
    tag: "density" as const,
    max: 1.5,
  },
]

const polish = {
  echo: true,
  judges: [
    {
      id: "judge-hook",
      label: "迎合式结尾钩子",
      scope: "tail" as const,
      enabled: false,
      judge:
        "结尾是否存在刻意迎合玩家的互动式反问、二选一选项或游戏化预告（如「好不好？」「不知道下一个会是谁呢？」）？",
    },
    {
      id: "judge-ending",
      label: "结尾强行升华",
      scope: "tail" as const,
      enabled: false,
      judge: "结尾是否存在强行抒情升华、空泛哲理总结或预告式套话（如「或许这就是……」「一切才刚刚开始」）？",
    },
    {
      id: "judge-mindread",
      label: "替玩家下心理结论",
      scope: "paragraph" as const,
      enabled: false,
      judge:
        "叙述者是否越权替玩家角色（你/我）直接下心理定论或灌输情绪（如「你心里很清楚」「一股莫名的不安涌上心头」）？",
    },
  ],
}

// oxlint-disable-next-line tavern/no-id-assertion -- the built-in pack name is a nonempty trimmed literal.
export const createStarterPack = (id: PackId = "starter" as PackId): Layer => ({
  id,
  name: "基础写作包",
  // the player is 你, the narrator restates their line before the reaction and writes nothing they did not give
  // (without the last, Haiku wrote the player's answer to the confession for them)
  entries: [
    { id: "language", title: "语言", text: "使用自然、舒展的现代中文写作。", activation: "always" },
    {
      id: "narration",
      title: "叙事",
      text: [
        "- 设定里的外貌、身材、数值与性格标签，通过衣着细节、肢体动作、视线落差和对白带出，不照抄档案原词。",
        "- 角色不必默认从容冷静或游刃有余，按各自处境写出犹豫、嘴硬、紧张、失态等真实反应。",
        "- 叙事贴近具体可见的动作与感官事实，少用抽象总结替读者下结论。",
      ].join("\n"),
      activation: "always",
    },
    {
      id: "intimacy",
      title: "NSFW",
      text: [
        "- NSFW 场景放慢节奏，留足试探、前戏与过程互动，不仓促一轮写完。",
        "- 身体与性爱动作采用直白具体的白描，不对性器或快感套用夸张比喻。",
        "- 角色在性爱中保持原本性格与神志，不将极端痉挛、崩溃或瞬间堕落当作默认反应。",
        "- 未经玩家明确示意，不替玩家角色决定高潮或射精。",
      ].join("\n"),
      activation: "always",
    },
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
  polish,
})
