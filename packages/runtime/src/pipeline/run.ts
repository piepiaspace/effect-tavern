import { CallCadenceRef } from "@effect-tavern/provider"
import { Effect, Option, Result, Stream } from "effect"
import type { Assembly } from "../assembly.ts"
import type { Card, Greeting } from "../card.ts"
import { createContextEngine, type StoryContextPort } from "../context-engine/index.ts"
import type { Derived } from "../derived.ts"
import { divertQuestions, divertSelect } from "../decision.ts"
import { NodeId } from "../ids.ts"
import { prose as proseOf } from "../journal.ts"
import * as Log from "../log.ts"
import { Rejected } from "../rejected.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { StageCommand } from "../session-command.ts"
import type { Change, Events, Turn, TurnError } from "../session.ts"
import { setStage, type PostStageId } from "../stage-state.ts"
import { applyDiverts, expandStorybookText, planDiverts, settlePureDiverts, type KnotId } from "../storybook.ts"
import type { ExecutionPlan, PipelinePolicy } from "../plan.ts"
import { ModelRouter } from "../capabilities/env.ts"
import { sceneOf } from "../capabilities/record.ts"
import { bound } from "./bind.ts"
import { offstageOver } from "../capabilities/prompt.ts"
import { callsFor, type ModelServices } from "./calls.ts"
import { emitting, type Emit } from "./events.ts"
import { recordedTo, type RecordResult } from "./outcome.ts"
import { readScene, sceneFor, unreadable, type Passage, type Transition } from "./scene.ts"
import { guard, skippable, untilStop, type TurnSignal } from "./signal.ts"
import { motifsFor } from "./stages/motifs.ts"
import { dreamerFor } from "./stages/dreamer.ts"
import { narrationFor, type Landed, type TurnSpec } from "./stages/narration.ts"
import { plansFor } from "./plans.ts"
import { postStagesFor } from "./stages/post-stages.ts"
import type { StoryLog } from "./story.ts"

export const pipelineFor = (
  A: Assembly,
  story: StoryLog,
  derived: Derived,
  models: ModelServices,
  runtime: {
    readonly evidence: StoryContextPort
    readonly runCodeModeEffect?: RunCodeModeEffect
    /** The story's policy: the player's outer clamp (plan.ts). */
    readonly story?: () => PipelinePolicy | undefined
    /** The story's stored dreaming switch (library.ts `story.dreaming`); null or none follows the card. */
    readonly dreaming?: () => boolean | null | undefined
    /** The card as it stands now (its latest version). */
    readonly card: () => Card
  },
) => {
  const calls = callsFor(models, story.backoff)
  const contextEngine = createContextEngine({
    compiledState: A.prepared.state,
    compiledLogic: A.prepared.logic,
    ask: offstageOver(A, calls.hatOf),
    evidence: runtime.evidence,
    runCodeModeEffect: runtime.runCodeModeEffect,
  })
  const scene = sceneFor(A, story, derived, calls, contextEngine)
  const { planOf, planAt, clamped } = plansFor(scene, story, derived, runtime)
  const motifs = motifsFor(scene, story, calls, contextEngine, planAt)
  const dreamer = dreamerFor(scene, story, calls, contextEngine, planAt)
  const compose = narrationFor(scene, story, calls, contextEngine, planOf)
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
  const whole = (t: Turn) => t.end === "end" || t.end === "over"
  /** A turn's calls come back turn after turn and share their head (request.ts): the session cadence (provider cache.ts).
   *  The background jobs a turn leaves (motifs, handoff, dream) run outside it and set their own. */
  const inSession = <A, E, R>(e: Effect.Effect<A, E, R>) => Effect.provideService(e, CallCadenceRef, "session")

  const after = (emit: Emit, signal: TurnSignal, { id, frame, plan }: Landed): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      const node = turnOf(id)
      if (node.end === "stopped") return
      if (plan.stages.polish && whole(node) && (yield* polishStage(emit, signal, id, frame)) === "stop") return
      yield* settle(emit, signal, id, plan.stages)
    })

  const EMPTY_RECORD: RecordResult = { patches: [], events: [] }

  const withActiveKnots = (t: Turn, nextIds: readonly KnotId[] | undefined): Turn => {
    if (nextIds !== undefined) return { ...t, activeKnots: nextIds }
    if (t.activeKnots === undefined) return t
    const { activeKnots: _drop, ...rest } = t
    return rest
  }

  /** Post-turn backward storybook divert evaluation: pure `when` edges fire in 0ms; semantic `cue` edges use
   *  `calls.decisionPass` over the completed `<scene>`. When the probe is absent, blocked, or unsettled (`undefined`),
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
      const preEvents = [...(draft.opening?.events ?? []), ...parentDerived.post]
      const beforeIds = parentDerived.activeKnots(pre, preEvents)
      const settledPath = [...parentPath, draft]
      const after = derived.at(settledPath)
      const scope = after.context()
      const { pureFired, cueProbes } = planDiverts(book, beforeIds, scope, after.events)
      let firedCueIds = new Set<string>()
      // a cue reads what the scene established, never what the player only meant; it is an offstage call
      const est = scene.established(draft)
      if (cueProbes.length && est && gates.offstage) {
        const { prose: text, input } = sceneOf(est)
        const names = scene.layer().names
        const expandedProbes = cueProbes.map((p) => ({
          ...p,
          label: expandStorybookText(p.label, names, scope),
          cue: expandStorybookText(p.cue, names, scope),
        }))
        const q = divertQuestions({ scene: text, input, probes: expandedProbes })
        const decided = yield* Effect.gen(function* () {
          const router = yield* ModelRouter
          return yield* router.decide(
            "record",
            q.state,
            q.questions,
            (answers) => divertSelect(answers, expandedProbes),
            { semantic: true, onUnsettled: "skip", ...(text && { exposure: "full" as const }) },
          )
        }).pipe(bound(calls, emit, undefined, { scene: { node: nodeId, path: settledPath } }))
        if (decided?.length) firedCueIds = new Set(decided)
      }
      if (!firedCueIds.size) return undefined
      return settlePureDiverts(book, applyDiverts(beforeIds, pureFired, firedCueIds, cueProbes), scope, after.events)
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
   *  record run again on the node (the player's ask), with no theater. Record and the theaters run beside each other
   *  and neither ends the other (#346): each concludes on the node, and a failure that leaves the stream failing
   *  surfaces once both are done. */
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
      const recorded = work.needsRecord && gates.record
      const recording: Effect.Effect<string, TurnError> =
        recorded || again
          ? guard(
              signal,
              nodeId,
              "record",
              Effect.gen(function* () {
                const rec = recorded
                  ? yield* record(emit, signal, chain(nodeId), nodeId, work.context, work.pre, node)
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
      const playing =
        !again && gates.theater && work.theaters.length
          ? guard(signal, nodeId, "theater", theaters(emit, nodeId, work.theaters, work, node, { gated: true })).pipe(
              Effect.flatMap((g) =>
                g.kind === "done" && !g.value.ran && !g.value.failedProducts.length
                  ? Effect.void
                  : concluded(emit, nodeId, "theater", g, (r) => mark(emit, nodeId, "theater", theaterOutcome(r))),
              ),
            )
          : Effect.void
      const [recordOutcome, theaterOutcome_] = yield* Effect.all([Effect.result(recording), Effect.result(playing)], {
        concurrency: 2,
      })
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
      end: "end",
      reply: [{ type: "text", text: named(g.text ?? "") }],
      ...((g.patches?.length || g.events?.length) && {
        opening: { patches: g.patches ?? [], events: g.events ?? [] },
      }),
      patches: [],
      events: [],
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
        ...(p.end && { end: "over" as const }),
      }
      if (!p.note?.trim()) {
        const child = greet(p, nodeId, transition, emit)
        yield* emit({ kind: "change", head: nodeId, node: scene.project(turnOf(nodeId)) })
        return yield* emit({ kind: "change", ...child })
      }
      let landed: Landed | undefined
      const c = yield* skippable(
        signal,
        nodeId,
        "passage",
        compose(
          emit,
          signal,
          {
            parent: nodeId,
            input: { text: "", note: p.note },
            from: "lookup",
            opening: { patches: p.patches, events: p.events },
            transition,
          },
          (l) => {
            landed = l
          },
        ),
      )
      const committed = c.kind === "done" ? c.value : landed
      if (committed) return yield* after(emit, signal, committed)
      if (c.kind !== "done") return yield* concluded(emit, nodeId, "passage", c, () => Effect.void)
    })

  const turn = (emit: Emit, signal: TurnSignal, spec: TurnSpec): Effect.Effect<void, TurnError> =>
    compose(emit, signal, spec).pipe(
      Effect.flatMap((landed) => (landed ? after(emit, signal, landed) : Effect.void)),
      inSession,
    )

  /** A sibling of `nodeId`: the same turn under the same parent, started at a later stage, from what that turn was
   *  made of. Nothing of the original is reused except what the stage order already fixed before the start point: a
   *  swipe rolls the action again, a reword keeps what it established, an edit settles the player's prose (`prose`)
   *  or the prose kept under their revised line. */
  const sibling = (
    nodeId: NodeId,
    from: "lookup" | "narrate" | "record",
    signal: TurnSignal,
    change: { readonly input?: Turn["input"]; readonly prose?: TurnSpec["prose"] } = {},
  ) => {
    const base = turnOf(nodeId)
    const { action, facts, stages, supplied } = story.kept.get(nodeId) ?? {}
    const spec: TurnSpec = {
      parent: base.parent,
      base,
      from,
      input: change.input ?? base.input,
      ...(action && { action }),
      ...(facts !== undefined && { facts }),
      ...(stages && { stages }),
      // a swipe keeps prose the caller supplied; a reword writes its own
      ...(change.prose
        ? { prose: change.prose }
        : from === "lookup" && supplied === "caller" && { prose: { reply: base.reply, by: "caller" as const } }),
    }
    return emitting((emit) => turn(emit, signal, spec), rest(), signal)
  }

  return {
    card: scene.card,
    compiledState: scene.compiledState,
    derived,
    layer: scene.layer,
    theaters: listTheaters,
    catalogs: scene.catalogs,
    named: scene.named,
    project: scene.project,
    change,
    prepareMotifs: motifs.prepareMotifs,
    prepareDream: dreamer.prepareDream,
    prepareHandoff: dreamer.prepareHandoff,
    amend: scene.amend,
    closeScene: scene.closeScene,
    turn,
    sibling,
    greet,
    /** One stage of a node run again on the player's ask. A stage the story's policy closes is refused; record and the
     *  theaters need the scene the node established, polish its prose. */
    runStage: (a: Extract<StageCommand, { kind: "runStage" }>, signal: TurnSignal): Events => {
      const t = turnOf(a.node)
      const refuse = (message: string) => Stream.fail(new Rejected({ message }))
      if (a.stage !== "passage") {
        const closed = clamped(a.stage)
        if (closed) return Stream.fail(closed)
        if (a.stage === "polish" ? !proseOf(t) : !scene.established(t))
          return refuse(
            a.stage === "polish"
              ? `node ${a.node}: no prose to polish`
              : `node ${a.node}: ${a.stage} requires established prose or explicit facts`,
          )
      }
      const run = (body: (emit: Emit) => Effect.Effect<unknown, TurnError>) =>
        emitting((emit) => inSession(body(emit)), rest(a.node), signal)
      switch (a.stage) {
        case "polish":
          return run((emit) =>
            Effect.gen(function* () {
              const reading = yield* readScene(a.node, () => scene.readingOf(t))
              yield* polishStage(emit, signal, a.node, reading, true)
            }),
          )
        case "record":
          return run((emit) => settle(emit, signal, a.node, { ...planAt(a.node), record: true }, true))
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
              const work = yield* readScene(a.node, () => scene.sceneContext(chain(t.parent), t))
              if (a.product === undefined) return yield* theatersAgain(emit, signal, a.node, work)
              const p = listTheaters().find((x) => x.id === a.product)
              if (!p) return yield* new Rejected({ message: `${a.product}: not a theater of this card` })
              const g = yield* guard(signal, a.node, "theater", theater(emit, p, scene.established(t)!, work, "demand"))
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
