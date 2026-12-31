// What the free chat's reader shows of a turn, as plain data (#352): the run snapshot as rows a person compares (two
// versions of one turn side by side, the rows that differ marked), a tool's payload as text, a question's risk in
// words. No DOM here: chat-turn.tsx and chat-compare.tsx draw it, and the tests read it.
import { chatTurnProse, type ChatRunSnapshot, type ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatLiveTurn, ChatFailure } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { ConnectionCode } from "@effect-tavern/provider/src/connection-errors.ts"
import { type Fault } from "@effect-tavern/provider/src/fault.ts"
import type { Names } from "./chat-activity.ts"
import { t, type Key } from "./i18n.ts"

/** One row of a run snapshot: what it is, and what the turn ran with ("" for a knob left to the model, said as such).
 *  A provider, a template and a pack are said by the names the player gave them (`names`), an id only for a row since
 *  removed. */
interface SnapRow {
  readonly key: string
  readonly label: Key
  readonly value: string
}

const n = (v: number | undefined) => (v === undefined ? "" : String(v))
/** A turn's run as rows, in a fixed order, every row present so two snapshots line up. None for a turn with no run. */
const snapshotRows = (run: ChatRunSnapshot | undefined, names: Names): readonly SnapRow[] =>
  run
    ? [
        {
          key: "model",
          label: "chat.set.model",
          value: `${run.model} / ${names("provider", run.provider) ?? run.provider}`,
        },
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
          label: run.mode === "agent" ? "agents.part.additions" : "chat.set.system",
          value: run.hasSystemPrompt ? (run.systemPromptPreview ?? run.systemPromptHash ?? "✓") : "",
        },
        { key: "hat", label: "chat.set.hat", value: run.hat ? (names("hat", run.hat) ?? run.hat) : "" },
        { key: "pack", label: "chat.set.pack", value: run.pack ? (names("pack", run.pack) ?? run.pack) : "" },
        { key: "window", label: "chat.set.window", value: n(run.windowCeiling ?? undefined) },
        {
          key: "externalMcp",
          label: "settings.mcp",
          value: run.externalMcp?.map((id) => names("external", id) ?? id).join(", ") ?? "",
        },
        { key: "tools", label: "chat.set.tools", value: run.activeTools?.join(", ") ?? "" },
      ]
    : []

const count = (v: number) => v.toLocaleString("en-US")
export const elapsed = (ms: number): string => {
  if (ms < 1000) return t("chat.elapsed", { ms: Math.round(ms) })
  const s = ms / 1000
  if (s < 60) return t("trace.seconds", { s: s < 10 ? s.toFixed(1) : Math.round(s) })
  return t("trace.minutes", { m: Math.floor(s / 60), s: Math.round(s % 60) })
}
/** What a turn's run came to, as rows: the time its model requests took, what its tools did, the tokens it read and
 *  wrote, and which model served it. Figures no other surface holds; the settings it ran with are the comparison's. */
export const summaryRows = (
  turn: Pick<ChatTurn | ChatLiveTurn, "steps" | "run"> & Pick<ChatTurn, "stats">,
  names: Names,
) => {
  const rows: { key: string; label: Key; value: string }[] = []
  const say = (key: string, label: Key, ...parts: (string | false | undefined)[]) =>
    rows.push({ key, label, value: parts.filter(Boolean).join(t("chat.sum.sep")) })
  const s = turn.stats
  if (s)
    say(
      "time",
      "chat.sum.time",
      elapsed(s.ms),
      t("chat.sum.requests", { n: s.steps }),
      (s.waitMs ?? 0) >= 1000 && t("chat.sum.waited", { time: elapsed(s.waitMs!) }),
    )
  const calls = turn.steps.flatMap((step) => step.parts.flatMap((p) => (p.type === "tool-call" ? [p.call] : [])))
  if (calls.length) {
    const failed = calls.filter((c) => c.status === "failed").length
    const ms = calls.reduce((sum, c) => sum + (c.ms ?? 0), 0)
    say(
      "tools",
      "chat.set.tools",
      t("chat.sum.calls", { n: calls.length }),
      failed > 0 && t("chat.sum.failed", { n: failed }),
      ms >= 1000 && elapsed(ms),
    )
  }
  if (s) {
    const u = s.usage
    say(
      "input",
      "chat.sum.input",
      count(u.input),
      u.cacheRead > 0 &&
        t("chat.sum.cached", { n: count(u.cacheRead), pct: u.input ? Math.round((u.cacheRead / u.input) * 100) : 0 }),
      u.cacheWrite > 0 && t("chat.sum.cacheWrite", { n: count(u.cacheWrite) }),
    )
    say(
      "output",
      "chat.sum.output",
      count(u.output),
      !!u.reasoning && t("chat.sum.reasoning", { n: count(u.reasoning) }),
    )
  }
  const run = turn.run
  if (run) say("model", "chat.set.model", names("provider", run.provider) ?? run.provider, run.model)
  if (run?.effort) say("effort", "chat.set.effort", run.effort)
  return rows
}

/** Keep the model as a landmark. Only compare runs that were actually recorded. */
export const comparisonRows = (versions: readonly Pick<ChatTurn, "input" | "run">[], names: Names) => {
  const values = new Map<string, string>()
  const changed = new Set<string>()
  const columns = versions.map(({ input, run }) => {
    const rows: SnapRow[] = [
      { key: "input", label: "inspector.input", value: input.text },
      { key: "note", label: "composer.noteTag", value: input.note ?? "" },
      ...snapshotRows(run, names),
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

/** The whole text of a turn's reply, for a copy. */
export const replyText = (t: Pick<ChatTurn | ChatLiveTurn, "steps">): string => chatTurnProse(t).trim()

const CONNECTION_REASON: Record<ConnectionCode, Key> = {
  "provider-missing": "providers.providerMissing",
  "provider-disabled": "providers.providerDisabled",
  "provider-no-model": "providers.providerNoModel",
  "provider-no-endpoint": "providers.providerNoEndpoint",
  "provider-no-key": "providers.providerNoKey",
  "url-empty": "providers.urlEmpty",
  "url-invalid": "providers.urlInvalid",
  "url-scheme": "providers.urlScheme",
  "url-credentials": "providers.urlCredentials",
  "url-fragment": "providers.urlFragment",
  "url-query": "providers.urlQuery",
  "url-operation": "providers.urlOperation",
  "url-origin": "providers.urlOrigin",
}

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
  if (fault.code === "connectionLost") return t("app.connectionLost") // the client's own: an opening's stream lost
  if (fault.code && Object.hasOwn(CONNECTION_REASON, fault.code))
    return t("chat.connectionFailed", { reason: t(CONNECTION_REASON[fault.code as ConnectionCode]) })
  return t("chat.failed")
}
