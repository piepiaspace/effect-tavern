import { NodeId } from "../ids.ts"
import { Rejected } from "../rejected.ts"
import { Effect, Stream } from "effect"
import { Effect_, type Greeting } from "../card.ts"
import type { Input } from "../journal.ts"
import { setStage, type StageMap, type PostStageId } from "../stage-state.ts"
import { guard, skippable, type TurnSignal } from "./signal.ts"
import { recordedTo } from "./outcome.ts"
import * as Log from "../log.ts"
import type { Assembly } from "../assembly.ts"
import { withCatalogs } from "../product.ts"
import type { RecordResult } from "../world.ts"
import type { Derived } from "../derived.ts"
import { callsFor, type ModelServices } from "./calls.ts"
import { emitting, type Emit } from "./events.ts"
import { narrationFor, narrated, type Landed } from "./stages/narration.ts"
import { postStagesFor } from "./stages/post-stages.ts"
import { readScene, unreadable, sceneFor, type Transition, type Passage } from "./scene.ts"
import type { StoryLog } from "./story.ts"
import type { Turn, Change, TurnError, StageAction, Events } from "../session.ts"

export const pipelineFor = (A: Assembly, story: StoryLog, derived: Derived, models: ModelServices) => {
  const calls = callsFor(A, models)
  const scene = sceneFor(A, story, derived, calls)
  const compose = narrationFor(scene, story, calls, models.hat)
  const { checkStage, polishStage, theaters, theatersAgain, theaterOutcome } = postStagesFor(scene, story, calls)
  const {
    catalogs,
    named,
    products,
    change,
    theater,
    patch,
    amended,
    recordWork,
    record,
    concluded,
    passageAt,
    passageDone,
    recorded,
    closeScene,
    mark,
  } = scene
  const { held, chain, turnOf, commit, file, rest } = story
  const whole = (t: Turn) => t.end === "end" || t.end === "over"
  /** Everything after a node lands: check; when the first draft broke a guard rule or missed a MUST, one rewrite that
   *  lands as its sibling (the first draft stays as the version before it); polish; then the scene settles. A stopped
   *  node ends the run; a truncated one is not judged or polished (its prose is a fragment), only settled. */
  const after = (emit: Emit, signal: TurnSignal, { id, frame }: Landed): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      let at = id
      if (turnOf(at).end === "stopped") return
      if (whole(turnOf(at))) {
        const verdict = yield* checkStage(emit, signal, at, frame)
        if (verdict === "stop") return
        const missed = verdict ? frame.brief.must.filter((m) => !verdict.fired.includes(m)) : []
        // the player's own prose (an edit) is never rewritten: its verdict is recorded and stands
        if (verdict && frame.from !== "check" && (verdict.violated.length || missed.length)) {
          if (yield* signal.isStopped) return
          const correction = [...verdict.violated.map((r) => `rule "${r}"`), ...missed.map((m) => `missed MUST ${m}`)]
          const again = yield* Effect.result(frame.narrate({ ...frame.target, replace: at }, correction.join("; ")))
          if (again._tag === "Failure" || again.success.kind === "none") {
            file(at, emit.take()) // the rewrite's calls are the first draft's, which stands
            // stopped before its first character: the run ends on the first draft; failed before it: it goes on there
            if (again._tag === "Success" || signal.stopped()) return
          } else {
            const n = again.success
            // the rewrite shares the first draft's lookup and brief, so their marks; the first draft's verdict (and
            // anything else decided on it) is the first draft's alone
            const { lookup, direct } = turnOf(id).stages ?? {}
            const shared: StageMap = { ...(lookup && { lookup }), ...(direct && { direct }) }
            at = yield* frame.land(n.parts, n.end, narrated(shared, n), "rewrite")
            if (n.end === "stopped") return
            if (n.end === "end" && (yield* checkStage(emit, signal, at, frame)) === "stop") return
          }
        }
        if (frame.from !== "check" && whole(turnOf(at)) && (yield* polishStage(emit, signal, at, frame)) === "stop")
          return
      }
      yield* settle(emit, signal, at)
    })

  const EMPTY_RECORD: RecordResult = { changes: [], products: {}, answers: {} }
  /** record ∥ theater on a landed node, then its passage when the settled scene opens one on a leaf (one the player
   *  declined there stays declined). A record that did not commit (failed, skipped, stopped) opens no passage. In a
   *  turn, the automatic theaters run beside the record, and a card with nothing to ask closes the scene on what the
   *  turn did; run again on a node (`again`), the record alone runs, over the node as it stands, and replaces what any
   *  record before it left (nothing to ask: nothing recorded), the turns after it folded again before the commit. */
  const settle = (emit: Emit, signal: TurnSignal, nodeId: NodeId, again = false): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      if (yield* signal.isStopped) return
      const node = turnOf(nodeId)
      let work: ReturnType<typeof recordWork>
      try {
        work = recordWork(chain(node.parent), node)
      } catch (cause) {
        // the card's settlement context cannot be evaluated: the prose stands, the record failed
        const error = unreadable(nodeId, cause)
        if (again) return yield* error
        return void (yield* concluded(emit, nodeId, "record", { kind: "failed", error }, () => Effect.void))
      }
      const asks = work.picks.length > 0 || work.questions !== undefined
      const recording: Effect.Effect<string, TurnError> =
        asks || again
          ? guard(
              signal,
              nodeId,
              "record",
              asks
                ? record(emit, work.picks, work.context, work.view, work.pre, node, work.questions)
                : Effect.succeed(EMPTY_RECORD),
            ).pipe(
              Effect.flatMap((g) =>
                concluded(emit, nodeId, "record", g, (rec) =>
                  amended(emit, nodeId, (cur) => ({ node: closeScene(recordedTo(cur, rec, recorded)), fold: true })),
                ),
              ),
            )
          : Effect.suspend(() => {
              // nothing to ask: the scene closes on what the turn did
              const cur = turnOf(nodeId)
              const closed = closeScene(cur)
              return (closed === cur ? Effect.void : patch(emit, nodeId, () => closed)).pipe(Effect.as("done"))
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

  /** A greeting node: the card's opening as a root, with no player input; its `do` is the node's opening. Under an
   *  action (a passage's), `emit` files the action's calls under it. */
  const greet = (g: Greeting, parent: NodeId | null = null, transition?: Transition, emit?: Emit): Change => {
    const next = Log.add(held.log, {
      parent,
      input: { text: "" },
      read: [],
      deliveries: [],
      opportunities: [],
      ...(g.do ? { opening: g.do } : {}),
      beats: [],
      answers: {},
      end: "end",
      brief: { must: [], may: [] },
      reply: [{ type: "text", text: named(g.text ?? "") }], // the transcript holds the names as they stand now
      fired: [],
      violated: [],
      products: {},
      changes: [],
      ...transition,
      ...(transition && {
        passageSeed: { products: transition.products ?? {}, changes: transition.changes ?? [] },
        changes: [],
      }),
    })
    derived.at(chain(parent)).settle(next[1].node!)
    return change(emit ? commit(emit, next) : held.commit(next))
  }

  /** A passage on a settled leaf: the interval's digest (a record over the line, with any theater it names), then its
   *  node: narrated from the passage's note through the whole pipeline, or its text as written. The parent's passage
   *  is done the moment that node lands; a stop or a skip before it leaves no node. */
  const passage = (emit: Emit, signal: TurnSignal, nodeId: NodeId, p: Passage): Effect.Effect<void, TurnError> =>
    Effect.gen(function* () {
      // what the node's own stages left unfiled (a theater that failed after its last commit) is the node's, not the
      // passage's that lands next
      file(nodeId, emit.take())
      const path = chain(nodeId)
      const here = derived.at(path)
      const digesting = Effect.gen(function* () {
        const asked = products().filter((q) => p.digest?.includes(q.id))
        // An explicit interval digest can name a theater too. Keep its transcript view
        // and store its independent output alongside the digest on the passage node.
        const digestScene = { input: { text: "" }, reply: [], deliveries: [] }
        const digest = yield* record(
          emit,
          withCatalogs(
            asked.filter((q) => q.role !== "theater"),
            catalogs(),
            here.context(),
          ),
          here.context(),
          path,
          here.state,
          digestScene,
          undefined,
          true,
        )
        const extras = yield* Effect.forEach(
          asked.filter((q) => q.role === "theater"),
          (q) =>
            theater(emit, q, digestScene, { view: path, context: here.context() }, "interval").pipe(
              Effect.catchTag("tavern/ModelError", () => Effect.succeed({})),
            ),
          { concurrency: 4 },
        )
        return {
          passage: true as const,
          ...(p.digest !== undefined && { boundary: true as const }),
          ...(p.end && { end: "over" as const }),
          products: Object.assign({}, digest.products, ...extras),
          changes: digest.changes,
        } satisfies Transition
      })
      const d = yield* guard(signal, nodeId, "passage", digesting)
      if (d.kind !== "done") return void (yield* concluded(emit, nodeId, "passage", d, () => Effect.void))
      const transition = d.value
      if (!p.note?.trim()) {
        const closed = passageDone(nodeId)
        const child = greet(p, nodeId, transition, emit)
        yield* emit({ kind: "change", ...change(closed) })
        return yield* emit({ kind: "change", ...child })
      }
      // its narration is cut by a skip of the passage; a stop it handles itself (narrate lands what it wrote)
      const c = yield* skippable(
        signal,
        nodeId,
        "passage",
        compose(emit, signal, nodeId, { text: "", note: p.note }, "lookup", undefined, p.do, transition),
      )
      if (c.kind !== "done") return void (yield* concluded(emit, nodeId, "passage", c, () => Effect.void))
      if (c.value) yield* after(emit, signal, c.value)
    })

  /** A whole turn: its node, then everything after it. */
  const turn = (
    emit: Emit,
    signal: TurnSignal,
    parent: NodeId | null,
    submitted: Input,
    from: "lookup" | "narrate" | "check",
    base?: Turn,
    start?: readonly (typeof Effect_.Type)[],
  ): Effect.Effect<void, TurnError> =>
    compose(emit, signal, parent, submitted, from, base, start).pipe(
      Effect.flatMap((landed) => (landed ? after(emit, signal, landed) : Effect.void)),
    )
  const sibling = (nodeId: NodeId, from: "lookup" | "narrate" | "check", signal: TurnSignal, patch?: Partial<Turn>) => {
    const original = turnOf(nodeId)
    const base = { ...original, ...patch, input: original.input }
    return emitting((emit) => turn(emit, signal, base.parent, patch?.input ?? base.input, from, base), rest(), signal)
  }
  return {
    card: scene.card,
    rpg: scene.rpg,
    derived,
    layer: scene.layer,
    products,
    catalogs: scene.catalogs,
    named: scene.named,
    project: scene.project,
    recordTargets: (path: readonly Turn[], t: Turn) => {
      const { pre, context } = scene.sceneContext(path, t)
      return scene.recordTargets(pre, context)
    },
    change,
    amend: scene.amend,
    turn,
    sibling,
    greet,
    /** One stage of a node run now (`StageAction`), on any node, whatever that stage left there and whatever follows the
     *  node: check (a verdict alone, never a rewrite), polish (from the narrator's prose, against the lexicon now),
     *  record (in place of any record before it, the turns after it folded again before the commit; a leaf's end
     *  decided again and its passage opened), theater (one product asked for, or those that failed and the automatic
     *  ones the node lacks), passage (on a leaf only). A stage that fails on a node holding no result of it is an
     *  outcome on the node; on one that does, the node stays as it was and the failure is the stream's. A Stop writes
     *  nothing; either way the calls are filed under the node. */
    runStage: (a: Extract<StageAction, { kind: "runStage" }>, signal: TurnSignal): Events => {
      const t = turnOf(a.node)
      const refuse = (message: string) => Stream.fail(new Rejected({ message }))
      const run = (body: (emit: Emit) => Effect.Effect<unknown, TurnError>) => emitting(body, rest(a.node), signal)
      switch (a.stage) {
        case "check":
        case "polish": {
          return run((emit) =>
            Effect.gen(function* () {
              const reading = yield* readScene(a.node, () => scene.readingOf(t))
              if (a.stage === "check") yield* checkStage(emit, signal, a.node, reading, true)
              else yield* polishStage(emit, signal, a.node, reading, true)
            }),
          )
        }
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
        case "theater": {
          return run((emit) =>
            Effect.gen(function* () {
              const work = yield* readScene(a.node, () => scene.sceneContext(chain(t.parent), t))
              if (a.product === undefined) return yield* theatersAgain(emit, signal, a.node, work)
              const p = products().find((x) => x.id === a.product)
              if (!p) return yield* new Rejected({ message: `${a.product}: not a product of this card` })
              if (p.role !== "theater") return yield* new Rejected({ message: `${a.product}: not a theater product` })
              const g = yield* guard(signal, a.node, "theater", theater(emit, p, t, work, "demand"))
              if (g.kind === "failed") return yield* Effect.fail(g.error)
              if (g.kind === "skip") return yield* amended(emit, a.node, (cur) => scene.declined(cur, "theater"))
              if (g.kind !== "done") return
              yield* patch(emit, a.node, (cur) => {
                const next = { ...cur, products: { ...cur.products, ...g.value } }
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
      }
    },
    /** A stage declined on a node at rest (`skipStage`): a stage with no result is marked skipped; a committed polish
     *  gives the narrator's prose back; a committed record is taken back, the turns after it folded again before the
     *  commit; a passage only on a leaf that has one to decline. A running stage is skipped through the run's signal
     *  instead (server turn.ts), and the run writes the same. */
    skipStage: (nodeId: NodeId, stage: PostStageId): Change => {
      const t = turnOf(nodeId)
      if (stage === "passage") {
        if (Log.children(held.log, nodeId).length) throw new Rejected({ message: "passage requires a leaf node" })
        if (t.stages?.passage?.status !== "failed") {
          let p: Passage | undefined
          try {
            p = passageAt(nodeId)
          } catch (cause) {
            throw unreadable(nodeId, cause)
          }
          if (!p) throw new Rejected({ message: `node ${nodeId}: no passage to skip` })
        }
      }
      const c = scene.amend(nodeId, (cur) => scene.declined(cur, stage))
      if (!c) throw new Rejected({ message: `node ${nodeId}: no ${stage} to decline` })
      return c
    },
  }
}
