// The logbook's words, Chinese by default and English under TAVERN_LANG=en. Full mode is the Inspector's terminal twin, so
// its action, pill, hairline and live-row labels match the client's Inspector wording while staying self-contained in
// server (never importing packages/client). A stage is named by its phase id, as the Inspector's row names it; numbers are
// the Inspector's glyphs (↑ ↓ ↻ +), never words. The banner, a host that did not start and a log file that cannot be
// written are the host's own lines (`host`).
import type { ObservedAction } from "@effect-tavern/runtime/src/story-turn.ts"
import type { Lang } from "../term/index.ts"

/** What a turn's line calls the action: its kind, or "theater" for a theater product asked for on a node. */
export type Doing = ObservedAction["kind"] | "theater" | "chat"

export interface Words {
  /** An action that is not an ordinary new turn, by the client's word for it. */
  action: Partial<Record<Doing, string>>
  precheck: string
  escalate: string
  exhausted: string
  failed: string
  stopped: string
  /** lookup or direct failed and the turn went on without it */
  degraded: string
  /** upstream cut the prose off; the part written was kept */
  truncated: string
  skipped: string
  booleanQuestion: string
  question: string
  breakpoint: string
  json: string
  chars: (n: number) => string
  waiting: string
  noResponse: string
  host: {
    banner: { address: string; data: string; model: string; stop: string }
    didNotStart: string
    fileBroken: (dir: string, why: string) => string
    traceBroken: (why: string) => string
  }
}

/** A counted hole as the client's `t` fills it (client i18n.ts): `{n}`, or `{n|one|other}` by `Intl.PluralRules`. */
const counted = (template: string, locale: string) => (n: number) =>
  template.replace(/\{n(?:\|([^|{}]*)\|([^|{}]*))?\}/g, (_, one?: string, other?: string) =>
    one === undefined ? String(n) : `${n} ${new Intl.PluralRules(locale).select(n) === "one" ? one : other}`,
  )

export const words: Record<Lang, Words> = {
  zh: {
    action: {
      swipe: "换一版",
      reword: "重写",
      edit: "编辑",
      runStage: "重试",
      theater: "小剧场",
      greet: "开始",
      motifs: "提取意象",
      dream: "整理笔记",
      media: "生成插画与配音",
      setNote: "编辑笔记",
      forgetNote: "归档笔记",
      skipStage: "跳过",
    },
    precheck: "预检",
    escalate: "转交",
    exhausted: "超出预算",
    failed: "失败",
    stopped: "已停止",
    degraded: "失败，已跳过继续",
    truncated: "正文被中途截断，已保留写出的部分",
    skipped: "已跳过",
    booleanQuestion: "判断题",
    question: "决策问题",
    breakpoint: "断点",
    json: "JSON",
    chars: counted("{n} 字", "zh-CN"),
    waiting: "等待中",
    noResponse: "未收到响应",
    host: {
      banner: { address: "地址", data: "数据", model: "模型", stop: "停止" },
      didNotStart: "Effect Tavern 没有启动",
      fileBroken: (dir, why) => `日志文件写不进 ${dir} (${why})，故事照常进行`,
      traceBroken: (why) => `这一轮的调用记录没存进数据库 (${why})，正文照常保存`,
    },
  },
  en: {
    action: {
      swipe: "Swipe",
      reword: "Reword",
      edit: "Edit",
      runStage: "Retry",
      theater: "Theater",
      greet: "Begin",
      motifs: "Gather motifs",
      dream: "Organize notes",
      media: "Make media",
      setNote: "Edit note",
      forgetNote: "Archive note",
      skipStage: "Skip",
    },
    precheck: "pre-check",
    escalate: "escalated",
    exhausted: "over budget",
    failed: "failed",
    stopped: "stopped",
    degraded: "failed, went on without it",
    truncated: "prose cut off upstream; the part written was kept",
    skipped: "skipped",
    booleanQuestion: "Yes/no question",
    question: "Decision question",
    breakpoint: "breakpoint",
    json: "JSON",
    chars: counted("{n|char|chars}", "en"),
    waiting: "Waiting",
    noResponse: "No response received",
    host: {
      banner: { address: "address", data: "data", model: "model", stop: "stop" },
      didNotStart: "Effect Tavern did not start",
      fileBroken: (dir, why) => `cannot write the log file in ${dir} (${why}); stories go on`,
      traceBroken: (why) => `this turn's call trace was not saved (${why}); the turn itself is saved`,
    },
  },
}
