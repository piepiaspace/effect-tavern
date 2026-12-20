// What the free chat's reader shows of a turn, as plain data (#352): the run snapshot as rows a person compares (two
// versions of one turn side by side, the rows that differ marked), a tool's payload as text, a question's risk in
// words. No DOM here: chat-turn.tsx and chat-compare.tsx draw it, and the tests read it.
import {
  chatTurnProse,
  type ChatRunSnapshot,
  type ChatTurn,
  type ToolOutputPayload,
} from "@effect-tavern/runtime/src/chat.ts"
import type { ChatLiveTurn, ChatFailure } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { connectionCodes, type Fault } from "@effect-tavern/provider/src/fault.ts"
import { t, type Key } from "./i18n.ts"

/** One row of a run snapshot: what it is, and what the turn ran with ("" for a knob left to the model, said as such). */
interface SnapRow {
  readonly key: string
  readonly label: Key
  readonly value: string
}

const n = (v: number | undefined) => (v === undefined ? "" : String(v))
/** A turn's run as rows, in a fixed order, every row present so two snapshots line up. None for a turn with no run. */
export const snapshotRows = (run: ChatRunSnapshot | undefined): readonly SnapRow[] =>
  run
    ? [
        { key: "model", label: "chat.set.model", value: `${run.model} / ${run.provider}` },
        { key: "mode", label: "chat.mode.label", value: run.mode ? t(`chat.mode.${run.mode}`) : "" },
        {
          key: "autoApply",
          label: "chat.set.autoApply",
          value: run.autoApply === undefined ? "" : t(run.autoApply ? "policy.on" : "policy.off"),
        },
        { key: "effort", label: "chat.set.effort", value: run.effort ?? "" },
        { key: "maxOutputTokens", label: "chat.set.maxOutput", value: n(run.sampling?.maxOutputTokens) },
        { key: "temperature", label: "chat.set.temperature", value: n(run.sampling?.temperature) },
        { key: "topP", label: "chat.set.topP", value: n(run.sampling?.topP) },
        {
          key: "stop",
          label: "chat.set.stop",
          value: run.sampling?.stopSequences?.map((s) => JSON.stringify(s)).join(" ") ?? "",
        },
        {
          key: "system",
          label: run.mode === "agent" ? "chat.set.agentPrompt" : "chat.set.system",
          value: run.hasSystemPrompt ? (run.systemPromptPreview ?? run.systemPromptHash ?? "✓") : "",
        },
        { key: "hat", label: "chat.set.hat", value: run.hat ?? "" },
        { key: "pack", label: "chat.set.pack", value: run.pack ?? "" },
        { key: "window", label: "chat.set.window", value: n(run.windowCeiling ?? undefined) },
        { key: "tools", label: "chat.set.tools", value: run.activeTools?.join(", ") ?? "" },
      ]
    : []

/** Keep the model as a landmark. Only compare runs that were actually recorded. */
export const comparisonRows = (versions: readonly Pick<ChatTurn, "input" | "run">[]) => {
  const values = new Map<string, string>()
  const changed = new Set<string>()
  const columns = versions.map(({ input, run }) => {
    const rows: SnapRow[] = [
      { key: "input", label: "inspector.input", value: input.text },
      { key: "note", label: "composer.noteTag", value: input.note ?? "" },
      ...snapshotRows(run),
    ]
    for (const row of rows) {
      // Long instructions can share the entire preview and still have different endings.
      const value = row.key === "system" ? (run?.systemPromptHash ?? row.value) : row.value
      if (values.has(row.key) && values.get(row.key) !== value) changed.add(row.key)
      values.set(row.key, value)
    }
    return rows
  })
  // A shared host prompt can fill all three visible lines. Start near the first edit.
  const prompts = versions.flatMap(({ run }) => (run?.systemPromptPreview ? [run.systemPromptPreview] : []))
  const first = prompts[0] ?? ""
  let common = 0
  if (changed.has("system") && prompts.length > 1) {
    while (common < first.length && prompts.every((p) => p[common] === first[common])) common++
  }
  const start = common > 48 ? Math.max(common - 20, first.lastIndexOf("\n", common - 1) + 1) : 0
  return columns.map((rows, i) =>
    rows
      .filter((r) => r.key === "model" || changed.has(r.key))
      .map((r) => {
        let value = r.value
        if (r.key === "system" && start && versions[i].run?.systemPromptPreview) {
          const hash = versions[i].run?.systemPromptHash
          value = hash && common === value.length ? `… ${hash.slice(0, 10)}` : `…${value.slice(start)}`
        }
        return { ...r, value, differs: changed.has(r.key) }
      }),
  )
}

/** A JSON value as a person reads it: a string as itself, anything else indented. */
export const shown = (v: unknown): string => (typeof v === "string" ? v : (JSON.stringify(v, null, 2) ?? ""))

/** What is kept of a tool's output, as text: the whole of an inline one; a blob's head and tail around what was left out. */
export const excerpt = (o: ToolOutputPayload): { text: string; apart: boolean } =>
  o.storage === "inline" ? { text: shown(o.value), apart: false } : { text: `${o.head}\n…\n${o.tail}`, apart: true }

/** The whole text of a turn's reply, for a copy. */
export const replyText = (t: Pick<ChatTurn | ChatLiveTurn, "steps">): string => chatTurnProse(t).trim()

/** A byte count as a person reads it. */
export const bytes = (b: number): string =>
  b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KiB` : `${(b / 1024 / 1024).toFixed(1)} MiB`

export const chatFailure = (fault: Fault | ChatFailure): string => {
  if (fault.code === "internal") return t("app.stageInternalFailure")
  if (fault.code === "upstream") {
    const status = fault.status === undefined ? t("app.noResponse") : fault.status >= 400 ? `HTTP ${fault.status}` : ""
    return [status, fault.requestId, fault.body || fault.message].filter(Boolean).join("\n")
  }
  if (fault.code === "protocol-conflict" && "conflicts" in fault && fault.conflicts?.length)
    return fault.conflicts.map((item) => t(`chat.conflict.${item.code}`)).join("\n")
  if (fault.code === "protocol-conflict" || fault.code === "rejected") return t("chat.rejected")
  if (fault.code === "stale-revision") return t("chat.stale")
  if (fault.code === "no-model") return t("chat.noModel")
  if (fault.code && Object.hasOwn(connectionCodes, fault.code)) return t("chat.connectionFailed", { code: fault.code })
  return t("chat.failed")
}
