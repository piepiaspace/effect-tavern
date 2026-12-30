// A story, the Effect face: a whole story run by commands (runtime session-command.ts), one at a time, each a stream
// of what it did as a reader reads it: the run's id, its plan, each stage, the prose as it is written, every node landed
// as a timeline node, and a failure as the last event. In process over a store the caller keeps, on its models; or a
// story a tavern holds, over its routes. Same commands, same events.
import { readFault } from "@effect-tavern/provider/src/fault.ts"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { requestedBudget, WindowRequest } from "@effect-tavern/runtime/src/budget.ts"
import { Card, decodeCard } from "@effect-tavern/runtime/src/card.ts"
import { StoryRows as StoryRowsSchema } from "@effect-tavern/runtime/src/capabilities/narrate-request.ts"
import { RunId } from "@effect-tavern/runtime/src/ids.ts"
import { decodeLayer, type Rows } from "@effect-tavern/runtime/src/layer.ts"
import type { TimelineSnapshot } from "@effect-tavern/runtime/src/api.ts"
import type { PreviewActResult } from "@effect-tavern/runtime/src/frontend/protocol.ts"
import { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { Failure, RunStart, TimelineEvent } from "@effect-tavern/runtime/src/projection.ts"
import { Rejected } from "@effect-tavern/runtime/src/rejected.ts"
import * as Commands from "@effect-tavern/runtime/src/session-command.ts"
import { makeSession, type Phase, type Session } from "@effect-tavern/runtime/src/session.ts"
import type { PreviewGiven } from "@effect-tavern/runtime/src/session-act.ts"
import { createStoryStore, storyEvidence, type StoryStore } from "@effect-tavern/runtime/src/story-store.ts"
import { Busy, RunOver } from "@effect-tavern/runtime/src/run-gate.ts"
import { RolesInput, rolesOf } from "@effect-tavern/runtime/src/story-agents.ts"
import { makeTurn, timelineChange, type Out } from "@effect-tavern/runtime/src/story-turn.ts"
import { Cause, Effect, Result, Schema, Scope, Stream } from "effect"
import { decisionOf, modelOf, type BoundDecision, type DecisionSpec, type ModelLike } from "../model.ts"
import { isTavern, sendJson, sse, TavernError, type Tavern } from "../remote.ts"
import { stripUndefined, type Sandbox } from "../run.ts"

/** A card as JSON (or already decoded): `createStorySession` decodes and validates it at the boundary. */
export type CardInput = typeof Card.Encoded
/** The player's writing pack, local row and persona as JSON (or already decoded). */
export type StoryRows = typeof StoryRowsSchema.Encoded
/** A command as JSON: the runtime's `WireCommand` with its ids as plain numbers and strings; a `node` left out is the
 *  head when it runs, an `expectedRevision` the revision it was decided on (a stale one answers `stale-revision`). */
export type SessionCommand = typeof Commands.WireCommand.Encoded
/** A move through the card's code, as a command's `action` names it. */
export type Action = typeof Commands.LogicTrigger.Encoded
export type { PreviewActResult } from "@effect-tavern/runtime/src/frontend/protocol.ts"
export type { PreviewGiven } from "@effect-tavern/runtime/src/session-act.ts"
export type { StoryStore, StoryStoreJson } from "@effect-tavern/runtime/src/story-store.ts"
export type { TimelineNode } from "@effect-tavern/runtime/src/projection.ts"
export type { TimelineSnapshot } from "@effect-tavern/runtime/src/api.ts"
export { createStoryStore } from "@effect-tavern/runtime/src/story-store.ts"

/** What a command does, as a reader reads it; a failure is its last event. */
export type StoryEvent = TimelineEvent | RunStart | ({ readonly kind: "error" } & Failure)
/** What a stop did: withdrew the run (before its node was written), halted it, or nothing. */
export type Stopped = "withdrawn" | "halted" | null

export interface StorySession {
  /** One command's events. The run is the story's: it goes on when the reader stops reading; `stop` ends it. A second
   *  command while one runs answers `busy` (a skip of a stage of the run excepted). */
  readonly execute: (command: SessionCommand) => Stream.Stream<StoryEvent>
  /** Stops the run named, or whatever runs now. */
  readonly stop: (runId?: string) => Effect.Effect<Stopped, TavernError>
  /** Every node of the story and where it stands: its head, its `revision` (a command's `expectedRevision`), and
   *  whether it is `empty` and how a view may open on it. */
  readonly timeline: Effect.Effect<TimelineSnapshot, TavernError>
  /** The move `act` would make now on the head (on an empty story, the first turn's action), on its state or the one
   *  given, under the seed it would draw or the one given: what it leaves, nothing written. A view's
   *  `tavern.previewAct` (`@effect-tavern/sdk/frontend`). */
  readonly previewAct: (action: Action, given?: PreviewGiven) => Effect.Effect<PreviewActResult, TavernError>
}

/** A story run here: a card, the models its stages run on (when any model stage runs), and where it is kept. */
export interface LocalStory {
  readonly card: CardInput
  readonly model?: ModelLike | ((slot: Phase, task?: string, agentRef?: string) => ModelLike | undefined)
  readonly decision?: DecisionSpec | BoundDecision
  /** The player's settings by role id, the card's own companions among them (`card:<card>:<id>`), and the Hats those
   *  name. */
  readonly roles?: Pick<typeof RolesInput.Encoded, "settings" | "hats">
  /** Where the story is kept: in memory when absent (`createStoryStore`, saved with `toJSON`), or the caller's own.
   *  One holder at a time: no two live sessions over one store. */
  readonly store?: StoryStore
  /** The player's writing pack, persona and their own row on the card. */
  readonly rows?: StoryRows
  /** The player's stage policy, the outer clamp over the card, its knots and any command. */
  readonly policy?: PipelinePolicy
  /** The recent transcript's budget: the player's ceiling in tokens (none or null: no ceiling). Absent, the whole
   *  epoch is kept. */
  readonly budget?: typeof WindowRequest.Encoded
  /** Runs the card's code and Code Mode (`@effect-tavern/sdk/sandbox`). */
  readonly sandbox?: Sandbox
}

/** A story a tavern holds, by its id. */
export interface RemoteStory {
  readonly tavern: Tavern
  readonly story: number
}

/** An in-process failure as the wire's `error` event words it. */
const failureOf = (e: unknown): Failure => {
  if (e instanceof Rejected) return { code: "rejected", message: e.message }
  if (Schema.isSchemaError(e)) return { code: "invalid-request", message: e.message }
  if (e instanceof Busy) return { code: e.code, message: e.message }
  if (e instanceof Error && "code" in e && typeof e.code === "string" && !("fault" in e))
    return { code: e.code, message: e.message }
  const { code, message, status, requestId, body } = readFault(e)
  return {
    code,
    message,
    ...(status !== undefined && { status }),
    ...(requestId !== undefined && { requestId }),
    ...(body !== undefined && { body }),
  }
}

const publicEvent = (s: Session, e: Out): StoryEvent | undefined => {
  switch (e.kind) {
    case "call":
    case "exchange":
      return undefined
    case "change":
      return { kind: "change", ...timelineChange(s, e) }
    case "error":
      return { kind: "error", phase: e.phase, at: e.at, ...failureOf(Cause.squash(e.cause)) }
    default:
      return e
  }
}

const decodeStoryRows = Schema.decodeUnknownSync(StoryRowsSchema, { onExcessProperty: "error" })
const decodePolicy = Schema.decodeUnknownSync(PipelinePolicy, { onExcessProperty: "error" })
const decodeBudget = Schema.decodeUnknownSync(WindowRequest, { onExcessProperty: "error" })
const decodeRoles = Schema.decodeUnknownSync(RolesInput, { onExcessProperty: "error" })
const readRows = (raw: StoryRows | undefined): Rows => {
  if (!raw) return {}
  const cleaned = stripUndefined(raw)
  const rows = decodeStoryRows(cleaned)
  return {
    ...(rows.pack && { pack: decodeLayer(cleaned.pack) }),
    ...(rows.local && { local: rows.local }),
    ...(rows.persona !== undefined && { persona: rows.persona }),
  }
}

const local = (o: LocalStory): Effect.Effect<StorySession, TavernError, Scope.Scope> =>
  Effect.gen(function* () {
    const { card, rows, budget, policy, roles } = yield* Effect.try({
      try: () => ({
        card: decodeCard(stripUndefined(o.card)),
        rows: readRows(o.rows),
        roles: o.roles && decodeRoles(stripUndefined(o.roles)),
        policy: o.policy === undefined ? undefined : decodePolicy(stripUndefined(o.policy)),
        budget: o.budget && decodeBudget(stripUndefined(o.budget)),
      }),
      catch: (e) => new TavernError({ code: "rejected", message: e instanceof Error ? e.message : String(e) }),
    })
    const held = requestedBudget(budget)
    const store = o.store ?? createStoryStore()
    const { model, decision, sandbox } = o
    const resolveModel = (phase: Phase, task?: string, agentRef?: string) => {
      const m = typeof model === "function" ? model(phase, task, agentRef) : model
      if (!m) throw new NoModel({ ...(agentRef && { agent: agentRef }), ...(task && { work: task }) })
      return modelOf(m)
    }
    const s: Session = yield* Effect.try({
      try: () => {
        const session: Session = makeSession({
          card,
          rows: () => rows,
          model: (phase, _, task, agentRef) => resolveModel(phase, task, agentRef),
          ...(decision && { decision: () => decisionOf(decision) }),
          ...(roles && rolesOf({ ...roles, card })),
          store,
          budget: () => held,
          ...(sandbox && { preparePure: sandbox.preparePure, runCodeModeEffect: sandbox.runCodeMode }),
          evidence: storyEvidence(store, () => session.log),
          ...(policy && { storyPolicy: () => policy }),
        })
        return session
      },
      catch: (e) =>
        new TavernError({
          code: card.logic !== undefined && !sandbox ? "sandbox-fault" : "rejected",
          message: e instanceof Error ? e.message : String(e),
        }),
    })
    const turn = makeTurn(
      s,
      (_action, events) => events,
      undefined,
      () => void resolveModel("direct", "dream"),
    )
    yield* Effect.addFinalizer(() => turn.close)
    return {
      execute: (command) =>
        Stream.suspend(() => {
          try {
            return turn.start(stripUndefined(command)).pipe(
              Stream.filterMap((e) => {
                const out = publicEvent(s, e)
                return out ? Result.succeed(out) : Result.failVoid
              }),
            )
          } catch (e) {
            if (e instanceof RunOver) return Stream.empty
            return Stream.succeed<StoryEvent>({ kind: "error", ...failureOf(e) })
          }
        }),
      stop: (runId) => Effect.sync(() => turn.stop(runId === undefined ? undefined : RunId.make(runId))),
      timeline: Effect.sync(() => s.timeline()),
      previewAct: (action, given) =>
        Schema.decodeUnknownEffect(Commands.LogicTrigger)(stripUndefined(action)).pipe(
          Effect.flatMap((a) =>
            Effect.try({ try: () => s.previewAct(a, given && stripUndefined(given)), catch: (e) => e }),
          ),
          Effect.mapError((e) => {
            const { code = "rejected", message } = failureOf(e)
            return new TavernError({ code, message })
          }),
        ),
    }
  })

const remote = ({ tavern: t, story }: RemoteStory): StorySession => {
  const unreachable = (message: string) => new TavernError({ code: "unreachable", message })
  const refused = (status: number, text: string) => {
    try {
      const body = JSON.parse(text) as { code?: unknown; message?: unknown }
      if (typeof body.message === "string")
        return new TavernError({
          code: typeof body.code === "string" ? body.code : "rejected",
          message: body.message,
          status,
        })
    } catch {}
    return new TavernError({ code: "unreachable", message: `HTTP ${status} from no tavern`, status })
  }
  const json = <A>(path: string, method: "GET" | "POST", body?: unknown) =>
    sendJson<A, TavernError>(t, path, { method, story, ...(body !== undefined && { body }) }, unreachable, refused)
  return {
    execute: (command) =>
      sse<StoryEvent, TavernError>(t, "/", { method: "POST", body: command, story }, unreachable, refused).pipe(
        Stream.catch((e) =>
          Stream.succeed<StoryEvent>({
            kind: "error",
            code: e.code,
            message: e.message,
            ...(e.status !== undefined && { status: e.status }),
          }),
        ),
      ),
    stop: (runId) =>
      Effect.map(
        json<{ stopped: Stopped }>(`/stop${runId === undefined ? "" : `?runId=${encodeURIComponent(runId)}`}`, "POST"),
        (r) => r.stopped,
      ),
    timeline: json<TimelineSnapshot>("/nodes", "GET"),
    previewAct: (action, given) => json<PreviewActResult>("/preview-act", "POST", { action, ...given }),
  }
}

/** A story session: run here (`card`, optional `model`, a store) or on a tavern (`tavern`, `story`). It lives as long
 *  as its scope; closing the scope ends any run in flight and the work after it. */
export const createStorySession = (
  options: LocalStory | RemoteStory,
): Effect.Effect<StorySession, TavernError, Scope.Scope> =>
  "tavern" in options && isTavern(options.tavern) ? Effect.succeed(remote(options)) : local(options as LocalStory)
