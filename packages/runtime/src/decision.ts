import { LO, HI, LOOKUP } from "./decision-thresholds.ts"
export { LO, HI, LOOKUP } from "./decision-thresholds.ts"
// Typed questions for lookup, record, theater and polish.
//
// This module is pure and the client reads its thresholds (inspector.tsx): it imports TYPES ONLY from the provider.
// A value import here pulls the whole provider package, Node-only code included, into the browser (a white page,
// #180); client test/imports.test.ts holds the line.
import type { DecisionMode, Question, ScoreQuestion } from "@effect-tavern/provider"
import type { Unit } from "./context.ts"
import { sectionTitle } from "./lore.ts"
import { POLISH_GUIDE, type BuiltinTag, type Target } from "./polish.ts"
import { tag } from "./request.ts"
export const TOP = 8 // read_context's per-call cap

// The questions, each followed by the unit's title, the rule or the entry's text. Measured in Chinese by server
// bin/decision-lookup.ts (#168), decision-replay.ts and decision-probe.ts; kept as measured.
const LOOKUP_ASK = "<input> 本轮的言行或要求，是否点名、询问或正面牵涉下面这项（明确说不用或无关的选否）？\n"
// An author's own criterion (#314: an on_demand entry's or an automatic theater's `judge`), over the same scene + input.
const JUDGE_ASK = "依据 <scene> 与 <input>，下面这条判据是否成立？\n判据："
/** One answered question as the trace row shows it: its label and its probability (null: none came back); `read`: a
 *  lookup unit the host then delivered (by id: two units may share a title); `band`: the thresholds it was read
 *  against when they are not the stage's own; `choice`: the option a choice question took; `score`: a score's reading
 *  on its scale. A row stored before these fields reads as before. */
export interface Line {
  label: string
  p: number | null
  read?: true
  band?: readonly [number, number]
  choice?: string
  score?: { readonly value: number; readonly scale: number }
}

/** The scene's prose ("" leaves the tag out), then `<input>`: the line and the note. */
const sceneState = (scene: string, input: { text?: string; note?: string }, direction?: string) => {
  const line = [input.text, !direction && input.note && `Player note: ${input.note}`].filter(Boolean).join("\n")
  return [scene && tag("scene", scene), line && tag("input", line), direction && tag("stage_directions", direction)]
    .filter(Boolean)
    .join("\n\n")
}

const boolQ = (instructions: string, criteria?: { readonly true: string; readonly false: string }): Question =>
  criteria ? { type: "boolean", instructions, criteria } : { type: "boolean", instructions }

const boolLines = <T>(
  answers: Readonly<Record<string, unknown>>,
  items: readonly T[],
  key: (item: T, i: number) => string,
  label: (item: T, i: number) => string,
  band?: readonly [number, number] | ((item: T) => readonly [number, number] | undefined),
): Line[] =>
  items.map((item, i) => {
    const b = typeof band === "function" ? band(item) : band
    return { label: label(item, i), p: probabilityOf(answers[key(item, i)]), ...(b && { band: b }) }
  })

/** Lookup's state (the full parent scene, then `<input>`) and one boolean question per catalog unit (`u<i>`): an unread
 *  entry's face, or an unread section of a held one: LOOKUP_ASK and the unit's title, or JUDGE_ASK and the entry's own
 *  `judge` when it has one. `scene` is the parent turn's prose. */
export const lookupQuestions = (o: {
  scene: string
  input: { text?: string; note?: string }
  units: readonly Unit[]
}): {
  state: string
  questions: Record<string, Question>
  asked: { resourceId: string; label: string; judge?: string }[]
} => {
  const asked = askedOf(o.units)
  return {
    state: sceneState(o.scene, o.input),
    questions: Object.fromEntries(
      asked.map((u, i) => [`u${i}`, boolQ(u.judge ? `${JUDGE_ASK}${u.judge}` : `${LOOKUP_ASK}${u.label}`)]),
    ),
    asked,
  }
}
const unitLabel = (u: Unit) => [u.title, u.summary].filter(Boolean).join(" — ") || u.excerpt || ""
// an unread entry's face (with optional front-matter summary), or the unread sections of a face the request holds
const askedOf = (units: readonly Unit[]): { resourceId: string; label: string; judge?: string }[] =>
  units.flatMap((u) =>
    u.resident
      ? (u.sections ?? []).map((s) => ({ resourceId: s.resourceId, label: sectionTitle(u.title, unitLabel(s)) }))
      : [{ resourceId: u.resourceId, label: unitLabel(u), ...(u.judge && { judge: u.judge }) }],
  )
/** The answers read back per unit (`asked` order) and what to read: over `LOOKUP` (a judged unit: over `HI`), highest
 *  first, at most `TOP` ids;
 *  the lines to be read are marked. `ids` is undefined when an answer has no probability: the pass does not settle
 *  then. */
export const lookupSelect = (
  answers: Readonly<Record<string, unknown>>,
  units: readonly Unit[],
): { lines: Line[]; ids?: string[] } => {
  const asked = askedOf(units)
  const lines = boolLines(
    answers,
    asked,
    (_, i) => `u${i}`,
    (u) => u.label,
    (u) => (u.judge ? [HI, HI] : undefined),
  )
  if (lines.some((l) => l.p === null)) return { lines }
  const picked = asked
    .map((_, i) => i)
    .filter((i) => lines[i].p! > (asked[i].judge ? HI : LOOKUP))
    .sort((a, b) => lines[b].p! - lines[a].p!)
    .slice(0, TOP)
  return {
    lines: lines.map((l, i) => (picked.includes(i) ? { ...l, read: true as const } : l)),
    ids: picked.map((i) => asked[i].resourceId),
  }
}

/** An automatic theater's gate (#314): the state (this turn's prose, its input) and one boolean question per judged
 *  theater, keyed by its product id: JUDGE_ASK and its `judge`. */
export const theaterQuestions = (o: {
  scene: string
  input: { text?: string; note?: string }
  direction?: string
  products: readonly { id: string; judge?: string }[]
}): { state: string; questions: Record<string, Question> } => ({
  state: sceneState(o.scene, o.input, o.direction),
  questions: Object.fromEntries(o.products.map((x) => [x.id, boolQ(`${JUDGE_ASK}${x.judge ?? ""}`)])),
})
/** The answers read back per theater, and the ones to skip: only a clear no (under `LO`); a middle answer, a clear
 *  yes or no probability generates as without a judge. */
export const theaterSkips = (
  answers: Readonly<Record<string, unknown>>,
  products: readonly { id: string; label?: string }[],
): { lines: Line[]; skip: string[] } => {
  const lines = boolLines(
    answers,
    products,
    (x) => x.id,
    (x) => x.label ?? x.id,
    [LO, LO],
  )
  return { lines, skip: products.filter((_, i) => (lines[i].p ?? 1) < LO).map((x) => x.id) }
}

export const probabilityOf = (a: unknown): number | null => {
  const x = (a as { probability?: unknown } | undefined)?.probability
  return typeof x === "number" ? x : null
}
// ───────── record: readouts settled without the tool loop (#314) ─────────
const READOUT_ASK =
  "只按 <scene> 里已经写定的事作答，不按意图或接下来可能发生的事；<scene> 没有确立变化的，按没有变化作答。\n问题："
/** A readout as record asks it (card.ts `shown`): its form, its question and each answer's id and text. */
export interface ShownReadout {
  id: string
  kind: "choice" | "boolean" | "score"
  text: string
  options: readonly { id: string; text: string }[]
}
/** The node's line and prose as state, and one question per asked readout (`r<i>`) in its own form: a choice over its
 *  option ids, a boolean, a score over its levels. */
export const readoutQuestions = (o: {
  scene: string
  input: { text?: string; note?: string }
  direction?: string
  asked: readonly ShownReadout[]
}): { state: string; questions: Record<string, Question> } => ({
  state: sceneState(o.scene, o.input, o.direction),
  questions: Object.fromEntries(
    o.asked.map((q, i): [string, Question] => {
      const instructions = READOUT_ASK + q.text
      if (q.kind === "boolean") return [`r${i}`, boolQ(instructions)]
      if (q.kind === "score")
        return [
          `r${i}`,
          {
            type: "score",
            instructions,
            criteria: q.options.map((x) => x.text) as unknown as ScoreQuestion["criteria"],
          }, // a score has 2+ levels (card.ts)
        ]
      return [
        `r${i}`,
        { type: "choice", instructions, criteria: Object.fromEntries(q.options.map((x) => [x.id, x.text])) },
      ]
    }),
  ),
})
type Answered = { choice?: unknown; probabilities?: Record<string, unknown>; score?: unknown; scale?: unknown }
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null)
/** A choice answer's option and that option's probability (null: none came back, as from an LLM-mode model). */
const chosen = (a: unknown) => {
  const n = a as Answered | undefined
  const c = typeof n?.choice === "string" ? n.choice : undefined
  return { c, x: c === undefined ? null : num(n?.probabilities?.[c]) }
}
/** The readouts' answers as the node stores them, when every one is clear: a choice taken at HI or above (an LLM's
 *  structured choice as it stands: it gives no probabilities), a boolean under LO or over HI, a score rounded to its
 *  level. Anything else (`answers` undefined) goes to record's tool loop, which asks them all. */
export const readoutSelect = (
  answers: Readonly<Record<string, unknown>>,
  asked: readonly ShownReadout[],
  mode: DecisionMode,
): { lines: Line[]; answers?: Record<string, string> } => {
  const read = asked.map((q, i): { line: Line; answer?: string } => {
    const a = answers[`r${i}`] as Answered | undefined
    if (q.kind === "boolean") {
      const x = probabilityOf(a)
      return {
        line: { label: q.text, p: x },
        answer: x === null ? undefined : x < LO ? "false" : x > HI ? "true" : undefined,
      }
    }
    if (q.kind === "score") {
      const v = num(a?.score)
      const level = v === null ? undefined : String(Math.round(v))
      return {
        line: { label: q.text, p: null, ...(v !== null && { score: { value: v, scale: q.options.length - 1 } }) },
        answer: q.options.some((x) => x.id === level) ? level : undefined,
      }
    }
    const { c, x } = chosen(a)
    const clear = c !== undefined && q.options.some((o) => o.id === c) && (mode === "llm" || (x ?? 0) >= HI)
    return {
      line: { label: q.text, p: x, band: [HI, HI], ...(c !== undefined && { choice: c }) },
      answer: clear ? c : undefined,
    }
  })
  const lines = read.map((r) => r.line)
  return read.every((r) => r.answer !== undefined)
    ? { lines, answers: Object.fromEntries(asked.map((q, i) => [q.id, read[i].answer!])) }
    : { lines }
}

// ───────── polish: false-positive gate & optional semantic judges (#267 / #314) ─────────
export interface PolishSpanTarget {
  readonly id: string
  readonly start: number
  readonly end: number
  readonly hits: readonly string[]
  readonly tags: readonly BuiltinTag[]
  readonly notes?: readonly string[]
}
export interface PolishJudgeRule {
  readonly id: string
  readonly label: string
  readonly judge: string
  readonly scope?: "tail" | "paragraph"
}

const POLISH_GATE_CRITERIA = {
  true: "违反作者规则或属于高频套路修辞、刻板微表情、抽象煽情、无意义填充动作，删改后更自然。",
  false: "未违反作者规则，属于具体物理动作、字面事实或贴合当下场景的自然描写，不应误判。",
} as const

/** False-positive gate for lexicon hits (native decision only): asks whether each hit in `<draft>` is genuinely
 *  cliché/slop rather than natural physical or literal usage. */
export const polishGateQuestions = (o: {
  prose: string
  targets: readonly PolishSpanTarget[]
}): { state: string; questions: Record<string, Question> } => {
  const parts: string[] = []
  let at = 0
  o.targets.forEach((t, i) => {
    parts.push(o.prose.slice(at, t.start), `<t id="t${i}">`, o.prose.slice(t.start, t.end), "</t>")
    at = t.end
  })
  parts.push(o.prose.slice(at))
  return {
    state: tag("draft", parts.join("")),
    questions: Object.fromEntries(
      o.targets.map((t, i) => {
        const reason = t.tags.map((tag) => POLISH_GUIDE[tag].split("：")[0]).join("；")
        const hintNote = reason ? `（作者标注类别：${reason}）` : ""
        return [
          `t${i}`,
          boolQ(
            `结合 <draft> 的上下文，判断 <t id="t${i}"> 中的「${t.hits.join("、")}」${hintNote}是否确实违反规则或属于套路化、空洞生硬的写法（而不是贴合具体物理动作或语境的自然写法）？`,
            POLISH_GATE_CRITERIA,
          ),
        ]
      }),
    ),
  }
}

/** Keeps every target except those clearly natural (`p < LO`); middle, high, or missing probability stays. */
export const polishGateFilter = <T extends PolishSpanTarget>(
  answers: Readonly<Record<string, unknown>>,
  targets: readonly T[],
): { lines: Line[]; value: T[] } => {
  const lines = boolLines(
    answers,
    targets,
    (_, i) => `t${i}`,
    (t) => t.hits.join("、"),
    [LO, LO],
  )
  return { lines, value: targets.filter((_, i) => (lines[i].p ?? 1) >= LO) }
}

export const paragraphSpans = (text: string): { start: number; end: number; text: string }[] => {
  const out: { start: number; end: number; text: string }[] = []
  const re = /[^\n]+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m[0].trim()) out.push({ start: m.index, end: m.index + m[0].length, text: m[0] })
  }
  return out
}

const POLISH_JUDGE_CRITERIA = {
  true: "确实存在上述问题。",
  false: "不存在上述问题（或仅出现在人物台词内、或属于具体扎实的描写）。",
} as const

const judgeTarget = (
  index: number,
  span: { start: number; end: number },
  fired: readonly PolishJudgeRule[],
): Target => ({
  id: `hit-${index}`,
  start: span.start,
  end: span.end,
  hits: fired.map((j) => j.label),
  tags: [],
  notes: fired.map((j) => `${j.label}：${j.judge}`),
})

/** Tail-scoped semantic polish checks: sends only the last 2 paragraphs (fast, bypasses mid-turn NSFW blocks). */
export const polishTailQuestions = (o: {
  prose: string
  judges: readonly PolishJudgeRule[]
}): { state: string; questions: Record<string, Question>; lastPara: { start: number; end: number } | undefined } => {
  const paras = paragraphSpans(o.prose)
  const lastPara = paras.at(-1)
  return {
    state: tag(
      "draft",
      paras
        .slice(-2)
        .map((x) => x.text)
        .join("\n\n"),
    ),
    lastPara: lastPara ? { start: lastPara.start, end: lastPara.end } : undefined,
    questions: Object.fromEntries(
      o.judges.map((j, i) => [
        `j${i}`,
        boolQ(`只评判 <draft> 的结尾部分（忽略对话引号内人物说的话）：${j.judge}`, POLISH_JUDGE_CRITERIA),
      ]),
    ),
  }
}

export const polishTailTargets = (
  answers: Readonly<Record<string, unknown>>,
  judges: readonly PolishJudgeRule[],
  lastPara: { start: number; end: number } | undefined,
): { lines: Line[]; value: Target[] } => {
  const lines = boolLines(
    answers,
    judges,
    (_, i) => `j${i}`,
    (j) => j.label,
    [HI, HI],
  )
  const fired = lastPara ? judges.filter((_, i) => (lines[i].p ?? 0) > HI) : []
  return { lines, value: lastPara && fired.length ? [judgeTarget(1, lastPara, fired)] : [] }
}

const MAX_JUDGE_PARAS = 12

/** Group paragraphs into at most `MAX_JUDGE_PARAS` contiguous chunks so long turns never silently drop trailing paragraphs. */
const chunkParagraphs = (prose: string): { start: number; end: number; text: string }[] => {
  const all = paragraphSpans(prose)
  if (all.length <= MAX_JUDGE_PARAS) return all
  const chunks: { start: number; end: number; text: string }[] = []
  for (let i = 0; i < MAX_JUDGE_PARAS; i++) {
    const from = Math.floor((i * all.length) / MAX_JUDGE_PARAS)
    const to = Math.floor(((i + 1) * all.length) / MAX_JUDGE_PARAS)
    if (from >= to) continue
    const start = all[from].start
    const end = all[to - 1].end
    chunks.push({ start, end, text: prose.slice(start, end) })
  }
  return chunks
}

/** Paragraph-scoped semantic polish checks: asks per paragraph (or contiguous chunk when >12 paragraphs) in one batch call. */
export const polishParagraphQuestions = (o: {
  prose: string
  judges: readonly PolishJudgeRule[]
}): { state: string; questions: Record<string, Question>; paras: { start: number; end: number }[] } => {
  const paras = chunkParagraphs(o.prose)
  return {
    state: tag("draft", paras.map((x, i) => `<p id="p${i + 1}">\n${x.text}\n</p>`).join("\n\n")),
    questions: Object.fromEntries(
      o.judges.flatMap((j, ji) =>
        paras.map((_, pi): [string, Question] => [
          `j${ji}_p${pi}`,
          boolQ(
            `只评判 <p id="p${pi + 1}"> 这一段（其余段落仅作上下文，忽略对话引号内人物说的话）：${j.judge}`,
            POLISH_JUDGE_CRITERIA,
          ),
        ]),
      ),
    ),
    paras: paras.map(({ start, end }) => ({ start, end })),
  }
}

export const polishParagraphTargets = (
  answers: Readonly<Record<string, unknown>>,
  judges: readonly PolishJudgeRule[],
  paras: readonly { start: number; end: number }[],
): { lines: Line[]; value: Target[] } => {
  const pairs = judges.flatMap((j, ji) => paras.map((_, pi) => ({ j, ji, pi })))
  const lines = boolLines(
    answers,
    pairs,
    (x) => `j${x.ji}_p${x.pi}`,
    (x) => `${x.j.label}#p${x.pi + 1}`,
    [HI, HI],
  )
  const byPara = new Map<number, PolishJudgeRule[]>()
  pairs.forEach(({ j, pi }, i) => {
    if ((lines[i].p ?? 0) > HI) (byPara.get(pi) ?? byPara.set(pi, []).get(pi)!).push(j)
  })
  const value = [...byPara.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([pi, fired], n) => judgeTarget(n + 1, paras[pi], fired))
  return { lines, value }
}
