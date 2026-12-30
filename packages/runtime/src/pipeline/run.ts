import { stageMounts } from "../external-tools.ts"
import type { ExternalTools } from "../external-mcp.ts"
import { CallCadenceRef } from "@effect-tavern/provider/src/cache.ts"
import { Deferred, Effect, Option, Result, Stream } from "effect"
import type { Assembly } from "../assembly.ts"
import type { Card, Greeting } from "../card.ts"
import { createContextEngine, type StoryContextPort } from "../context-engine/index.ts"
import type { Derived } from "../derived.ts"
import { NodeId } from "../ids.ts"
import { laid, prose as proseOf, suppliedBy } from "../journal.ts"
import * as Log from "../log.ts"
import { Rejected } from "../rejected.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { StageCommand } from "../session-command.ts"
import type { Change, Events, Turn, TurnError } from "../session.ts"
import { setStage, type PostStageId } from "../stage-state.ts"
import type { KnotId } from "../storybook.ts"
import { theaterInputPhase } from "../theater.ts"
import type { ExecutionPlan, PipelinePolicy, StageExecution } from "../plan.ts"
import { executeDivert } from "../capabilities/divert.ts"
import { bound } from "./bind.ts"
import { offstageOver } from "../capabilities/prompt.ts"
import { callsFor, type ModelServices } from "./calls.ts"
import { emitting, type Emit } from "./events.ts"
import { recordedTo } from "./outcome.ts"
import { readScene, sceneFor, unreadable, type Passage, type Transition } from "./scene.ts"
import { guard, untilStop, type TurnSignal } from "./signal.ts"
import { mediaFor } from "./stages/media.ts"
import { motifsFor } from "./stages/motifs.ts"
import { dreamerFor } from "./stages/dreamer.ts"
import { narrationFor, type Landed, type TurnSpec } from "./stages/narration.ts"
import { plansFor } from "./plans.ts"
import { routesOf } from "./routes.ts"
import { postStagesFor } from "./stages/post-stages.ts"
import type { StoryLog } from "./story.ts"

export const pipelineFor = (
  A: Assembly,
  story: StoryLog,
  derived: Derived,
  models: ModelServices,
  runtime: {
    readonly external?: ExternalTools | undefined
    readonly mediaTools?: ((agent: string) => ExternalTools | undefined) | undefined
    readonly mediaMounts?: (() => readonly string[]) | undefined
    readonly evidence: StoryContextPort
    readonly runCodeModeEffect?: RunCodeModeEffect
    /** The story's policy: the player's outer clamp (plan.ts). */
    readonly story?: () => PipelinePolicy | undefined
    /** The card as it stands now (its latest version). */
    readonly card: () => Card
    readonly execution: () => StageExecution
  },
) => {
  const calls = callsFor(models, story.backoff)
  const contextEngine = createContextEngine({
    compiledState: A.prepared.state,
    settleTurn: derived.settleTurn,
    ask: offstageOver(A),
    evidence: runtime.evidence,
    runCodeModeEffect: runtime.runCodeModeEffect,
  })
  const scene = sceneFor(A, story, derived, calls, contextEngine)
  const routes = routesOf(models)
  const { freeze, withExternal } = stageMounts(runtime.external)
  const { planOf, planAt, askedAt, clamped, standing, unwritable, ahead } = plansFor(scene, story, derived, {
    ...runtime,
    freeze,
    models,
    routes,
  })
  const motifs = motifsFor(scene, story, calls, contextEngine, planAt, routes)
  const dreamer = dreamerFor(scene, story, calls, contextEngine, planAt, askedAt, routes)
  const media = mediaFor(scene, story, calls, planAt, routes, runtime.mediaTools, runtime.mediaMounts)
  const { pend, fill, compose, retry } = narrationFor(
    scene,
    story,
    calls,
    contextEngine,
    planOf,
    withExternal,
    unwritable,
  )
  const { polishStage, theaters, theatersAgain, theaterOutcome } = postStagesFor(scene, story, calls)
  const {
    named,
    theaters: listTheaters,
    change,
    theater,
    patch,
    amended,
    recordWork,
    record,
    concluded,
    passageAt,
    closeScene,
    mark,
  } = scene
  const { held, chain, turnOf, commit, file, rest } = story
  const whole = (t: Turn) => t.proseStatus === "generated" || t.proseStatus === "supplied"
  /** A turn's calls come back turn after turn and share their head (request.ts): the session cadence (provider cache.ts).
   *  The background jobs a turn leaves (motifs, dream, media) run outside it and set their own. */
  const inSession = <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.provideService(e, CallCadenceRef, "session")

  const after = (emit: Emit, signal: TurnSignal, { id, frame, stages }: Landed): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      if (
        stages.polish !== "off" &&
        whole(turnOf(id)) &&
        (yield* polishStage(emit, signal, id, frame, stages.polish)) === "stop"
      )
        return
      yield* settle(emit, signal, id, stages)
    })

  const EMPTY_RECORD = { patches: [], events: [] }

  const withActiveKnots = (t: Turn, nextIds: readonly KnotId[] | undefined): Turn => {
    if (nextIds !== undefined) return { ...t, activeKnots: nextIds }
    if (t.activeKnots === undefined) return t
    const { activeKnots: _drop, ...rest } = t
    return rest
  }

  /** Post-turn backward storybook divert evaluation (capabilities/divert.ts): pure `when` edges fire in 0ms; semantic
   *  `cue` edges ask the decision model over the completed `<scene>`. When the probe is absent, blocked, or unsettled (`undefined`),
   *  the knot stays put — never speculatively advancing or injecting directions. */
  const evaluateStorybook = (
    emit: Emit,
    nodeId: NodeId,
    draft: Turn,
    gates: Pick<ExecutionPlan["stages"], "offstage">,
  ): Effect.Effect<readonly KnotId[] | undefined, TurnError> =>
    Effect.gen(function* () {
      const book = scene.card.storybook
      if (!book) return undefined
      const parentPath = chain(draft.parent)
      const parentDerived = derived.at(parentPath)
      const pre = parentDerived.settle(draft).pre
      const preEvents = [...(draft.pre?.events ?? []), ...parentDerived.post]
      const beforeIds = parentDerived.activeKnots(pre, preEvents)
      const settledPath = [...parentPath, draft]
      const after = derived.at(settledPath)
      const scope = after.context()
      // a cue reads what the scene established, never what the player only meant; asking it is offstage work
      const est = scene.established(draft)
      if (!est || !gates.offstage) return undefined
      const { activeKnots, fired } = yield* executeDivert({
        storybook: book,
        activeKnots: beforeIds,
        scene: est,
        context: scope,
        events: after.events,
        names: scene.layer.names,
      }).pipe(bound(calls, emit, undefined, { scene: { node: nodeId, path: settledPath } }))
      return fired.length ? activeKnots : undefined
    })

  /** The storybook moves on the committed scene whether or not record wrote anything (#346): when record fails, or the
   *  player declines it (a skip in the run or later), the storybook is evaluated from the parent's knots on the state
   *  as record left it, so cue diverts advance while the node keeps record failed or skipped. A rerun of record
   *  evaluates afresh from the parent's knots. A Stop writes nothing; a probe that fails leaves the knots where they
   *  stand, as an unsure one does. */
  const storybookWithoutRecord = (
    emit: Emit,
    signal: TurnSignal,
    nodeId: NodeId,
    gates: Pick<ExecutionPlan["stages"], "offstage">,
  ): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      if (!scene.card.storybook) return
      const evaluated = yield* untilStop(signal, Effect.result(evaluateStorybook(emit, nodeId, turnOf(nodeId), gates)))
      if (Option.isNone(evaluated) || Result.isFailure(evaluated.value)) return
      const activeKnots = evaluated.value.success
      yield* amended(emit, nodeId, (cur) => {
        const next = withActiveKnots(cur, activeKnots)
        return next === cur ? undefined : { node: next, fold: true }
      })
    })

  /** Record, the theaters and the storybook over a landed scene, as far as `gates` (the turn's plan) open them; `again`:
   *  record run again on the node (the player's ask), with no theater. The theaters are one stage on two tracks (#381):
   *  those of the `scene` phase run beside record, and those of `postState` once it is through, off, skipped or failed
   *  as it may be, on the state it left; a skip of the stage declines both. Record and the theaters never end one
   *  another (#346): each concludes on the node, and a failure that leaves the stream failing surfaces once both are
   *  done. */
  const settle = (
    emit: Emit,
    signal: TurnSignal,
    nodeId: NodeId,
    gates: ExecutionPlan["stages"],
    again = false,
  ): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      if (yield* signal.isStopped) return
      const node = turnOf(nodeId)
      let work: ReturnType<typeof recordWork>
      try {
        work = recordWork(chain(node.parent), node)
      } catch (cause) {
        const error = unreadable(nodeId, cause)
        if (again) return yield* error
        return yield* concluded(emit, nodeId, "record", { kind: "failed", error }, () => Effect.void)
      }
      const recorded = work.needsRecord && gates.record !== "off"
      const recording: Effect.Effect<string, TurnError> =
        recorded || again
          ? guard(
              signal,
              nodeId,
              "record",
              Effect.gen(function* () {
                const rec = recorded
                  ? yield* record(emit, signal, chain(nodeId), work.context, work.pre, node, gates.record)
                  : EMPTY_RECORD
                const draft = closeScene(recordedTo(turnOf(nodeId), rec))
                const activeKnots = yield* evaluateStorybook(emit, nodeId, draft, gates)
                return { rec, activeKnots }
              }),
            ).pipe(
              Effect.flatMap((g) =>
                concluded(emit, nodeId, "record", g, ({ rec, activeKnots }) =>
                  amended(emit, nodeId, (cur) => ({
                    node: withActiveKnots(closeScene(recordedTo(cur, rec)), activeKnots),
                    fold: true,
                  })),
                ).pipe(
                  Effect.tap((kind) =>
                    kind === "failed" || kind === "skip"
                      ? storybookWithoutRecord(emit, signal, nodeId, gates)
                      : Effect.void,
                  ),
                ),
              ),
            )
          : Effect.gen(function* () {
              const cur = turnOf(nodeId)
              const closed = closeScene(cur)
              const activeKnots = yield* evaluateStorybook(emit, nodeId, closed, gates)
              if (yield* signal.isStopped) return "stop"
              const next = withActiveKnots(closed, activeKnots)
              if (next !== cur) {
                const knotsChanged = next.activeKnots !== cur.activeKnots
                yield* knotsChanged
                  ? amended(emit, nodeId, (t) => ({ node: withActiveKnots(closeScene(t), activeKnots), fold: true }))
                  : patch(emit, nodeId, (t) => closeScene(t))
              }
              return "done"
            })
      const recordThrough = yield* Deferred.make<void>()
      const playing =
        !again && gates.theater !== "off" && work.theaters.length
          ? guard(
              signal,
              nodeId,
              "theater",
              theaters(emit, signal, nodeId, work.theaters, node, {
                gated: true,
                forms: gates,
                recorded: Deferred.await(recordThrough),
              }),
            ).pipe(
              Effect.flatMap((g) =>
                g.kind === "done" && !g.value.ran && !g.value.failedProducts.length
                  ? Effect.void
                  : concluded(emit, nodeId, "theater", g, (r) => mark(emit, nodeId, "theater", theaterOutcome(r))),
              ),
            )
          : Effect.void
      const [recordOutcome, theaterOutcome_] = yield* Effect.all(
        [
          Effect.result(recording).pipe(Effect.tap(() => Deferred.succeed(recordThrough, undefined))),
          Effect.result(playing),
        ],
        { concurrency: 2 },
      )
      if (Result.isFailure(recordOutcome)) return yield* Effect.fail(recordOutcome.failure)
      if (Result.isFailure(theaterOutcome_)) return yield* Effect.fail(theaterOutcome_.failure)
      if (recordOutcome.success !== "done" || (yield* signal.isStopped)) return
      if (turnOf(nodeId).stages?.passage?.status === "skipped") return
      const p = yield* readScene(nodeId, () => passageAt(nodeId))
      if (p) yield* passage(emit, signal, nodeId, p)
    })

  const greet = (g: Greeting, parent: NodeId | null = null, transition?: Transition, emit?: Emit): Change => {
    const also = transition && parent !== null ? [setStage(turnOf(parent), "passage", { status: "committed" })] : []
    const parentPath = chain(parent)
    const draft: Omit<Turn, "id"> = {
      parent,
      seed: held.log.next,
      input: { text: "" },
      read: [],
      deliveries: [],
      proseStatus: g.text ? "supplied" : "omitted",
      reply: [{ type: "text", text: named(g.text ?? "") }],
      ...((g.patches?.length || g.events?.length) && {
        pre: { patches: g.patches ?? [], events: g.events ?? [] },
      }),
      theaters: {},
      ...transition,
    }
    const next = Log.addWith(held.log, draft, also)
    const added = next[1].node!
    derived.at(parentPath).settle(added)
    return change(emit ? commit(emit, next) : held.commit(next))
  }

  const passage = (emit: Emit, signal: TurnSignal, nodeId: NodeId, p: Passage): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      file(nodeId, emit.take())
      const transition: Transition = {
        passage: true as const,
        ...(p.boundary && { boundary: true as const }),
        ...(p.end && { over: "passage" as const }),
      }
      if (!p.note?.trim()) {
        const child = greet(p, nodeId, transition, emit)
        yield* emit({ kind: "change", head: nodeId, revision: child.revision, node: scene.project(turnOf(nodeId)) })
        return yield* emit({ kind: "change", ...child })
      }
      // the passage's node is written at once, before any model is asked, and the same write commits the parent's
      // passage: from then on the passage is that node, and a skip has nothing left to decline. A passage refused
      // before its node (its pre, its plan) is the passage's outcome on the parent.
      const pended = yield* Effect.result(
        pend(emit, signal, {
          parent: nodeId,
          input: { text: "", note: p.note },
          from: "lookup",
          ...((p.patches?.length || p.events?.length) && {
            pre: { patches: p.patches ?? [], events: p.events ?? [] },
          }),
          transition,
        }),
      )
      if (Result.isFailure(pended))
        return yield* concluded(emit, nodeId, "passage", { kind: "failed", error: pended.failure }, () => Effect.void)
      if (!pended.success) return
      // prose that fails is that node's outcome (`failed`, its fault on it, narrated again in place), and the turn
      // before it stands
      const landed = yield* fill(emit, signal, pended.success).pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (landed) yield* after(emit, signal, landed)
    })

  const turn = (emit: Emit, signal: TurnSignal, spec: TurnSpec): Effect.Effect<void, TurnError> =>
    compose(emit, signal, spec).pipe(
      Effect.flatMap((landed) => (landed ? after(emit, signal, landed) : Effect.void)),
      inSession,
    )

  /** A sibling of `nodeId`: the same turn under the same parent, started at a later stage, from what that turn was
   *  made of, as its node keeps it. Nothing of the original is reused except what the stage order already fixed before
   *  the start point: a swipe rolls its `pre.act` again, a reword and an edit copy its pre whole, seed and all, an
   *  edit settles the player's prose (`prose`) or the prose kept under their revised line. */
  const sibling = (
    nodeId: NodeId,
    from: "lookup" | "narrate" | "record",
    signal: TurnSignal,
    change: { readonly input?: Turn["input"]; readonly prose?: TurnSpec["prose"] } = {},
  ) => {
    const base = turnOf(nodeId)
    const act = base.pre?.act
    const spec: TurnSpec = {
      parent: base.parent,
      base,
      from,
      input: change.input ?? base.input,
      ...(act && { action: { type: act.type, ...(act.payload !== undefined && { payload: act.payload }) } }),
      ...(base.facts !== undefined && { facts: base.facts }),
      ...(base.commandStages && { stages: base.commandStages }),
      // a swipe keeps prose the caller supplied with the turn's command; a reword writes its own
      ...(change.prose
        ? { prose: change.prose }
        : from === "lookup" &&
          !laid(base) &&
          suppliedBy(base) === "caller" && { prose: { reply: base.reply, by: "caller" as const } }),
    }
    return emitting((emit) => turn(emit, signal, spec), rest(), signal)
  }

  return {
    scene,
    derived,
    prepareMotifs: motifs.prepareMotifs,
    planAt,
    ahead,
    prepareDream: dreamer.prepareDream,
    ...media,
    turn,
    sibling,
    greet,
    /** One stage of a node run again on the player's ask. A stage the story's policy closes is refused; record and the
     *  theaters need the scene the node established, polish its prose; narrate, a node whose prose failed or was
     *  stopped before any (narration.ts `retry`), the stages after it following as in its turn. */
    runStage: (a: Extract<StageCommand, { kind: "runStage" }>, signal: TurnSignal): Events => {
      const t = turnOf(a.node)
      const refuse = (message: string) => Stream.fail(new Rejected({ message }))
      if (a.stage !== "passage") {
        const closed = clamped(a.stage)
        if (closed) return Stream.fail(closed)
        if (a.stage !== "narrate" && (a.stage === "polish" ? !proseOf(t) : !scene.established(t)))
          return refuse(
            a.stage === "polish"
              ? `node ${a.node}: no prose to polish`
              : `node ${a.node}: ${a.stage} requires established prose or explicit facts`,
          )
      }
      const run = (body: (emit: Emit) => Effect.Effect<unknown, TurnError>) =>
        emitting((emit) => inSession(body(emit)), rest(a.node), signal)
      switch (a.stage) {
        case "narrate":
          return run((emit) =>
            retry(emit, signal, a.node, standing).pipe(
              Effect.flatMap((landed) => (landed ? after(emit, signal, landed) : Effect.void)),
            ),
          )
        case "polish":
          return run((emit) =>
            Effect.gen(function* () {
              const reading = yield* readScene(a.node, () => scene.readingOf(t))
              yield* polishStage(emit, signal, a.node, reading, askedAt(a.node, "polish").polish, true)
            }),
          )
        case "record":
          return run((emit) => settle(emit, signal, a.node, askedAt(a.node, "record"), true))
        case "passage": {
          if (Log.children(held.log, a.node).length) return refuse("passage requires a leaf node")
          return run((emit) =>
            Effect.gen(function* () {
              const p = yield* readScene(a.node, () => passageAt(a.node))
              if (!p) return yield* new Rejected({ message: `node ${a.node}: no passage opens here` })
              yield* passage(emit, signal, a.node, p)
            }),
          )
        }
        case "theater":
          return run((emit) =>
            Effect.gen(function* () {
              const forms = askedAt(a.node, "theater")
              if (a.product === undefined) return yield* theatersAgain(emit, signal, a.node, forms)
              const p = listTheaters.find((x) => x.id === a.product)
              if (!p) return yield* new Rejected({ message: `${a.product}: not a theater of this card` })
              const work = yield* readScene(a.node, () => scene.theaterWork(theaterInputPhase(p), a.node))
              const g = yield* guard(
                signal,
                a.node,
                "theater",
                theater(emit, signal, p, scene.established(t)!, work, "demand", t, forms),
              )
              if (g.kind === "failed") return yield* Effect.fail(g.error)
              if (g.kind === "skip") return yield* amended(emit, a.node, (cur) => scene.declined(cur, "theater"))
              if (g.kind !== "done") return
              yield* patch(emit, a.node, (cur) => {
                const next = { ...cur, theaters: { ...cur.theaters, ...g.value } }
                const was = cur.stages?.theater
                if (!was?.failedProducts?.includes(p.id) || !(p.id in g.value)) return next
                const left = was.failedProducts.filter((id) => id !== p.id)
                return setStage(
                  next,
                  "theater",
                  left.length ? { ...was, failedProducts: left } : { status: "committed" },
                )
              })
            }),
          )
      }
    },
    /** Declines a stage of a settled node; declining record then moves the storybook on the scene as it stands. */
    skipStage: (nodeId: NodeId, stage: PostStageId, signal: TurnSignal): Events =>
      emitting(
        (emit) =>
          Effect.gen(function* () {
            const t = turnOf(nodeId)
            if (stage === "passage") {
              if (Log.children(held.log, nodeId).length)
                return yield* new Rejected({ message: "passage requires a leaf node" })
              const p = t.stages?.passage?.status === "failed" || (yield* readScene(nodeId, () => passageAt(nodeId)))
              if (!p) return yield* new Rejected({ message: `node ${nodeId}: no passage to skip` })
            }
            const c = yield* Effect.suspend(() => {
              try {
                return Effect.succeed(scene.amend(nodeId, (cur) => scene.declined(cur, stage)))
              } catch (cause) {
                if (cause instanceof Rejected) return Effect.fail(cause)
                throw cause
              }
            })
            if (!c) return yield* new Rejected({ message: `node ${nodeId}: no ${stage} to decline` })
            yield* emit({ kind: "change", ...c })
            if (stage === "record") yield* storybookWithoutRecord(emit, signal, nodeId, planAt(nodeId))
          }).pipe(inSession),
        rest(nodeId),
        signal,
      ),
  }
}
