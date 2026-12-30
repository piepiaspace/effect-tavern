// The Prompt Tree's preview: one facet (a hat, a card, or a story at a node) as the narrate stage would read it next,
// under the Narrator model and the hat it wears (or one the player tries on), with no write and no model call.
// A connection that would refuse a send is a diagnostic beside the tree, never a failure of it.
import { connection, ConnectionError } from "@effect-tavern/provider"
import { prepareCard, preparedOf, type PreparedCard } from "@effect-tavern/runtime/src/assembly.ts"
import { hydrateInput, type ReadBodies } from "@effect-tavern/runtime/src/attachment-cas.ts"
import { resolveWork } from "@effect-tavern/runtime/src/agents/index.ts"
import { validateCard } from "@effect-tavern/runtime/src/author.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { hatToolProblem, normalizeHatDelivery, type Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { Rows, StoryChoices, StoryChoicesDraft } from "@effect-tavern/runtime/src/layer.ts"
import { withStoryNarrator } from "@effect-tavern/runtime/src/story-agents.ts"
import * as Log from "@effect-tavern/runtime/src/log.ts"
import {
  previewNarrate,
  type PreviewConnectionMeta,
  type PreviewNarrateResult,
} from "@effect-tavern/runtime/src/preview.ts"
import { PreviewAssumed, PreviewRequest } from "@effect-tavern/runtime/src/preview-request.ts"
import type { PureInvoker } from "@effect-tavern/runtime/src/state-check.ts"
import type { Session } from "@effect-tavern/runtime/src/session.ts"
import { Schema } from "effect"
import { InvalidRequest, PreviewError, Refused } from "./errors.ts"
import { decodeHat, type connections, type EnvModel } from "./library-connections.ts"
import { readInput } from "./request-input.ts"
import type { shelf } from "./shelf.ts"
import type { StoryHead } from "./sqlite-view.ts"

type Assumed = Pick<Extract<PreviewRequest, { facet: "card" }>, keyof typeof PreviewAssumed>
const decodePreviewRequest = Schema.decodeUnknownSync(PreviewRequest, { onExcessProperty: "error" })

/** `row` and `session` find a story the way every request does; `resolveRows` is the library's pick rule. */
export const previewer =
  ({
    cards,
    conn,
    env,
    pureOpt,
    resolveRows,
    row,
    session,
    bodies,
  }: {
    cards: Pick<ReturnType<typeof shelf>, "prepared">
    conn: ReturnType<typeof connections>
    env: EnvModel | undefined
    pureOpt: { preparePure: (source: string) => PureInvoker } | undefined
    resolveRows: (
      card: Card,
      cardId: CardId,
      target?: StoryHead | { readonly draft?: StoryChoicesDraft },
    ) => { rows: Rows; choices: StoryChoices }
    row: (id: StoryId) => StoryHead | undefined
    session: (id: StoryId, pre?: StoryHead) => Session
    bodies: (id: StoryId) => ReadBodies
  }) =>
  (raw: unknown): PreviewNarrateResult => {
    const { routedEntry, capabilitiesOf, secretOf, hat, pinned } = conn
    const req = readInput(decodePreviewRequest, raw)

    const readCard = (id: CardId): PreparedCard => {
      try {
        return cards.prepared(id)
      } catch (e) {
        if (e instanceof Refused && e.code === "no-card")
          throw new PreviewError({ status: 404, message: `no card ${id}`, code: "no-card" })
        throw e
      }
    }

    const assumed = ({ assumedReads }: Assumed) => ({ ...(assumedReads !== undefined && { assumedReads }) })
    // a line taken back up from the story keeps its attachments by hash
    const input = req.input && req.facet === "story" ? hydrateInput(req.input, bodies(req.storyId)) : req.input
    const packNamesOf = (rows: Rows) => (rows.pack ? { [rows.pack.id]: rows.pack.name } : {})

    let activeChoices: StoryChoices | undefined
    const at =
      req.facet === "hat"
        ? { facet: "hat" as const }
        : req.facet === "card"
          ? (() => {
              let card: Card | PreparedCard
              let cardId: CardId
              if (req.candidateCard !== undefined) {
                const { card: checked, diagnostics } = validateCard(req.candidateCard, pureOpt)
                const errors = diagnostics.filter((d) => d.level === "error")
                if (!checked || errors.length)
                  throw new PreviewError({
                    status: 400,
                    message:
                      errors.map((d) => `${d.level} ${d.rule} ${d.path}: ${d.message}`).join("\n") ||
                      "invalid candidate card",
                    code: "invalid-candidate",
                  })
                card = prepareCard(checked, 0, undefined, pureOpt)
                cardId = req.cardId ?? card.card.id
              } else if (req.cardId !== undefined) {
                cardId = req.cardId
                card = readCard(cardId)
              } else throw new PreviewError({ status: 400, message: "a card facet names a cardId or a candidateCard" })
              const resolved = resolveRows(
                preparedOf(card).card,
                cardId,
                req.choices ? { draft: req.choices } : undefined,
              )
              activeChoices = resolved.choices
              return {
                facet: "card" as const,
                card,
                cardId,
                rows: resolved.rows,
                packNames: packNamesOf(resolved.rows),
                ...(req.scene && { scene: req.scene }),
                ...(req.greetingIndex !== undefined && { greetingIndex: req.greetingIndex }),
                ...assumed(req),
              }
            })()
          : (() => {
              const storyRow = row(req.storyId)
              if (!storyRow) throw new PreviewError({ status: 404, message: `no story ${req.storyId}` })
              const card = readCard(storyRow.card)
              const { log, memo } = session(req.storyId, storyRow)
              const nodeId = req.nodeId === undefined ? log.head : req.nodeId
              if (nodeId !== null && !log.nodes.has(nodeId))
                throw new PreviewError({ status: 404, message: `no node ${nodeId}` })
              const resolved = resolveRows(card.card, storyRow.card, storyRow)
              activeChoices = resolved.choices
              return {
                facet: "story" as const,
                card,
                cardId: storyRow.card,
                rows: resolved.rows,
                packNames: packNamesOf(resolved.rows),
                storyId: req.storyId,
                memo,
                nodeId,
                storyPath: nodeId === null ? [] : Log.chain(log, nodeId),
                branchHead: log.head,
                ...assumed(req),
              }
            })()

    const agents = withStoryNarrator(conn.agents(), activeChoices?.narrator)
    const own = resolveWork(agents["builtin:narrator"], "narrate").settings
    const pair = pinned ? undefined : own.model
    let entry: ReturnType<typeof routedEntry> | undefined
    let routeError: ConnectionError | undefined
    if (pair) {
      try {
        entry = routedEntry(pair)
        // what a send would refuse (disabled, no endpoint, no key, a bad URL): the entry still says its format and
        // capabilities, and the refusal is a diagnostic
        connection(entry.p, entry.m, secretOf(entry.p.secret))
      } catch (error) {
        if (!(error instanceof ConnectionError)) throw error
        routeError = error
      }
    }
    const envModel = pair ? undefined : env?.("narrate")

    let wornHat: Hat | undefined
    if (req.candidateHat !== undefined) {
      try {
        wornHat = normalizeHatDelivery(decodeHat(req.candidateHat))
        const problem = hatToolProblem(wornHat)
        if (problem) throw new InvalidRequest({ message: `hat "${wornHat.name}": ${problem}` })
      } catch (err) {
        throw new PreviewError({
          status: 400,
          message: err instanceof Error ? err.message : String(err),
          code: "invalid-candidate",
        })
      }
    } else if (req.hatId === null) {
      wornHat = undefined
    } else if (req.hatId !== undefined) {
      wornHat = hat(req.hatId)
      if (!wornHat) throw new PreviewError({ status: 404, message: `no hat ${req.hatId}` })
    } else {
      wornHat = own.hat === undefined ? undefined : hat(own.hat)
    }

    const deliver = wornHat?.deliver ?? "text"
    const meta: PreviewConnectionMeta = entry
      ? (() => {
          const { p, m } = entry
          const format = m.format ?? p.defaultFormat
          const caps = capabilitiesOf(entry)
          return {
            format,
            prefill: caps.prefill,
            tools: caps.tools,
            deliver,
            reasoningBack: caps.reasoningBack,
            cache: p.cache,
            ...(m.effort && { effort: m.effort }),
            providerId: p.id,
            providerName: p.name,
            modelId: m.id,
            routingSource: "default",
          }
        })()
      : envModel
        ? {
            format: envModel.format,
            prefill: envModel.prefill,
            tools: envModel.tools ?? true,
            deliver,
            reasoningBack: envModel.reasoningBack ?? false,
            cache: envModel.cache,
            ...(envModel.effort && { effort: envModel.effort }),
            routingSource: "env",
          }
        : { prefill: true, tools: true, deliver, reasoningBack: true, routingSource: "none" }
    const preview = previewNarrate({
      ...at,
      agents,
      budget: conn.budget(),
      execution: conn.executionFor(agents),
      ...(wornHat && { hat: wornHat }),
      connection: wornHat ? { ...meta, hatId: wornHat.id, hatName: wornHat.name } : meta,
      ...(input !== undefined && { input }),
    })
    return routeError
      ? {
          ...preview,
          diagnostics: [
            ...preview.diagnostics,
            { level: "warn", code: "connection_unavailable", message: routeError.message },
          ],
        }
      : preview
  }
