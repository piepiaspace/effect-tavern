import { SchemaRepresentation } from "effect"
import type { Card } from "../card.ts"
import { compileState } from "../state.ts"
import { renderTsType } from "../state-schema.ts"
import { compileTheaterSchema } from "../theater.ts"

const quoteKey = (key: string): string => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key))

const renderTheatersType = (card: Card): string => {
  const theaters = card.theaters ?? []
  if (!theaters.length) return "type Theaters = Record<string, never>;"
  const lines = theaters.map((theater) => {
    try {
      const schema = compileTheaterSchema(theater, card.catalogs ?? [])
      if (schema) {
        const doc = SchemaRepresentation.toRepresentation(schema.ast)
        const ts = renderTsType(doc.representation, doc.references, 0, new Set(), {})
        return `  readonly ${quoteKey(theater.id)}?: ${ts};`
      }
    } catch {
      // Fall back to unknown for schemas that cannot be statically rendered.
    }
    return `  readonly ${quoteKey(theater.id)}?: unknown;`
  })
  return `interface Theaters {\n${lines.join("\n")}\n}`
}

const renderCatalogMapType = (card: Card): string => {
  const catalogs = card.catalogs ?? []
  if (!catalogs.length) return "type CatalogMap = Record<string, never>;"
  const lines = catalogs.map((cat) => {
    const union = cat.items.length ? cat.items.map((item) => JSON.stringify(item.id)).join(" | ") : "never"
    return `  readonly ${quoteKey(cat.id)}: ${union};`
  })
  return `interface CatalogMap {\n${lines.join("\n")}\n}`
}

const renderPortraitMapType = (card: Card): string => {
  const portraits = card.media?.portraits ?? []
  if (!portraits.length) return "type PortraitKey = never;\ntype PortraitMap = Record<never, never>;"
  const keys = portraits.map((p) => JSON.stringify(p.id ?? p.catalog))
  const lines = portraits.map((p) => {
    const key = quoteKey(p.id ?? p.catalog)
    const hasCat = (card.catalogs ?? []).some((c) => c.id === p.catalog)
    const idType = hasCat ? `CatalogMap[${JSON.stringify(p.catalog)}]` : "string"
    return `  readonly ${key}?: ResolvedMediaItem<${idType}>;`
  })
  return `type PortraitKey = ${keys.join(" | ")};\ninterface PortraitMap {\n${lines.join("\n")}\n}`
}

/** What `window.tavern` answers to and the events it fires: the same for every card. */
const CLIENT_DTS = `interface TavernEventMap {
  "snapshot": { readonly reason: "init" | "update" | "checkout" | "resync"; readonly snapshot: FrontendSnapshot };
  "draft": InFlightDraft | null;
  "draft:delta": { readonly runId: string; readonly delta: string; readonly text: string };
  "status:change": FrontendSnapshot["status"];
  "state:patch": {
    readonly patches: readonly PatchOp[];
    readonly before: State;
    readonly after: State;
    readonly derived: Readonly<Record<string, unknown>>;
    readonly meta: Readonly<Record<string, FieldMeta>>;
    readonly events: readonly string[];
  };
  "theater:update": { readonly theaterId: string; readonly value: unknown };
  "history:delta": HistoryDelta;
  "theme:change": { readonly scheme: "light" | "dark" };
  "composer:change": { readonly text: string; readonly note: string };
}

type Line = string | { readonly text: string; readonly note?: string; readonly invoke?: readonly string[] };
type Action = { readonly type: string; readonly payload?: unknown };
type JsonPatch = readonly { readonly op: string; readonly path: string; readonly value?: unknown; readonly from?: string }[];

/** One of the story's commands, the same algebra the HTTP API (\`POST /\`) and the CLI (\`tavern story do\`) take: a
 *  \`node\` left out is the head. */
type Command = { readonly kind: string; readonly node?: number | null; readonly expectedRevision?: string } & Readonly<
  Record<string, unknown>
>;

/** A write refused: \`code\` names why ("stale-revision", "busy", "rejected", …); stale, \`revision\` is where the story
 *  stands, and the latest snapshot has been pushed. */
interface TavernError extends Error {
  readonly code?: string;
  readonly revision?: string;
}

/** Every write resolves with the snapshot after it, rejects with a TavernError, and names the revision the view
 *  painted from (current.revision) by itself. */
interface TavernClient {
  readonly current: FrontendSnapshot;
  getSnapshot(): FrontendSnapshot;
  subscribe(listener: (snapshot: FrontendSnapshot) => void): () => void;
  on<K extends keyof TavernEventMap>(event: K, listener: (payload: TavernEventMap[K]) => void): () => void;
  media<K extends PortraitKey>(portrait: K): PortraitMap[K];
  media<C extends keyof CatalogMap, I extends CatalogMap[C]>(catalog: C, item: I): ResolvedMediaItem<I> | undefined;
  fill(input: string | { readonly text?: string; readonly note?: string }): void;
  lightbox<C extends keyof CatalogMap>(catalog: C, item: CatalogMap[C]): void;
  /** A new turn under \`parent\` (the head when unsaid, a root when null), on an empty story the first: the player's
   *  line, a move through the card's code, facts and prose set down as what happened, stages asked for. */
  advance(turn?: {
    readonly parent?: number | null;
    readonly input?: Line;
    readonly action?: Action;
    readonly facts?: string;
    readonly prose?: string;
    readonly stages?: { readonly [S in PlanStage]?: boolean };
  }): Promise<FrontendSnapshot>;
  /** A move through the card's code on the head, in place: a fact of that turn from now on. */
  act(type: string, payload?: unknown): Promise<FrontendSnapshot>;
  /** The player's own edit of state fields on a turn (the head when unsaid), in place. */
  setField(patches: JsonPatch, nodeId?: number): Promise<FrontendSnapshot>;
  /** The story's opening: one of the card's greetings, or a new one written over its note. */
  greet(opening?: { readonly greeting?: number; readonly patches?: JsonPatch; readonly note?: string }): Promise<FrontendSnapshot>;
  /** The whole turn again under the same parent, its action rolled again. */
  swipe(nodeId?: number): Promise<FrontendSnapshot>;
  /** The prose again over what the turn established, with a word to the narrator. */
  reword(options?: { readonly nodeId?: number; readonly note?: string }): Promise<FrontendSnapshot>;
  /** The player's own prose, or their line revised with the prose kept: a sibling settled over it. */
  edit(options: { readonly nodeId?: number; readonly text?: string; readonly input?: Line }): Promise<FrontendSnapshot>;
  /** The head to a version's newest leaf, or to an empty line (null). */
  checkout(nodeId: number | null): Promise<FrontendSnapshot>;
  /** Narrates again in place a turn whose prose failed or was stopped before any came, on the action and plan it
   *  keeps: nothing is rolled again. Refused once a turn follows it. */
  retry(nodeId?: number): Promise<FrontendSnapshot>;
  /** Runs a theater on a turn (the head when unsaid). */
  demand(theaterId: keyof Theaters & string, nodeId?: number): Promise<FrontendSnapshot>;
  setNote(note: { readonly key: string; readonly summary: string; readonly body: string }, nodeId?: number): Promise<FrontendSnapshot>;
  forgetNote(key: string, nodeId?: number): Promise<FrontendSnapshot>;
  /** Any command of the algebra as it is. */
  perform(command: Command): Promise<FrontendSnapshot>;
  /** The card's act run on \`state\` (current.state when unsaid): nothing written, no seed drawn from any turn. \`seed\`
   *  unsaid is the one the act would draw if done now: the head's next act, or the first turn's on an empty story. */
  previewAct(
    type: string,
    payload?: unknown,
    options?: { readonly state?: State; readonly seed?: number },
  ): Promise<{
    readonly state: State;
    readonly derived: Readonly<Record<string, unknown>>;
    readonly patches: readonly PatchOp[];
    readonly events: readonly string[];
    readonly narrative?: readonly string[];
    readonly seed: number;
  }>;
  /** The \`count\` turns before the oldest one held, put at the front of current.history and answered. */
  earlier(count: number): Promise<readonly CommittedTurn[]>;
  /** A delta folded into a list of turns: dropped ones removed, amended ones replaced, added ones appended. */
  foldHistory<T extends { readonly id: number }>(
    list: readonly T[],
    delta: { readonly dropped: readonly number[]; readonly amended: readonly T[]; readonly added: readonly T[] },
  ): readonly T[];
  /** Stops the run named by current.status.runId, at once, beside any call still waiting; nothing when idle, and
   *  nothing to a run that has ended since. */
  stop(): void;
  /** Declines one post stage of the run named by current.status.runId (on nodeId, or the node the run is on): that
   *  stage alone is cut and written skipped, the run goes on. Nothing when idle, or for a run that has ended since. */
  skipStage(stage: "polish" | "record" | "theater" | "passage", nodeId?: number): void;
}
`

/** The names an interface of `CLIENT_DTS` declares, as a view's script writes them. */
const declared = (name: string): ReadonlySet<string> => {
  const from = CLIENT_DTS.indexOf(`interface ${name} {`)
  const body = CLIENT_DTS.slice(from, CLIENT_DTS.indexOf("\n}", from))
  return new Set([...body.matchAll(/^ {2}(?:readonly )?"?([\w:]+)"?[(<:]/gm)].map((m) => m[1]))
}
export const CLIENT_MEMBERS = declared("TavernClient")
export const CLIENT_EVENTS = declared("TavernEventMap")

/**
 * Generates card-specific `tavern.d.ts` ambient declarations from the card's single-source
 * `state`, `theaters`, `catalogs`, and `media` schemas.
 */
export const renderFrontendDts = (card: Card): string => {
  const compiled = compileState(card.state)
  const stateBlock = card.state ? compiled.tsSignature : "type State = Record<string, never>;"
  const theatersBlock = renderTheatersType(card)
  const catalogBlock = renderCatalogMapType(card)
  const portraitBlock = renderPortraitMapType(card)

  return `// Generated by Effect Tavern for card "${card.id}". Do not edit by hand.
export {};

${stateBlock}

${theatersBlock}

${catalogBlock}

${portraitBlock}

interface ResolvedMediaItem<Id extends string = string> {
  readonly id: Id;
  readonly src?: string;
  readonly label: string;
  readonly aspect?: string;
  readonly focus?: readonly [number, number];
}

/** One change to the state, as RFC 6902 writes it. */
interface PatchOp {
  readonly op: "add" | "remove" | "replace";
  readonly path: string;
  readonly value?: unknown;
  readonly description?: string;
}

interface FieldMeta {
  readonly label: string;
  readonly min?: number;
  readonly max?: number;
  readonly ratio?: number;
  readonly band?: string;
  readonly bandLabel?: string;
}

type PlanStage = "lookup" | "narrate" | "polish" | "record" | "theater" | "offstage" | "dream";

/** Each stage mode, and the layer that decided it; or the two active storybook knots whose disagreement refuses
 *  the turn. */
type StandingPlan =
  | {
      readonly stages: { readonly [S in PlanStage]: S extends "offstage" ? boolean : "off" | "direct" | "agent" } & {
        readonly products?: Readonly<Record<string, "direct" | "agent">>;
        readonly externalMcp?: readonly { readonly serverId: string; readonly configRevision: string;
          readonly stages: readonly Exclude<PlanStage,"offstage">[]; readonly tools: readonly string[] }[];
      };
      readonly from: {
        readonly [S in PlanStage]: "default" | "card" | "knot" | "command" | "story" | "unmet" | "unasked";
      };
    }
  | { readonly conflict: { readonly stage: PlanStage; readonly left: string; readonly right: string } };

interface SourceView {
  /** pre: the turn's own command (its action, or its opening); record: the facts read from its prose; act and setField:
   *  amendments made on it later, in order; migrated: a change carried over from an older store. */
  readonly kind: "pre" | "record" | "act" | "setField" | "migrated";
  /** The action it rolled (its \`type\`): a pre's command, or an act amendment's. */
  readonly act?: string;
  readonly patches: readonly PatchOp[];
  readonly events: readonly string[];
  /** Why its patches did not land: the state they would leave is one the shape no longer admits, a fact before them
   *  having changed. It stays stored, and lands again once it fits. */
  readonly dropped?: string;
}

/** A turn as it stands committed on the line. A node a run wrote before its prose (pending) is never one: it is the
 *  draft's (\`InFlightDraft.nodeId\`) until its prose settles, and the line ends at its parent meanwhile, so a view never
 *  paints a half-turn as committed. */
interface CommittedTurn {
  readonly id: number;
  readonly parentId: number | null;
  /** Its floor: its place on the line from the root, the first turn 1. */
  readonly number: number;
  /** Its versions: the committed turns under its parent, oldest first, itself among them (a swipe, a reword or an edit
   *  adds one). \`tavern.checkout(id)\` of one moves the line to that version's newest leaf. */
  readonly siblings: readonly number[];
  readonly heading?: string;
  readonly input: { readonly text: string; readonly note?: string };
  readonly prose: string;
  /** How its prose stands; over: the story ends here, by its passage's end or by the card's over rule. */
  readonly proseStatus: "generated" | "supplied" | "omitted" | "failed" | "stopped" | "truncated";
  readonly theaters: Theaters;
  /** What it told of the world in its creator's words, in order. */
  readonly told: readonly string[];
  readonly events: readonly string[];
  /** Its facts by source, in the order its state folds them; writes to hidden fields left out. */
  readonly sources: readonly SourceView[];
  /** The pictures its theaters and media companions placed in its prose, in order: each after paragraph
   *  \`afterParagraph\`, drawn where the reader draws them. Paragraph 1 is the first. Blank lines part paragraphs, and
   *  within plain prose so does each line break; a fenced block, a list, a quote or a table is one, its lines together. */
  readonly illustrations: readonly TurnIllustration[];
  /** The sounds its media companions made for it, in order. */
  readonly audio: readonly TurnAudio[];
  readonly over?: "passage" | "rule";
}

/** Something a media companion made for a turn. */
interface TurnAudio {
  /** Its place on the turn: the same when it is made again. */
  readonly itemId: string;
  /** The role that made it. */
  readonly agent: string;
  /** Its bytes: two items may hold the same. */
  readonly hash: string;
  readonly label: string;
  /** Its address for this page. */
  readonly src?: string;
}

/** A picture in a turn's prose: an item a theater picked from one of the card's catalogs, or one a media companion made. */
type TurnIllustration =
  | (ResolvedMediaItem & { readonly kind: "catalog"; readonly catalog: string; readonly afterParagraph: number })
  | (TurnAudio & { readonly kind: "generated"; readonly afterParagraph: number; readonly aspect?: string });

/** The run in flight that writes a turn, apart from the line: where its turn will stand and what it has so far. A turn
 *  written again under an old parent (a swipe, a reword, an edit of an earlier turn) has that parent and that floor. */
interface InFlightDraft {
  readonly runId: string;
  readonly parentId: number | null;
  readonly targetNumber: number;
  readonly phase: string;
  readonly input: { readonly text: string; readonly note?: string };
  /** The prose so far. */
  readonly text: string;
  /** Its node once written (its action's verdict in it, before any model is asked); null until then. */
  readonly nodeId: number | null;
  /** That node's state, its action's verdict in it, and what the card's code derives from it: where the story will
   *  stand once the prose settles. Null until its node is written; \`current.state\` stays the settled turn's. */
  readonly state: State | null;
  readonly derived: Readonly<Record<string, unknown>> | null;
  readonly events: readonly string[];
  readonly told: readonly string[];
}

/** What changed on the view's history since the revision it held: \`tavern.foldHistory\` folds it in (the bridge does,
 *  before \`subscribe\` is told); a stream keeping its own DOM per turn reads it to touch only what moved. */
interface HistoryDelta {
  readonly from: string;
  readonly to: string;
  readonly dropped: readonly number[];
  readonly amended: readonly CommittedTurn[];
  readonly added: readonly CommittedTurn[];
}

interface FrontendSnapshot {
  readonly view: {
    readonly id: string;
    readonly surface: "inline" | "dock" | "stream" | "stage";
    readonly latest: boolean;
    readonly interactive: boolean;
  };
  /** The story's revision this was painted from: every write names it by itself, and one the story has moved past is
   *  refused (code "stale-revision") with the latest snapshot pushed. */
  readonly revision: string;
  readonly status: {
    readonly phase: string;
    readonly busy: boolean;
    readonly streaming: boolean;
    /** The run in flight, null when idle. */
    readonly runId: string | null;
    /** The plan the story runs: the run's once a turn in flight has frozen one, else the plan a line sent at the
     *  head would run now. Absent where no story stands behind the view. */
    readonly plan?: StandingPlan;
  };
  /** \`turn\`'s state (the card's starting state on an empty story), what the card's code derives, field metadata. */
  readonly state: State;
  readonly derived: Readonly<Record<string, unknown>>;
  readonly meta: Readonly<Record<string, FieldMeta>>;
  /** The one theater the view consumes, on \`turn\`. */
  readonly value?: unknown;
  /** The committed turn the view stands on: the line's head (null on an empty story), or an inline view's own turn. */
  readonly turn: CommittedTurn | null;
  /** The run in flight writing the next turn; null when none, and always for a view of an earlier turn. */
  readonly draft: InFlightDraft | null;
  /** The line up to \`turn\`, oldest first, when the view declares \`history\`: the window it declared, kept by deltas. */
  readonly history?: readonly CommittedTurn[];
  readonly names: Readonly<Record<string, string>>;
  readonly media: {
    readonly portraits: PortraitMap;
    readonly bgm?: ResolvedMediaItem;
    readonly catalogs: { readonly [C in keyof CatalogMap]?: { readonly [I in CatalogMap[C]]?: ResolvedMediaItem<I> } };
  };
  readonly composer: { readonly text: string; readonly note: string };
  readonly theme: { readonly scheme: "light" | "dark" };
}

${CLIENT_DTS}
declare global {
  interface Window {
    readonly tavern: TavernClient;
  }
  const tavern: TavernClient;
}
`
}
