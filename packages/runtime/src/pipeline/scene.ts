import { NodeId } from "../ids.ts"
import { Rejected } from "../rejected.ts"
import { ModelError, modelError } from "@effect-tavern/provider"
import { mask, readFault } from "@effect-tavern/provider/src/fault.ts"
import { NoModel } from "@effect-tavern/provider/src/providers.ts"
import { Effect, Schema } from "effect"
import type { Card, State } from "../card.ts"
import { holds, expandState, type State as Paths } from "../cond.ts"
import type { Node } from "../derived.ts"
import { textOf as proseOf, type Brief, type Input } from "../journal.ts"
import { PostStageId, setStage, type StageKey, type StageRecord } from "../stage-state.ts"
import type { Guarded } from "./signal.ts"
import { unpolished, unrecordedTo } from "./outcome.ts"
import * as Log from "../log.ts"
import type { Disclosure } from "../lore.ts"
import type { Assembly } from "../assembly.ts"
import { lines, expand } from "../names.ts"
import { cap, shapeSchema, withCatalogs, askedAt, productAsks, type Product } from "../product.ts"
import { recordTransaction, worldEffects, type RecordResult, type WorldState } from "../world.ts"
import type { Derived } from "../derived.ts"
import type { StoryLog } from "./story.ts"
import type { Emit } from "./events.ts"
import { failedCall, type callsFor } from "./calls.ts"
import { readoutQuestions, readoutSelect, type ShownReadout } from "../decision.ts"
import type { Turn, Change, Asked, TurnError, TheaterMode } from "../session.ts"

/** What a passage turn carries from its digest into the node it lands. */
export type Transition = Partial<Pick<Turn, "boundary" | "passage" | "end" | "products" | "changes">>
export type Passage = NonNullable<Card["passages"]>[number]
/** A failed stage, as its node keeps it: the reason in a line (the call, in the node's trace, has the rest). */
export const failed = (e: TurnError): StageRecord => {
  const fault = readFault(e)
  return { status: "failed", code: e instanceof NoModel ? e.code : fault.code, error: mask(fault.message) }
}

/** Action boundaries report an unreadable journal as a domain failure, before writing to it. */
export const unreadable = (node: NodeId, cause: unknown) =>
  new Rejected({
    message: `node ${node}: its scene cannot be read (${cause instanceof Error ? cause.message : String(cause)})`,
  })
export const readScene = <T>(node: NodeId, read: () => T) =>
  Effect.try({ try: read, catch: (cause) => unreadable(node, cause) })
type Context = ReturnType<ReturnType<Derived["at"]>["context"]>
/** What check and polish read a node's prose against: its line, the state the narrator was given, the guard lines,
 *  the reveals open to it and its brief. A turn decides them before its prose (`Frame`); a stage run again on a
 *  node reads them back from what the node froze (`readingOf`). */
export interface Reading {
  readonly input: Input
  readonly pre: Context
  readonly guard: readonly string[]
  readonly open: readonly (Disclosure & { text: string })[]
  readonly openIds: readonly string[]
  readonly brief: Brief
}

export const sceneFor = (A: Assembly, story: StoryLog, derived: Derived, calls: ReturnType<typeof callsFor>) => {
  const { held, chain, turnOf, commit } = story
  const { ask, obj, native } = calls
  const { prepared } = A
  const card = prepared.card
  const rpg = prepared.rpg
  const layer = () => A.resolved
  const layerTrace = () => A.trace
  const packNames = () => A.packNames
  const catalogs = () => A.catalogs
  const L = () => A.lore
  /** The card's own text with the names in force: a hole nothing fills stays as written (names.ts). */
  const named = (text: string) => expand(text, layer().names)
  const products = () => layer().products
  /** The products of a record call as they are declared now, for its report. */
  const askedOf = (picks: readonly Pick<Product, "id">[]): Asked[] =>
    products()
      .filter((p) => picks.some((x) => x.id === p.id))
      .map(({ id, label, shape, role, surface, from }) => ({
        id,
        ...(label !== undefined && { label }),
        shape,
        role,
        ...(surface !== undefined && { surface }),
        from,
      }))
  const project = (t: Turn): Node => derived.at(chain(t.id)).node()
  /** A committed change, projected for the wire: the node as the client sees it, the dropped ids, head. */
  const change = (c: Log.Change<Turn>): Change => ({
    head: c.head,
    ...(c.dropped && { dropped: c.dropped }),
    ...(c.node && { node: project(c.node) }),
  })
  const sceneRequest = (
    picks: readonly Product[],
    context: WorldState & Paths,
    path: readonly Turn[],
    scene: Pick<Turn, "input" | "reply" | "deliveries">,
    settlement: boolean,
    qs?: { lines: string[] },
    interval = false,
  ) => {
    const fed = derived.at(path).known(true, context.world)
    return ask(context, scene.input, {
      stage: "record",
      known: fed.known,
      current: fed.current,
      asks: productAsks(picks, context, catalogs()),
      ...(settlement && { tools: true }),
      questions: qs?.lines,
      prose: interval ? "" : proseOf(scene.reply),
      ...(interval && { history: derived.at(path).history() }),
    })
  }

  const record = (
    emit: Emit,
    picks: readonly Product[],
    context: WorldState & Paths,
    path: readonly Turn[],
    state: State,
    scene: Pick<Turn, "input" | "reply" | "deliveries">,
    qs?: { schema: Schema.Top; lines: string[]; asked: ShownReadout[] }, // readouts on the post-settlement state, when the card declares any
    interval = false,
  ) =>
    Effect.gen(function* () {
      if (!picks.length && !qs) return { changes: [], products: {}, answers: {} } satisfies RecordResult
      // readouts alone: one decision call may settle them (`readoutPass`); products to write keep the tool loop
      if (!picks.length && qs) {
        const fast = yield* readoutPass(emit, qs.asked, state, context.world, scene)
        if (fast) return fast
      }
      const tx = recordTransaction(
        picks.map((p) => ({ ...p, text: expandState(p.text, context) })),
        context.world,
        qs?.schema,
        (answers, world) => {
          rpg.settleReadouts(state, answers, worldEffects(products(), catalogs(), world).write)
        },
        undefined,
        { catalogs: catalogs(), state: context },
      )
      const msgs = sceneRequest(picks, context, path, scene, true, qs, interval)
      const result = yield* native(
        emit,
        "record",
        msgs,
        {
          tools: tx.tools,
          completion: { tool: "finish_record" },
          // no per-step cap: reasoning counts as output, and the total already bounds a runaway
          budget: { maxSteps: 8, maxTotalOutputTokens: 16384, timeoutMs: 120000 },
          call: { name: "record" },
        },
        { asks: askedOf(picks) },
      )
      if (result.status !== "completed")
        return yield* Effect.fail(
          new ModelError({ message: `record budget exhausted: ${result.reason}`, cause: result }),
        )
      return result.value as RecordResult
    })

  /** The readouts answered by the decision model, when every answer is clear and settles on `state`: answers only,
   *  no changes (derived.ts settles the answers on every fold, so writing their effects here would write them twice). */
  const readoutPass = (
    emit: Emit,
    asked: readonly ShownReadout[],
    state: State,
    world: WorldState["world"],
    scene: Pick<Turn, "input" | "reply">,
  ) => {
    const q = readoutQuestions({ scene: proseOf(scene.reply), input: scene.input, asked })
    return calls.decisionPass(
      emit,
      "record",
      q.state,
      q.questions,
      (answers, mode) => {
        const s = readoutSelect(answers, asked, mode)
        if (!s.answers) return { lines: s.lines }
        try {
          rpg.settleReadouts(state, s.answers, worldEffects(products(), catalogs(), structuredClone(world)).write)
        } catch {
          return { lines: s.lines } // out of a field's bounds: the tool loop answers again
        }
        return { lines: s.lines, value: { changes: [], products: {}, answers: s.answers } satisfies RecordResult }
      },
      { semantic: true },
    )
  }

  // An ungenerated passage contributes its digest and boundary to derived context, never to the transcript or log.
  const passageView = (path: readonly Turn[], seed: Partial<Turn>): readonly Turn[] => [
    ...path,
    {
      id: held.log.next,
      parent: path.at(-1)?.id ?? null,
      input: { text: "" },
      read: [],
      deliveries: [],
      opportunities: [],
      beats: [],
      answers: {},
      end: "end",
      brief: { must: [], may: [] },
      reply: [],
      fired: [],
      violated: [],
      boundary: seed.boundary,
      products: seed.products ?? {},
      changes: seed.changes ?? [],
    },
  ]

  // ───────── The turn ─────────
  const sceneContext = (path: readonly Turn[], node: Turn) => {
    const view = node.passageSeed ? passageView(path, { ...node.passageSeed, boundary: node.boundary }) : path
    const pre = derived.at(path).settle(node).pre
    const context = derived.at(view).context(pre.fields, pre.world)
    return { view, pre: pre.fields, context }
  }
  const recordPicks = (context: Context) =>
    withCatalogs(
      askedAt(
        products().filter((p) => p.role !== "theater"),
        context,
      ),
      catalogs(),
      context,
    )
  const recordTargets = (pre: State, context: Context) => ({
    products: recordPicks(context).map((p) => p.id),
    readouts: rpg.asked(pre, undefined, context).map((q) => q.id),
  })
  const recordWork = (path: readonly Turn[], node: Turn) => {
    const { view, pre, context } = sceneContext(path, node)
    const names = layer().names
    const schema = rpg.readoutSchema(pre, names, context)
    return {
      view,
      pre,
      context,
      picks: recordPicks(context),
      theaters: products().filter((p) => p.role === "theater" && p.on && p.trigger !== "demand"),
      questions: schema
        ? { schema, lines: rpg.questions(pre, names, context), asked: rpg.shown(pre, names, context) }
        : undefined,
    }
  }
  const theater = (
    emit: Emit,
    product: Product,
    scene: Pick<Turn, "input" | "reply" | "deliveries">,
    { view, context }: Pick<ReturnType<typeof sceneContext>, "view" | "context">,
    mode: TheaterMode,
  ) =>
    Effect.gen(function* () {
      if (mode === "auto" && product.when && !holds(product.when, context)) return {}
      const [p] = withCatalogs([product], catalogs(), context)
      if (!p) return {}
      const msgs = sceneRequest([p], context, view, scene, false, undefined, mode === "interval")
      const schema = Schema.Struct({ [p.id]: shapeSchema(p.shape) as Schema.Codec<unknown> })
      const out = yield* obj(emit, "record", schema, msgs, { product: p.id, asks: askedOf([p]), mode })
      return { [p.id]: cap(p.shape, out[p.id]) }
    }).pipe(
      Effect.catchDefect((cause) => {
        const error = modelError(cause)
        return emit({
          ...failedCall("record", [], undefined, Date.now(), error),
          product: product.id,
          asks: askedOf([product]),
          mode,
        }).pipe(Effect.andThen(Effect.fail(error)))
      }),
    )
  /** The node's own fold and its descendants', in id order (a child after its parent), on `log`: what a commit that
   *  changes what they fold from (a record again, a verdict that fired other reveals, a field set) checks on the
   *  candidate log before it is written. A fold that throws throws here, and the caller commits nothing. The
   *  descendants come back: the nodes the commit invalidates. Their stored beats may now resolve otherwise; that is
   *  what changing a node under them means. */
  const refold = (log: Log.Log<Turn>, nodeId: NodeId): NodeId[] => {
    type Settled = ReturnType<Derived["settleTurn"]>
    const settledById = new Map<NodeId, Settled>()
    const after: NodeId[] = []
    for (const t of [...log.nodes.values()].sort((a, b) => a.id - b.id)) {
      if (t.id === nodeId) {
        settledById.set(t.id, derived.at(Log.chain(log, t.parent)).settle(t))
        continue
      }
      if (t.parent === null) continue
      const parentSettled = settledById.get(t.parent)
      if (!parentSettled) continue
      settledById.set(t.id, derived.settleTurn(parentSettled.s, t, parentSettled.world))
      after.push(t.id)
    }
    return after
  }
  const stageWrite = (node: Turn) =>
    Log.replace(held.log, { ...node, stageRevision: (turnOf(node.id).stageRevision ?? 0) + 1 })
  /** A node amended to what `reduce` makes of it as it stands now (undefined: nothing to write), committed in one
   *  synchronous step; with `fold`, only once the node and every descendant fold on the candidate log (`refold`), the
   *  descendants then said invalidated. A fold that throws is a `Rejected` and leaves the log and the store as they
   *  were. Under an action (`emit`), the commit files the calls it reported since its last filing. */
  const amend = (
    nodeId: NodeId,
    reduce: (t: Turn) => { readonly node: Turn; readonly fold: boolean } | undefined,
    emit?: Emit,
  ): Change | undefined => {
    const r = reduce(turnOf(nodeId))
    if (!r) return undefined
    const next = emit ? stageWrite(r.node) : Log.replace(held.log, r.node)
    let invalidated: NodeId[] = []
    if (r.fold)
      try {
        invalidated = refold(next[0], nodeId)
      } catch (cause) {
        const why = cause instanceof Error ? cause.message : String(cause)
        throw new Rejected({ message: `node ${nodeId}: the turns after it do not fold over this change (${why})` })
      }
    const c = change(emit ? commit(emit, next) : held.commit(next))
    return invalidated.length ? { ...c, invalidated } : c
  }
  /** `amend` under an action: the change on its stream, a fold that throws the stream's failure. */
  const amended = (
    emit: Emit,
    nodeId: NodeId,
    reduce: (t: Turn) => { readonly node: Turn; readonly fold: boolean } | undefined,
  ): Effect.Effect<void, Rejected> =>
    Effect.suspend(() => {
      try {
        const c = amend(nodeId, reduce, emit)
        return c ? emit({ kind: "change", ...c }) : Effect.void
      } catch (cause) {
        if (cause instanceof Rejected) return Effect.fail(cause)
        throw cause
      }
    })
  /** A stage's outcome on its node, decided on the node as it stands at the commit (pipeline/outcome.ts): record and
   *  theater run at once and both write `products`, so each reduces the current node, never a copy read before the
   *  other committed. The calls the action reported since its last commit are filed with it. */
  const patch = (emit: Emit, nodeId: NodeId, reduce: (t: Turn) => Turn) =>
    Effect.suspend(() => emit({ kind: "change", ...change(commit(emit, stageWrite(reduce(turnOf(nodeId))))) }))
  const mark = (emit: Emit, nodeId: NodeId, key: StageKey, record: StageRecord) =>
    patch(emit, nodeId, (t) => setStage(t, key, record))
  /** A passage's parent closed, in the synchronous step that lands the passage's node right after it (that commit
   *  files the calls: they are the passage's). */
  const passageDone = (nodeId: NodeId) =>
    held.commit(Log.replace(held.log, setStage(turnOf(nodeId), "passage", { status: "committed" })))
  const saveProducts = (emit: Emit, nodeId: NodeId, got: Turn["products"]) =>
    patch(emit, nodeId, (t) => ({ ...t, products: { ...t.products, ...got } }))
  /** Whether a product id is what a record writes: a product of the card now that is not a theater. */
  const recorded = (id: string) => products().some((p) => p.id === id && p.role !== "theater")
  /** The story's end, decided again on the node with its record as it is now, on a leaf only (a node with turns
   *  after it keeps the end they were played under): `over` when the card's `over` holds there, back to `end` when
   *  it no longer does. A passage that ended the story stays ended (the card's passage said so, not the record);
   *  a stopped or truncated node becomes `over` when the story ended there, as it always did. */
  const closeScene = (node: Turn): Turn => {
    if ((!card.rules.over && !node.beforeOver) || Log.children(held.log, node.id).length) return node
    const settled = derived.at([...chain(node.parent), node])
    if (rpg.over(settled.state, settled.context()))
      return node.end === "over" ? node : { ...node, end: "over", beforeOver: node.end }
    if (node.end !== "over") return node
    const { beforeOver, ...rest } = node
    if (beforeOver) return { ...rest, end: beforeOver }
    return node.passage ? node : { ...rest, end: node.stages?.narrate?.status === "failed" ? "truncated" : "end" }
  }
  /** A stage declined on the node as it stands (`skipStage`, at rest or aimed at the stage running): a stage with no
   *  result is marked skipped; a committed polish gives the narrator's prose back; a committed record takes back its
   *  changes, answers and products, the turns after it folded again. A committed check, theater or passage, and a
   *  stage already skipped, have nothing to decline (undefined). */
  const declined = (t: Turn, stage: PostStageId): { node: Turn; fold: boolean } | undefined => {
    const was = t.stages?.[stage]?.status
    if (was === "skipped") return undefined
    if (was !== "committed") return { node: setStage(t, stage, { status: "skipped" }), fold: false }
    if (stage === "polish") return { node: unpolished(t), fold: false }
    if (stage === "record") return { node: closeScene(unrecordedTo(t, recorded)), fold: true }
    return undefined
  }
  /** How a stage on a node ends there, by `guard`'s verdict: a Stop writes nothing; a skip is the stage declined
   *  (`declined`); a failure is the stage's outcome on a node that holds no result of it, while a node that does (the
   *  stage run again) stays byte for byte as it was and the failure is the stream's (the call is filed under the
   *  node as the action exits); a value is `done`'s to commit. */
  const concluded = <A, E extends TurnError>(
    emit: Emit,
    nodeId: NodeId,
    stage: PostStageId,
    g: Guarded<A, E>,
    done: (a: A) => Effect.Effect<void, TurnError>,
  ): Effect.Effect<Guarded<A, E>["kind"], TurnError> =>
    Effect.gen(function* () {
      if (g.kind === "skip") yield* amended(emit, nodeId, (t) => declined(t, stage))
      else if (g.kind === "failed") {
        if (turnOf(nodeId).stages?.[stage]?.status === "committed") return yield* Effect.fail(g.error)
        yield* mark(emit, nodeId, stage, failed(g.error))
      } else if (g.kind === "done") yield* done(g.value)
      return g.kind
    })
  /** The passage a settled node opens (the card's first whose `when` holds there): only on a leaf that is not the
   *  story's end, not a passage itself, and not an opening with no line. */
  const passageAt = (nodeId: NodeId): Passage | undefined => {
    const node = turnOf(nodeId)
    if (!card.passages?.length || node.end === "over" || node.passage) return undefined
    if ((node.parent === null && !node.input.text) || Log.children(held.log, nodeId).length) return undefined
    const context = derived.at(chain(nodeId)).context()
    return card.passages.find((p) => holds(p.when, context))
  }

  /** The guard lines expanded as the names stand now (an unnamed hole as written: what the director and check read,
   *  and check's enum) and the reveals open, with their ids once each (`Literals(openIds)`: a duplicate must never
   *  reach it). The one construction a turn and a stage run again share. */
  const sight = (open: Reading["open"]): Pick<Reading, "guard" | "open" | "openIds"> => ({
    guard: lines(card.guard, layer().names),
    open,
    openIds: [...new Set(open.map((d) => d.id))],
  })
  /** A landed node's reading: its line, brief and open reveals as it froze them, the state its fold gives before
   *  its prose (`sceneContext`, the same the narrator was given). */
  const readingOf = (t: Turn): Reading => ({
    input: t.input,
    pre: sceneContext(chain(t.parent), t).context,
    ...sight(t.opportunities),
    brief: t.brief,
  })
  return {
    card,
    rpg,
    derived,
    layer,
    layerTrace,
    packNames,
    catalogs,
    L,
    named,
    products,
    project,
    change,
    sceneContext,
    theater,
    patch,
    amended,
    recordWork,
    recordTargets,
    record,
    concluded,
    declined,
    amend,
    passageAt,
    passageDone,
    saveProducts,
    recorded,
    closeScene,
    mark,
    passageView,
    sight,
    readingOf,
  }
}
export type Scene = ReturnType<typeof sceneFor>
