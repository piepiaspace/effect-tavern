// x18n (#67): the static side of src/i18n.ts. `vp run verify` runs `x18n check`: a `t()` key not in zh-CN.ts, a key
// no code reads, a key en.ts lacks, a `{hole}` the English drops, a glossary term rendered another way. Our own
// `t()` has no preset, so the `{name}` placeholder syntax is declared here (without it placeholder-mismatch is a
// no-op; a counted hole `{n|node|nodes}` is the placeholder `n`), and hard-string detection is told what is not a word: selectors, icon paths, HTTP verbs, storage keys,
// the shader in dust.ts, the rule DSL of phrase.ts (and / or / not are the card's grammar, not the chrome's).
const braces = {
  id: "braces",
  example: "{name}",
  find: (value: string) =>
    [...value.matchAll(/\{(\w+)(?:\|[^|{}]*\|[^|{}]*)?\}/g)].map((m) => ({
      syntax: "braces",
      text: m[0],
      name: m[1],
      range: { start: m.index, end: m.index + m[0].length },
    })),
}
export default {
  sourceLocale: "zh-CN",
  locales: ["zh-CN", "en"],
  resources: [{ pattern: "src/locales/{locale}.ts" }],
  usage: {
    include: ["src/**/*.{ts,tsx}"],
    exclude: ["src/locales/**"],
    calls: [{ callee: "t" }],
    // keys a table holds as data and `t()` reads where the word is drawn (the switches, the tabs, the stages, the
    // phases, the card page's spec rows, the shelf query's facet words, the refused rows' and URLs' sentences by code,
    // what the shelf or a card library refused by code and a library card's key by its state, the workshop's notice
    // by why a save did not go through, a failed turn's words by its fault code, the theme key's name by
    // its pick):
    // used, though no call names them
    keysInUse: [
      "writing.kind*",
      "writing.tab*",
      "models.effort*",
      "settings.stage*",
      "settings.slot*",
      "settings.providers",
      "settings.routing",
      "settings.templates",
      "settings.personas",
      "settings.packs",
      "settings.cards",
      "cards.exists",
      "cards.inUse",
      "cards.invalid",
      "cards.unreadable",
      "cards.isCard",
      "cards.linkUnreadable",
      "cards.tooLarge",
      "cards.install",
      "cards.installed",
      "cards.update",
      "cards.replace",
      "workshop.refused",
      "workshop.failed",
      "workshop.changed",
      "app.phase*",
      "app.waiting",
      "card.spec*",
      "card.facet*",
      "providers.url*",
      "fault.*",
      "side.theme*",
    ],
  },
  plugins: [{ name: "tavern", placeholders: [braces] }],
  glossary: [
    // the same in every language: proper names of the wire and the app, and the unit the size readings count in
    { term: "effect-tavern", doNotTranslate: true },
    { term: "tokens", doNotTranslate: true },
    { term: "JSON Schema", doNotTranslate: true },
    { term: "JSON Object", doNotTranslate: true },
    { term: "Tool Call", doNotTranslate: true },
    { term: "Base URL", doNotTranslate: true },
    {
      term: "记录",
      translations: { en: "Record" },
      forms: { en: ["record"] },
      note: "the per-turn ledger panel; never 摘要 (a product) or 场外 (the channel)",
    },
    { term: "换一版", translations: { en: "Swipe" }, forms: { en: ["swipe"] } },
    { term: "重写", translations: { en: "Reword" }, forms: { en: ["reword"] } },
    { term: "状态", translations: { en: "Status" }, forms: { en: ["status", "state"] }, note: "what the world is now" },
    { term: "选项", translations: { en: "Options" }, forms: { en: ["option"] } },
    { term: "时间线", translations: { en: "Timeline" } },
    { term: "检查器", translations: { en: "Inspector" } },
    { term: "人设", translations: { en: "Persona" }, forms: { en: ["persona"] } },
    // the vocabulary: one word per concept. The source is zh-CN, so a term is the Chinese word
    // and the check asks the English under it to hold the translation (or one of its forms, matched at a word's start)
    {
      term: "场外",
      translations: { en: "Note" },
      forms: { en: ["note"] },
      note: "the note channel; 场外指导 only as a hit label",
    },
    { term: "场内", translations: { en: "In story" } },
    {
      term: "卡库",
      translations: { en: "library" },
      forms: { en: ["Library", "library"] },
      note: "a card library: a place cards are taken from, never the install's own cards (those are the shelf)",
    },
    { term: "叙事者", translations: { en: "narrator" } },
    { term: "轮", translations: { en: "turn" }, forms: { en: ["turn"] }, note: "a turn's depth; never 回合" },
    {
      term: "节点",
      translations: { en: "node" },
      forms: { en: ["node"] },
      note: "a version on the tree: Timeline and Inspector only",
    },
    { term: "主线", translations: { en: "main line" } },
    { term: "检索", translations: { en: "Lookup" }, forms: { en: ["lookup", "looking up"] }, note: "the lookup stage" },
    { term: "判定", translations: { en: "Decide" }, forms: { en: ["decid"] }, note: "the decide stage" },
    { term: "导演", translations: { en: "Direct" }, forms: { en: ["direct"] }, note: "the direct stage" },
    { term: "叙事", translations: { en: "Narrate" }, forms: { en: ["narrat"] }, note: "the narrate stage" },
    {
      term: "校验",
      translations: { en: "Check" },
      forms: { en: ["check"] },
      note: "the check stage; not 检查 (the Inspector's word)",
    },
    { term: "润色", translations: { en: "Polish" }, forms: { en: ["polish"] }, note: "the polish stage" },
    {
      term: "结算",
      translations: { en: "Settle" },
      forms: { en: ["settl"] },
      note: "the record stage; 记录 is the panel",
    },
    { term: "小剧场", translations: { en: "Theater" }, forms: { en: ["theater"] } },
    { term: "禁词", translations: { en: "banned phrase" }, forms: { en: ["banned phrase"] } },
    { term: "格式键", translations: { en: "format key" }, forms: { en: ["format key"] } },
    { term: "按需", translations: { en: "On demand" }, forms: { en: ["on-demand"] } },
    { term: "每轮", translations: { en: "Every turn" } },
    { term: "默认模型", translations: { en: "Default model" } },
    { term: "主模型", translations: { en: "Main model" }, forms: { en: ["main"] }, note: "跟随主模型 is Follow main" },
    { term: "跟随主模型", translations: { en: "Follow main" } },
  ],
  checks: { "hard-string": "error", glossary: "error", "unused-key": "error", "missing-translation": "error" },
  extract: {
    keygen: "empty",
    // not words of the chrome: selectors, icon paths, HTTP verbs, storage keys; glyph marks (HEAD, →leaf, a count's
    // unit letter), the automation banner, the vault's two protocol names, and ago()'s "刚刚" (locale-driven already)
    ignore: [
      "/^[.#\\[]/",
      "/^~icons\\//",
      "/^(GET|POST|PUT|DELETE|PATCH)$/",
      "/^(theme|locale)$/",
      "HEAD",
      "→leaf",
      "v",
      "c",
      "T",
      "automation",
      "Bearer Token",
      "API Key Header",
      "刚刚",
    ],
    ignoreByFile: {
      "src/dust.ts": ["/.*/"],
      "src/phrase.ts": ["/.*/"],
      "src/probe.ts": ["no probe"],
      // transport failures, not words of the chrome: a body that is not JSON, a response with no stream
      "src/response.ts": ["/invalid JSON/"],
      "src/wire.ts": ["missing event stream", "incomplete event stream"],
      "src/pack-transfer.tsx": ["/Missing selected item in/"],
      "src/home.tsx": ["/.*/"],
    },
    templates: [
      { template: '{t("{key}"{args})}', kinds: ["jsx-text"], imports: ['import { t } from "./i18n.ts"'] },
      { template: '{attr}={t("{key}"{args})}', kinds: ["jsx-attribute"], imports: ['import { t } from "./i18n.ts"'] },
      { template: 't("{key}"{args})', kinds: ["js-string", "js-template"], imports: ['import { t } from "./i18n.ts"'] },
    ],
  },
}
