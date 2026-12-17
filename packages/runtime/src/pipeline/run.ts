import { CallCadenceRef } from "@effect-tavern/provider"
import { Effect, Option, Result, Stream } from "effect"
import type { Assembly } from "../assembly.ts"
import type { Greeting } from "../card.ts"
import { createContextEngine, type StoryContextPort } from "../context-engine/index.ts"
import type { Derived } from "../derived.ts"
import { divertQuestions, divertSelect } from "../decision.ts"
import { NodeId } from "../ids.ts"
import { prose as proseOf, type Input, type Opening } from "../journal.ts"
import * as Log from "../log.ts"
import { Rejected } from "../rejected.ts"
import type { RunCodeModeEffect } from "../sandbox/index.ts"
import type { Change, Events, StageAction, Turn, TurnError } from "../session.ts"
import { setStage, type PostStageId } from "../stage-state.ts"
import { applyDiverts, expandStorybookText, planDiverts, settlePureDiverts, type KnotId } from "../storybook.ts"
import { offstageOver } from "../capabilities/prompt.ts"
import { callsFor, type ModelServices } from "./calls.ts"
import { emitting, type Emit } from "./events.ts"
import { recordedTo, type RecordResult } from "./outcome.ts"
import { readScene, sceneFor, unreadable, type Passage, type Transition } from "./scene.ts"
import { guard, skippable, untilStop, type TurnSignal } from "./signal.ts"
import { motifsFor } from "./stages/motifs.ts"
import { dreamerFor } from "./stages/dreamer.ts"
import { narrationFor, type Landed } from "./stages/narration.ts"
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
    readonly dreaming?: () => boolean | null | undefined
    readonly cardDreaming?: () => boolean | undefined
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
  const motifs = motifsFor(scene, story, calls, contextEngine)
  const dreamer = dreamerFor(scene, story, calls, contextEngine, runtime.dreaming, runtime.cardDreaming)
  const compose = narrationFor(scene, story, calls, contextEngine)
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

  const after = (emit: Emit, signal: TurnSignal, { id, frame }: Landed): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      const node = turnOf(id)
      if (node.end === "stopped") return
      if (frame.from !== "record" && whole(node) && (yield* polishStage(emit, signal, id, frame)) === "stop") return
      yield* settle(emit, signal, id)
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
      if (cueProbes.length) {
        const text = proseOf(draft)
        const names = scene.layer().names
        const expandedProbes = cueProbes.map((p) => ({
          ...p,
          label: expandStorybookText(p.label, names, scope),
          cue: expandStorybookText(p.cue, names, scope),
        }))
        const q = divertQuestions({ scene: text, input: draft.input, probes: expandedProbes })
        const decided = yield* calls.decisionPass(
          emit,
          "record",
          q.state,
          q.questions,
          (answers) => divertSelect(answers, expandedProbes),
          { semantic: true, onUnsettled: "skip", fullText: text ? { node: nodeId, path: settledPath } : undefined },
        )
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
  const storybookWithoutRecord = (emit: Emit, signal: TurnSignal, nodeId: NodeId): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      if (!scene.card.storybook) return
      const evaluated = yield* untilStop(signal, Effect.result(evaluateStorybook(emit, nodeId, turnOf(nodeId))))
      if (Option.isNone(evaluated) || Result.isFailure(evaluated.value)) return
      const activeKnots = evaluated.value.success
      yield* amended(emit, nodeId, (cur) => {
        const next = withActiveKnots(cur, activeKnots)
        return next === cur ? undefined : { node: next, fold: true }
      })
    })

  const settle = (emit: Emit, signal: TurnSignal, nodeId: NodeId, again = false): Effect.Effect<void, TurnError> =>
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
      const recording: Effect.Effect<string, TurnError> =
        work.needsRecord || again
          ? guard(
              signal,
              nodeId,
              "record",
              Effect.gen(function* () {
                const rec = work.needsRecord
                  ? yield* record(emit, signal, chain(nodeId), nodeId, work.context, work.pre, node)
                  : EMPTY_RECORD
                const draft = closeScene(recordedTo(turnOf(nodeId), rec))
                const activeKnots = yield* evaluateStorybook(emit, nodeId, draft)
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
                    kind === "failed" || kind === "skip" ? storybookWithoutRecord(emit, signal, nodeId) : Effect.void,
                  ),
                ),
              ),
            )
          : Effect.gen(function* () {
              const cur = turnOf(nodeId)
              const closed = closeScene(cur)
              const activeKnots = yield* evaluateStorybook(emit, nodeId, closed)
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
        !again && work.theaters.length
          ? guard(signal, nodeId, "theater", theaters(emit, nodeId, work.theaters, work, node, { gated: true })).pipe(
              Effect.flatMap((g) =>
                g.kind === "done" && !g.value.ran && !g.value.failedProducts.length
                  ? Effect.void
                  : concluded(emit, nodeId, "theater", g, (r) => mark(emit, nodeId, "theater", theaterOutcome(r))),
              ),
            )
          : Effect.void
      const [rec] = yield* Effect.all([recording, playing], { concurrency: 2 })
      if (rec !== "done" || (yield* signal.isStopped)) return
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
          nodeId,
          { text: "", note: p.note },
          "lookup",
          undefined,
          { patches: p.patches, events: p.events },
          transition,
          (l) => {
            landed = l
          },
        ),
      )
      const committed = c.kind === "done" ? c.value : landed
      if (committed) return yield* after(emit, signal, committed)
      if (c.kind !== "done") return yield* concluded(emit, nodeId, "passage", c, () => Effect.void)
    })

  const turn = (
    emit: Emit,
    signal: TurnSignal,
    parent: NodeId | null,
    submitted: Input,
    from: "lookup" | "narrate" | "record",
    base?: Turn,
    start?: Opening,
  ): Effect.Effect<void, TurnError> =>
    compose(emit, signal, parent, submitted, from, base, start).pipe(
      Effect.flatMap((landed) => (landed ? after(emit, signal, landed) : Effect.void)),
      inSession,
    )

  const sibling = (
    nodeId: NodeId,
    from: "lookup" | "narrate" | "record",
    signal: TurnSignal,
    patch?: Partial<Turn>,
  ) => {
    const original = turnOf(nodeId)
    const base = { ...original, ...patch, input: original.input }
    return emitting((emit) => turn(emit, signal, base.parent, patch?.input ?? base.input, from, base), rest(), signal)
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
    runStage: (a: Extract<StageAction, { kind: "runStage" }>, signal: TurnSignal): Events => {
      const t = turnOf(a.node)
      const refuse = (message: string) => Stream.fail(new Rejected({ message }))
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
          return run((emit) => settle(emit, signal, a.node, true))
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
              const g = yield* guard(signal, a.node, "theater", theater(emit, p, t, work, "demand"))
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
            if (stage === "record") yield* storybookWithoutRecord(emit, signal, nodeId)
          }).pipe(inSession),
        rest(nodeId),
        signal,
      ),
  }
}
