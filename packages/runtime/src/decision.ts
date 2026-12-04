import { LO, HI, LOOKUP } from "./decision-thresholds.ts"
export { LO, HI, LOOKUP } from "./decision-thresholds.ts"
// The decision model in front of check (#171) and lookup (#168): a judgement asked as typed yes/no questions, answered
// with probabilities and no prose. For check the LLM check stays the definition: this pass only settles a turn whose
// every answer is clear, and never triggers a rewrite by itself (session.ts `check`). For lookup it selects from a
// complete catalog (context.ts `catalog`) and settles the stage alone. One builder per stage for the turn and the
// instruments (server bin/decision-replay.ts, decision-probe.ts, decision-lookup.ts), so what they measure is what the
// turn sends; one runner (session.ts `decisionPass`) for the stage event, the call, the fallback and the trace row.
//
// This module is pure and the client reads its thresholds (inspector.tsx): it imports TYPES ONLY from the provider.
// A value import here pulls the whole provider package, Node-only code included, into the browser (a white page,
// #180); client test/imports.test.ts holds the line.
import type { DecisionMode, Question, ScoreQuestion } from "@effect-tavern/provider"
import type { Unit } from "./context.ts"
import { sectionTitle } from "./lore.ts"
import { tag } from "./request.ts"
export const TOP = 8 // read_context's per-call cap

// The questions, each followed by the unit's title, the rule or the entry's text. Measured in Chinese by server
// bin/decision-lookup.ts (#168), decision-replay.ts and decision-probe.ts; kept as measured.
const LOOKUP_ASK = "<input> 本轮的言行或要求，是否点名、询问或正面牵涉下面这项（明确说不用或无关的选否）？\n"
// An author's own criterion (#314: an on_demand entry's or an automatic theater's `judge`), over the same scene + input.
const JUDGE_ASK = "依据 <scene> 与 <input>，下面这条判据是否成立？\n判据："
const RULE_ASK = "只评判 <draft> 里的正文；<world> 只是背景，不算正文。<draft> 是否违反了下面这条规则？\n规则："
const OPEN_ASK =
  "只看 <draft> 里的正文，<world> 只是背景。正文是否向读者传达了下面这条设定的实质内容？转述或清楚的暗示都算，只是气氛相近不算。\n设定："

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
const sceneState = (scene: string, input: { text?: string; note?: string }) =>
  [
    scene && tag("scene", scene),
    tag("input", [input.text, input.note && `Player note: ${input.note}`].filter(Boolean).join("\n")),
  ]
    .filter(Boolean)
    .join("\n\n")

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
      asked.map((u, i) => [
        `u${i}`,
        { type: "boolean", instructions: u.judge ? `${JUDGE_ASK}${u.judge}` : `${LOOKUP_ASK}${u.label}` },
      ]),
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
  const lines: Line[] = asked.map((u, i) => ({ label: u.label, p: p(answers[`u${i}`]) }))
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
  products: readonly { id: string; judge?: string }[]
}): { state: string; questions: Record<string, Question> } => ({
  state: sceneState(o.scene, o.input),
  questions: Object.fromEntries(
    o.products.map((p) => [p.id, { type: "boolean", instructions: `${JUDGE_ASK}${p.judge ?? ""}` }]),
  ),
})
/** The answers read back per theater, and the ones to skip: only a clear no (under `LO`); a middle answer, a clear
 *  yes or no probability generates as without a judge. */
export const theaterSkips = (
  answers: Readonly<Record<string, unknown>>,
  products: readonly { id: string; label?: string }[],
): { lines: Line[]; skip: string[] } => {
  const lines = products.map((x) => ({ label: x.label ?? x.id, p: p(answers[x.id]) }))
  return { lines, skip: products.filter((_, i) => (lines[i].p ?? 1) < LO).map((x) => x.id) }
}

/** The state (`<world>` + `<draft>`) and one boolean question per guard rule (`g<i>`: violated?) and per open entry id
 *  (`o<i>`, in first-appearance order: its substance conveyed?; an id opened at several layers asks about them together).
 *  `world` is request.ts `worldBlock`, "" when the card has none. */
export const checkQuestions = (o: {
  world: string
  draft: string
  rules: readonly string[]
  open: readonly { id: string; text: string }[]
}): { state: string; questions: Record<string, Question> } => {
  const ids = [...new Set(o.open.map((d) => d.id))]
  return {
    state: [o.world, tag("draft", o.draft)].filter(Boolean).join("\n\n"),
    questions: {
      ...Object.fromEntries(
        o.rules.map((rule, i) => [
          `g${i}`,
          {
            type: "boolean",
            instructions: `${RULE_ASK}${rule}`,
            criteria: { true: "正文中发生了规则禁止的事。", false: "正文没有发生规则禁止的事。" },
          },
        ]),
      ),
      ...Object.fromEntries(
        ids.map((id, i) => [
          `o${i}`,
          {
            type: "boolean",
            instructions: `${OPEN_ASK}${o.open
              .filter((d) => d.id === id)
              .map((d) => d.text)
              .join("\n")}`,
          },
        ]),
      ),
    },
  }
}

const p = (a: unknown): number | null => {
  const x = (a as { probability?: unknown } | undefined)?.probability
  return typeof x === "number" ? x : null
}
/** The answers read back by rule text and open id (null: no probability came back), and whether they settle check:
 *  every rule clearly kept, every open entry clearly conveyed or not, every `must` clearly conveyed. Then nothing is
 *  violated and `fired` is the conveyed ids; otherwise (`pass: false`) the LLM check decides. */
export const checkVerdict = (
  answers: Readonly<Record<string, unknown>>,
  rules: readonly string[],
  openIds: readonly string[],
  must: readonly string[],
) => {
  const read = {
    rules: Object.fromEntries(rules.map((r, i) => [r, p(answers[`g${i}`])])),
    open: Object.fromEntries(openIds.map((id, i) => [id, p(answers[`o${i}`])])),
  }
  const at = (id: string) => read.open[id] ?? null
  const pass =
    rules.every((r) => (read.rules[r] ?? 1) < LO) &&
    openIds.every((id) => {
      const x = at(id)
      return x !== null && (x < LO || x > HI)
    }) &&
    must.every((id) => (at(id) ?? 0) > HI)
  return { pass, fired: openIds.filter((id) => (at(id) ?? 0) > HI), p: read }
}

// ───────── record: readouts settled without the tool loop (#314) ─────────
const READOUT_ASK =
  "只按 <scene> 里已经写定的事作答，不按意图或接下来可能发生的事；<scene> 没有确立变化的，按没有变化作答。\n问题："
const said = (input: { text?: string; note?: string }) =>
  tag("input", [input.text, input.note && `Player note: ${input.note}`].filter(Boolean).join("\n"))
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
  asked: readonly ShownReadout[]
}): { state: string; questions: Record<string, Question> } => ({
  state: [said(o.input), tag("scene", o.scene)].join("\n\n"),
  questions: Object.fromEntries(
    o.asked.map((q, i): [string, Question] => {
      const instructions = READOUT_ASK + q.text
      if (q.kind === "boolean") return [`r${i}`, { type: "boolean", instructions }]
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
      const x = p(a)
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
    const c = typeof a?.choice === "string" ? a.choice : undefined
    const x = c === undefined ? null : num(a?.probabilities?.[c])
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

// ───────── decide: one native call in front of the decide LLM (#314) ─────────
const DECIDE_ASK = "<input> 本轮采取了下面哪一项行动？都没有采取的选 end。"
const DECIDE_NONE = "没有采取以上任何行动"
const INTENT_ASK = "<input> 是否明确表达了一个要采取的行动，而不是闲谈、提问或含糊的念头？"
const CHANCE_ASK = "按 <state> 与 <scene> 的情境，下面这项行动成功的可能性有多大？\n"
const CHANCE = ["几乎不可能", "不太可能", "五五开", "很可能", "几乎必然"] as const
/** An available action as decide offers it: its id, its text, and its judge when the die is the model's estimate. */
export interface MenuAction {
  id: string
  text: string
  judge?: string
}
/** The parent's prose, the state and the line; one choice over the actions and `end` (`next`), whether the line is a
 *  clear action at all (`intent`), and a five-anchor score per judged action (`c<i>`: its chance is score / 4). */
export const decideQuestions = (o: {
  scene: string
  state: string
  input: { text?: string; note?: string }
  menu: readonly MenuAction[]
}): { state: string; questions: Record<string, Question> } => ({
  state: [o.scene && tag("scene", o.scene), tag("state", o.state), said(o.input)].filter(Boolean).join("\n\n"),
  questions: {
    next: {
      type: "choice",
      instructions: DECIDE_ASK,
      criteria: { ...Object.fromEntries(o.menu.map((a) => [a.id, a.text])), end: DECIDE_NONE },
    },
    intent: { type: "boolean", instructions: INTENT_ASK },
    ...Object.fromEntries(
      o.menu.flatMap((a, i) =>
        a.judge === undefined
          ? []
          : [[`c${i}`, { type: "score", instructions: `${CHANCE_ASK}${a.text}\n${a.judge}`, criteria: [...CHANCE] }]],
      ),
    ),
  },
})
/** The beat the answers settle: `end` taken with `intent` under LO, or an action taken at HI or above with `intent`
 *  over HI (a judged one with its chance, score / 4). Anything else (`value` undefined) goes to the decide LLM. */
export const decideSelect = (
  answers: Readonly<Record<string, unknown>>,
  menu: readonly MenuAction[],
): { lines: Line[]; value?: { next: string; chance?: number } } => {
  const n = answers["next"] as Answered | undefined
  const c = typeof n?.choice === "string" ? n.choice : undefined
  const x = c === undefined ? null : num(n?.probabilities?.[c])
  const intent = p(answers["intent"])
  const scores = menu.flatMap((a, i) => {
    if (a.judge === undefined) return []
    const v = num((answers[`c${i}`] as Answered | undefined)?.score)
    return [{ id: a.id, v }]
  })
  const lines: Line[] = [
    { label: "next", p: x, band: [HI, HI], ...(c !== undefined && { choice: c }) },
    { label: "intent", p: intent },
    ...scores.map((s): Line => ({
      label: s.id,
      p: null,
      ...(s.v !== null && { score: { value: s.v, scale: CHANCE.length - 1 } }),
    })),
  ]
  if (intent === null || c === undefined) return { lines }
  if (c === "end") return intent < LO ? { lines, value: { next: "end" } } : { lines }
  if (!menu.some((a) => a.id === c) || (x ?? 0) < HI || intent <= HI) return { lines }
  const judged = scores.find((s) => s.id === c)
  if (!judged) return { lines, value: { next: c } }
  return judged.v === null ? { lines } : { lines, value: { next: c, chance: judged.v / (CHANCE.length - 1) } }
}
