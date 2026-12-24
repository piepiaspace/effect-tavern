import type { Question } from "@effect-tavern/provider/src/decide.ts"
import type { RetrievalUnit } from "./context.ts"
import { HI, LOOKUP_LO } from "./decision-thresholds.ts"
import { TOP } from "./decision.ts"
import { inputText, tag } from "./request.ts"
import { sectionTitle } from "./lore.ts"

export const DECISION_MAX_QUESTIONS = 200
export const DECISION_MAX_CHARS = 36_000

export interface RetrievalSubject {
  readonly title: string
  readonly summary?: string
  readonly excerpt?: string
}

export type AskedEntryItem =
  | {
      readonly kind: "entry"
      readonly questionId: string
      readonly resourceId: string
      readonly label: string
      readonly subject: RetrievalSubject
      readonly judge?: string
    }
  | {
      readonly kind: "section"
      readonly questionId: string
      readonly resourceId: string
      readonly parentId: string
      readonly parentResident: boolean
      readonly parentHasJudge: boolean
      readonly label: string
      readonly subject: RetrievalSubject
      readonly sectionSubject: Pick<RetrievalSubject, "title" | "excerpt">
    }

export interface AskedNoteItem {
  readonly questionId: string
  readonly key: string
  readonly label: string
}

export interface BuildLookupQuestionsInput {
  readonly scene: string
  readonly input: { readonly text?: string; readonly note?: string; readonly invoke?: readonly unknown[] }
  readonly invoked?: readonly { readonly resourceId: string; readonly title: string; readonly text: string }[]
  readonly hasInput: boolean
  readonly units: readonly RetrievalUnit[]
  readonly evidence?: ReadonlyMap<string, { readonly sourceId: string; readonly quote: string }>
  readonly notes?: readonly { readonly key: string; readonly summary: string }[]
}

export interface LookupQuestionBatch {
  readonly state: string
  readonly needsScene: boolean
  readonly questions: Readonly<Record<string, Question>>
  readonly asked: readonly AskedEntryItem[]
  readonly askedNotes: readonly AskedNoteItem[]
}

export interface LookupBatchSkipped {
  readonly skipped: "decision-budget-exceeded" | "no-questions"
}

export type DeliveryPlanner = (
  refs: readonly string[],
) =>
  | { readonly ok: true; readonly value: readonly { readonly resourceId: string }[] }
  | { readonly ok: false; readonly code: string; readonly message: string }

export interface ValidatedSelection {
  readonly _brand: "ValidatedSelection"
  readonly deliverIds: readonly string[]
  readonly noteKeys: readonly string[]
  readonly markedIds: ReadonlySet<string>
  readonly markedNotes: ReadonlySet<string>
}

export interface TriageLine {
  readonly label: string
  readonly p: number | null
  readonly read?: true
  readonly band: readonly [number, number]
}

export type RetrievalPlan =
  | { readonly kind: "settled"; readonly selection: ValidatedSelection; readonly lines: readonly TriageLine[] }
  | {
      readonly kind: "escalate"
      readonly fallback: ValidatedSelection
      readonly lines: readonly TriageLine[]
      readonly reason: "uncertain" | "parent-judge-conflict" | "planner-rejected" | "selection-overflow"
    }

export interface EvaluateLookupOptions {
  readonly lo?: number
  readonly hi?: number
}

export const EMPTY_SELECTION: ValidatedSelection = {
  _brand: "ValidatedSelection",
  deliverIds: [],
  noteKeys: [],
  markedIds: new Set(),
  markedNotes: new Set(),
}

export const DEFAULT_RELEVANCE_ASK =
  "以 <scene> 为最近场面背景，判断推进本轮 <input> 时是否涉及或需要参考下面这项资料（含直接提及、间接特征/关系指代或眼前场面的直接延续；上一幕中已结束的内容不构成独立召回条件，明确拒绝或无关的选否）？"

export const SECTION_RELEVANCE_ASK =
  "以 <scene> 为最近场面背景，只判断下面这一个分节本身：推进本轮 <input> 时是否需要参考该分节的内容（仅与所属资料笼统相关、或同一资料的其他内容才切题的选否）？"

export const CUSTOM_JUDGE_ASK = "依据 <scene> 与本轮 <input>（若有），针对下面这项资料，判断所附的判据问题是否成立？"

const NOTE_ASK =
  "结合 <scene> 当前的场景局势与本轮 <input>（若有），下面这段过往记录是否有助于理解或续写眼前这一幕（无关或已被明确岔开的选否）？"

const boolQ = (instructions: string): Question => ({ type: "boolean", instructions })

const formatSubject = (subject: RetrievalSubject): string =>
  [
    subject.title && `资料：${subject.title}`,
    subject.summary ? `摘要：${subject.summary}` : subject.excerpt ? `摘录：${subject.excerpt}` : "",
  ]
    .filter(Boolean)
    .join("\n")

const entryInstruction = (item: AskedEntryItem): string => {
  const head = formatSubject(item.subject)
  if (item.kind === "entry" && item.judge) return `${CUSTOM_JUDGE_ASK}\n${head}\n判据：${item.judge}`
  if (item.kind === "section") {
    const { title, excerpt } = item.sectionSubject
    const { summary, excerpt: body } = item.subject
    const about = summary ? `\n所属资料摘要：${summary}` : body ? `\n所属资料摘录：${body}` : ""
    return `${SECTION_RELEVANCE_ASK}\n分节：${title}${excerpt ? `\n分节摘录：${excerpt}` : ""}\n所属资料：${item.subject.title}${about}`
  }
  return `${DEFAULT_RELEVANCE_ASK}\n${head}`
}

const unitLabel = (unit: Pick<RetrievalUnit, "resourceId" | "title" | "summary">) =>
  [unit.title || unit.resourceId, unit.summary].filter(Boolean).join(" — ")

const sceneState = (
  scene: string,
  input: BuildLookupQuestionsInput["input"],
  invoked: BuildLookupQuestionsInput["invoked"] = [],
): string => {
  const line = [inputText(input), input.text?.trim() && input.note?.trim() && `Player note: ${input.note}`]
    .filter(Boolean)
    .join("\n")
  const context = invoked.map(({ resourceId, title, text }) => `[${resourceId}] ${title}\n${text}`).join("\n\n")
  return [context && tag("recalled_context", context), scene && tag("scene", scene), line && tag("input", line)]
    .filter(Boolean)
    .join("\n\n")
}

export function buildLookupQuestions(input: BuildLookupQuestionsInput): LookupQuestionBatch | LookupBatchSkipped {
  const asked: AskedEntryItem[] = []
  for (const unit of input.units) {
    const subject: RetrievalSubject = {
      title: unit.title || unit.resourceId,
      ...(unit.summary && { summary: unit.summary }),
      ...(unit.excerpt && { excerpt: unit.excerpt }),
    }
    if (!input.hasInput) {
      if (!unit.resident && unit.judge) {
        const questionId = `u${asked.length}`
        asked.push({
          kind: "entry",
          questionId,
          resourceId: unit.resourceId,
          label: unitLabel(unit),
          subject,
          judge: unit.judge,
        })
      }
      continue
    }
    if (!unit.resident) {
      const questionId = `u${asked.length}`
      asked.push({
        kind: "entry",
        questionId,
        resourceId: unit.resourceId,
        label: unitLabel(unit),
        subject,
        ...(unit.judge && { judge: unit.judge }),
      })
    }
    for (const section of unit.sections ?? []) {
      const questionId = `u${asked.length}`
      const sectionName = section.title || section.resourceId
      asked.push({
        kind: "section",
        questionId,
        resourceId: section.resourceId,
        parentId: unit.resourceId,
        parentResident: Boolean(unit.resident),
        parentHasJudge: Boolean(unit.judge),
        label: sectionTitle(subject.title, sectionName),
        subject,
        sectionSubject: { title: sectionName, ...(section.excerpt && { excerpt: section.excerpt }) },
      })
    }
  }

  const count = asked.length + (input.notes?.length ?? 0)
  if (!count) return { skipped: "no-questions" }
  if (count > DECISION_MAX_QUESTIONS) return { skipped: "decision-budget-exceeded" }

  // Each question must stand alone. A verified passage informs both ends of the relation
  // and any pending parent criterion, without replacing the author's question.
  const references = new Map<string, Set<string>>()
  if (input.evidence?.size) {
    const parents = new Map(
      asked.flatMap((item) =>
        item.kind === "section" && item.parentHasJudge ? [[item.resourceId, item.parentId] as const] : [],
      ),
    )
    for (const [target, { sourceId, quote }] of input.evidence) {
      const line = `原文（${sourceId}）：${JSON.stringify(quote)}`
      for (const id of [target, sourceId, parents.get(target), parents.get(sourceId)]) {
        if (!id) continue
        const lines = references.get(id) ?? new Set<string>()
        lines.add(line)
        references.set(id, lines)
      }
    }
  }
  const askedNotes = (input.notes ?? []).map((note, index) => ({
    questionId: `n${index}`,
    key: note.key,
    label: `${note.key} — ${note.summary}`,
  }))
  const needsScene = Boolean(
    input.scene && (input.hasInput || asked.some((item) => item.kind === "entry" && item.judge) || askedNotes.length),
  )
  const state = sceneState(needsScene ? input.scene : "", input.input, input.invoked)
  const questions: Record<string, Question> = Object.fromEntries([
    ...asked.map((item) => [
      item.questionId,
      boolQ([entryInstruction(item), ...(references.get(item.resourceId) ?? [])].join("\n")),
    ]),
    ...askedNotes.map((note) => [note.questionId, boolQ(`${NOTE_ASK}\n${note.label}`)]),
  ])

  if (JSON.stringify({ state, questions }).length > DECISION_MAX_CHARS) return { skipped: "decision-budget-exceeded" }

  return { state, needsScene, questions, asked, askedNotes }
}

type Zone = "hit" | "miss" | "unsure"
const probabilityOf = (answer: unknown): number | null => {
  const p = (answer as { probability?: unknown } | undefined)?.probability
  return typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1 ? p : null
}

const zoneOf = (p: number | null, lo: number, hi: number): Zone =>
  p === null ? "unsure" : p > hi ? "hit" : p < lo ? "miss" : "unsure"

interface Candidate {
  readonly resourceId: string
  readonly p: number
}

interface Packed {
  readonly selection: ValidatedSelection
  readonly reason?: "selection-overflow" | "planner-rejected"
}

const packValidatedSelection = (
  candidates: readonly Candidate[],
  notes: readonly { readonly key: string; readonly p: number }[],
  planDeliveries: DeliveryPlanner,
): Packed => {
  const selectedRefs: string[] = []
  let deliverIds: readonly string[] = []
  let reason: Packed["reason"]
  for (const candidate of [...candidates].sort((a, b) => b.p - a.p)) {
    if (selectedRefs.includes(candidate.resourceId)) continue
    const planned = planDeliveries([...selectedRefs, candidate.resourceId])
    if (!planned.ok) {
      reason = planned.code === "too_many_refs" ? (reason ?? "selection-overflow") : "planner-rejected"
      continue
    }
    selectedRefs.push(candidate.resourceId)
    deliverIds = planned.value.map((resource) => resource.resourceId)
  }

  const ranked = [...new Set([...notes].sort((a, b) => b.p - a.p).map((note) => note.key))]
  if (ranked.length > TOP) reason ??= "selection-overflow"
  const noteKeys = ranked.slice(0, TOP)
  return {
    ...(reason && { reason }),
    selection: {
      _brand: "ValidatedSelection",
      deliverIds,
      noteKeys,
      markedIds: new Set(deliverIds),
      markedNotes: new Set(noteKeys),
    },
  }
}

export function evaluateLookupPlan(
  answers: Readonly<Record<string, unknown>>,
  batch: LookupQuestionBatch,
  planDeliveries: DeliveryPlanner,
  options: EvaluateLookupOptions = {},
): RetrievalPlan {
  const lo = options.lo ?? LOOKUP_LO
  const hi = options.hi ?? HI
  const entries = batch.asked.map((item) => ({ item, p: probabilityOf(answers[item.questionId]) }))
  const notes = batch.askedNotes.map((item) => ({ item, p: probabilityOf(answers[item.questionId]) }))
  const zones = new Map(entries.map(({ item, p }) => [item.resourceId, zoneOf(p, lo, hi)]))
  const lines: TriageLine[] = [
    ...entries.map(({ item, p }) => ({ label: item.label, p, band: [lo, hi] as const })),
    ...notes.map(({ item, p }) => ({ label: item.label, p, band: [lo, hi] as const })),
  ]

  const candidates: Candidate[] = []
  let parentJudgeConflict = false
  for (const { item, p } of entries) {
    if (p === null || zoneOf(p, lo, hi) !== "hit") continue
    if (item.kind === "entry") {
      candidates.push({ resourceId: item.resourceId, p })
      continue
    }
    if (item.parentHasJudge && !item.parentResident) {
      const parentZone = zones.get(item.parentId) ?? "unsure"
      if (parentZone === "miss") continue
      if (parentZone === "unsure") {
        parentJudgeConflict = true
        continue
      }
    }
    candidates.push({ resourceId: item.resourceId, p })
  }

  const noteCandidates = notes.flatMap(({ item, p }) =>
    p !== null && zoneOf(p, lo, hi) === "hit" ? [{ key: item.key, p }] : [],
  )
  const packed = packValidatedSelection(candidates, noteCandidates, planDeliveries)
  const uncertainEntries = entries.filter(({ item }) => {
    // An overview its own section already carries is delivered whatever its answer.
    if (packed.selection.markedIds.has(item.resourceId)) return false
    if (item.kind !== "section" || item.parentResident || !item.parentHasJudge) return true
    return zones.get(item.parentId) !== "miss"
  })
  const uncertain = [...uncertainEntries, ...notes].some(({ p }) => zoneOf(p, lo, hi) === "unsure")
  const reason = parentJudgeConflict
    ? "parent-judge-conflict"
    : (packed.reason ?? (uncertain ? "uncertain" : undefined))

  if (reason) return { kind: "escalate", fallback: packed.selection, lines, reason }
  return {
    kind: "settled",
    selection: packed.selection,
    lines: [
      ...entries.map(({ item, p }) => ({
        label: item.label,
        p,
        band: [lo, hi] as const,
        ...(packed.selection.markedIds.has(item.resourceId) && { read: true as const }),
      })),
      ...notes.map(({ item, p }) => ({
        label: item.label,
        p,
        band: [lo, hi] as const,
        ...(packed.selection.markedNotes.has(item.key) && { read: true as const }),
      })),
    ],
  }
}
