// A draft read before it is opened (#377): what stands in its way, what it comes to (draft-overview.ts), then every
// change of it, or the whole card when it is a new one. What an edit takes away is said again where it is opened.
import type { DraftView } from "@effect-tavern/runtime/src/catalog/drafts.ts"
import type { JSX } from "@solidjs/web"
import { createMemo, For, Show } from "solid-js"
import { Changes, changesOf } from "./chat-diff.tsx"
import { Findings } from "./chat-trace-body.tsx"
import { Code } from "./code.tsx"
import { modeLabel } from "./prompt-parts.tsx"
import {
  cardOutline,
  editOverview,
  lossOf,
  type CardOutline,
  type EditOverview,
  type EntryChanges,
  type FieldChange,
  type Piece,
  type PieceChanges,
  type Resized,
} from "./draft-overview.ts"
import { type Key, t } from "./i18n.ts"
import { outline } from "./outline.ts"

const PARTS: Readonly<Record<string, Key>> = {
  greetings: "draft.part.greetings",
  passages: "draft.part.passages",
  fiction: "draft.part.fiction",
  lore: "draft.part.lore",
  theaters: "draft.part.theaters",
  storybook: "draft.part.storybook",
  views: "draft.part.views",
  lexicon: "draft.part.lexicon",
  catalogs: "draft.part.catalogs",
  title: "draft.part.title",
  summary: "draft.part.summary",
  persona: "draft.part.persona",
  names: "draft.part.names",
  state: "draft.part.state",
  logic: "draft.part.logic",
  guard: "draft.part.guard",
  pipeline: "draft.part.pipeline",
  over: "draft.part.over",
  media: "draft.part.media",
  creator: "draft.part.creator",
  version: "draft.part.version",
  source: "draft.part.source",
  heading: "draft.part.heading",
}
/** A part of the card in the interface's words; a key the table has not got, as the card writes it. */
const partName = (part: string) => (Object.hasOwn(PARTS, part) ? t(PARTS[part]) : part)
const CONFLICTS: Readonly<Record<string, Key>> = {
  value: "draft.conflict.value",
  "delete-modify": "draft.conflict.deleted",
  "duplicate-add": "draft.conflict.added",
  order: "draft.conflict.order",
  "missing-base": "draft.conflict.missing",
}

const count = (n: number) => n.toLocaleString("en-US")
const long = (n: number) => t("draft.chars", { n: count(n) })
const nameOf = (p: Piece) => p.name ?? t("draft.nth", { n: p.nth })
const joined = (facts: readonly (string | false)[]) => facts.filter(Boolean).join(t("chat.sum.sep"))
const resized = ({ from, to }: { from: number; to: number }) => {
  if (from === to) return long(to)
  const percent = from ? Math.round(((to - from) / from) * 100) : 0
  const lengths = t("draft.resized", { from: count(from), to: count(to) })
  return percent ? `${lengths} (${percent > 0 ? "+" : "−"}${Math.abs(percent)}%)` : lengths
}

/** What an edit takes away, in one line for the question that opens it; none when it takes nothing. */
export const lossText = (view: Pick<DraftView, "changes" | "card">): string | undefined => {
  const loss = lossOf(editOverview(changesOf(view.changes), view.card))
  if (!loss) return undefined
  return [
    loss.greetings && t("draft.loss.greetings", { n: loss.greetings }),
    loss.passages && t("draft.loss.passages", { n: loss.passages }),
    loss.entries && t("draft.loss.entries", { n: loss.entries }),
    loss.fields.length && t("draft.loss.fields", { names: loss.fields.map(partName).join(t("trace.sep")) }),
    loss.shortened && t("draft.loss.shortened", { n: loss.shortened }),
    loss.chars && t("draft.loss.chars", { n: count(loss.chars) }),
  ]
    .filter(Boolean)
    .join(t("draft.loss.sep"))
}

const Head = (props: { part: string; facts: string }) => (
  <p class="part">
    <strong>{props.part}</strong>
    <span>{props.facts}</span>
  </p>
)
/** One thing by its name and its length. `gone`: the draft takes it out. */
const Line = (props: { name: string; size: string; gone?: boolean }) => (
  <li>
    <Show when={props.gone} fallback={<span class="name">{props.name}</span>}>
      <del class="name">{props.name}</del>
    </Show>
    <span class="size">{props.size}</span>
  </li>
)
/** A few things under one caption; nothing when there are none. */
const Lines = <T,>(props: { label?: string; of: readonly T[]; children: (item: T) => JSX.Element }) => (
  <Show when={props.of.length}>
    <Show when={props.label}>{(label) => <p class="caption">{label()}</p>}</Show>
    <ul>
      <For each={props.of}>{(item) => props.children(item)}</For>
    </ul>
  </Show>
)
const Sizes = (props: { of: readonly Resized[] }) => (
  <Lines of={props.of}>{(e) => <Line name={e.name} size={resized(e)} />}</Lines>
)

const Pieces = (props: { of: PieceChanges }) => (
  <section>
    <Head
      part={partName(props.of.part)}
      facts={joined([
        props.of.from === props.of.to
          ? t("draft.count", { n: props.of.to })
          : t("draft.counts", { from: props.of.from, to: props.of.to }),
        props.of.same > 0 && t("draft.same", { n: props.of.same }),
      ])}
    />
    <Sizes of={props.of.titled} />
    <Lines label={t("draft.before")} of={props.of.before}>
      {(p) => <Line name={nameOf(p)} size={long(p.chars)} />}
    </Lines>
    <Lines label={t("draft.after")} of={props.of.after}>
      {(p) => <Line name={nameOf(p)} size={long(p.chars)} />}
    </Lines>
  </section>
)
const Entries = (props: { of: EntryChanges }) => (
  <section>
    <Head
      part={partName(props.of.part)}
      facts={joined([
        props.of.added > 0 && t("draft.added", { what: props.of.added }),
        props.of.changed > 0 && t("draft.changed", { what: props.of.changed }),
        props.of.removed.length > 0 && t("draft.removed", { what: props.of.removed.length }),
        props.of.reordered && t("draft.reordered"),
      ])}
    />
    <Lines of={props.of.removed}>{(e) => <Line gone name={e.name} size={e.chars ? long(e.chars) : ""} />}</Lines>
    <Sizes of={props.of.shorter} />
  </section>
)
const Fields = (props: { of: readonly FieldChange[] }) => {
  const named = (did: FieldChange["did"]) =>
    props.of
      .filter((f) => f.did === did)
      .map((f) => partName(f.field))
      .join(t("trace.sep"))
  return (
    <section>
      <Head
        part={t("draft.part.others")}
        facts={joined([
          named("added") && t("draft.added", { what: named("added") }),
          named("changed") && t("draft.changed", { what: named("changed") }),
          named("removed") && t("draft.removed", { what: named("removed") }),
        ])}
      />
      <Sizes
        of={props.of.flatMap((f) =>
          f.size && f.size.to < f.size.from ? [{ name: partName(f.field), ...f.size }] : [],
        )}
      />
    </section>
  )
}
const Edited = (props: { of: EditOverview }) => (
  <div class="draft-overview" data-selectable>
    <For each={props.of.pieces}>{(p) => <Pieces of={p} />}</For>
    <For each={props.of.entries}>{(e) => <Entries of={e} />}</For>
    <Show when={props.of.fields.length}>
      <Fields of={props.of.fields} />
    </Show>
  </div>
)

const SHELVES = ["always", "auto", "manual", "conditional"] as const
const Whole = (props: { of: CardOutline }) => {
  const delivered = () =>
    SHELVES.map((shelf) => props.of.lore[shelf] > 0 && `${modeLabel(shelf)} ${props.of.lore[shelf]}`)
  return (
    <div class="draft-overview" data-selectable>
      <Show when={props.of.greetings.length}>
        <section>
          <Head part={partName("greetings")} facts={t("draft.count", { n: props.of.greetings.length })} />
          <Lines of={props.of.greetings}>{(p) => <Line name={nameOf(p)} size={long(p.chars)} />}</Lines>
        </section>
      </Show>
      <section>
        <For each={props.of.parts}>
          {(p) => (
            <Head
              part={partName(p.part)}
              facts={joined([
                t(p.part === "passages" ? "draft.count" : "draft.items", { n: p.count }),
                ...(p.part === "lore" ? delivered() : []),
                p.chars > 0 && long(p.chars),
              ])}
            />
          )}
        </For>
      </section>
    </div>
  )
}

/** Why the draft cannot be opened, or what opening it would leave amiss. */
const Standing = (props: { view: DraftView }) => {
  const refusal = (): string | undefined => {
    const { card, draft, stale, changes } = props.view
    if (card === null) return t("draft.contentGone")
    // an edit measured against nothing: the card it was written for is off the shelf
    if (draft.base && !changes) return t("draft.cardGone")
    return stale ? t("chat.conflictWrite") : undefined
  }
  const findings = () => [
    ...(props.view.conflicts ?? []).map(({ path, kind }) => ({
      level: "error",
      path,
      message: Object.hasOwn(CONFLICTS, kind) ? t(CONFLICTS[kind]) : kind,
    })),
    ...(props.view.diagnostics ?? []),
  ]
  return (
    <Show when={refusal() || findings().length}>
      <div class="draft-standing" role="status">
        <Show when={refusal()}>{(why) => <p class="warn">{why()}</p>}</Show>
        <Show when={findings().length}>
          <Findings items={findings()} />
        </Show>
      </div>
    </Show>
  )
}

const isWhole = ({ card, draft, changes }: DraftView) => card !== null && !(draft.base && changes)
export const DraftReview = (props: { view: DraftView }) => {
  const changes = createMemo(() => changesOf(props.view.changes))
  return (
    <>
      <Standing view={props.view} />
      <Show when={isWhole(props.view)}>
        <Whole of={cardOutline(props.view.card)} />
        <Code chrome={false} lang="yaml" text={outline(props.view.card)} />
      </Show>
      <Show when={props.view.draft.base && props.view.changes && props.view.card !== null}>
        <Show when={changes().length} fallback={<p class="draft-same">{t("draft.unchanged")}</p>}>
          <Edited of={editOverview(changes(), props.view.card)} />
          <Changes changes={changes()} />
        </Show>
      </Show>
    </>
  )
}
