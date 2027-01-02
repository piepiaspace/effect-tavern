// The catalog's unit: one operation of the tavern, protocol-neutral. Its name, what it says of itself, its input and
// output as executable schemas (what a caller sends is decoded, what it gets back is encoded), what it does to the world
// beyond its answer (its side effects, declared once and read by the guard), where it is offered, and the operation
// itself. Every surface is drawn from the one list of these (registry.ts): the host's own HTTP and command line, the
// conversation's tool loop, MCP, Code Mode's `host` namespace, WebMCP. None of them adds meaning of its own.
//
// What an operation runs against is its context, lent per call by the host: the surface it came through, the incident a
// conversation is bound to, and narrow ports onto the host's stores. Secrets are not in it at all: no port reads one.
// Browser-safe: no value import from @effect-tavern/provider.
import type { Names } from "@effect-tavern/provider/src/names.ts"
import { Cause, Effect, Schema } from "effect"
import type { ChatIncidentGrant } from "../chat.ts"
import type { Card } from "../card.ts"
import type { CardId, NodeId, ObjectId, StoryId } from "../ids.ts"
import type { Rows } from "../layer.ts"
import type { LibraryChange } from "../outside.ts"
import type { PreviewScene } from "../preview-request.ts"
import type { PreviewNarrateResult } from "../preview.ts"
import {
  asCapabilityError,
  CapabilityError,
  capabilityOf,
  type ModelFailure,
  type OpPath,
} from "../capabilities/env.ts"
import { Rejected } from "../rejected.ts"
import type { DocPage } from "./docs.ts"
import type { WritePorts } from "./writes.ts"

/** What an operation does beyond answering, declared statically: the guard maps it, under the caller's scope, to allow,
 *  ask or deny before every call. A flag is present only when true; an operation with none only reads what the tavern
 *  ships or what the call hands in. */
export interface SideEffectProfile {
  /** Asks a model, spending the player's credit. */
  readonly spendsModel?: true
  /** Writes a persistent asset or setting (a card, a pack, a persona, the routing); each write leaves a receipt. */
  readonly mutatesAsset?: true
  /** A write that, repeated with the same input, changes nothing more (MCP's idempotentHint). */
  readonly idempotent?: true
}

/** Where an operation is offered: as a flat tool a conversation's model sees (`direct`), only when asked for by name
 *  (`deferred`: MCP lists it, a conversation finds it through discovery). */
export const OpTier = Schema.Literals(["direct", "deferred"])
export type OpTier = typeof OpTier.Type

/** The surface a call came through. The host's own HTTP doors and command line are `http`. */
export const Surface = Schema.Literals(["chat", "mcp", "http", "sdk", "codemode", "webmcp"])
export type Surface = typeof Surface.Type

/** A shelved card as a new story of it would read it: the card, and the player's rows on it (its pack, local edits,
 *  persona). */
export interface ShelvedCard {
  readonly card: Card
  readonly rows: Rows
}

/** A card as the shelf lists it: enough to choose it before reading it whole. */
export interface ShelfEntry {
  readonly id: CardId
  readonly title: string
  readonly summary?: string
  /** The size of the card's JSON in bytes. */
  readonly bytes: number
  /** The parts of a world it declares. */
  readonly world: readonly ("state" | "logic" | "storybook")[]
  /** Absent when the shelf has no compiled metadata for this revision. */
  readonly exports?: readonly ("normalize" | "derive" | "act")[]
}

/** The host's stores, lent as narrow ports: each reads one thing, and none reads a secret. A port the host does not lend
 *  leaves the operation that needs it unavailable there. */
export interface OpPorts {
  /** The handbook this host ships, for a role whose knowledge names its pages. */
  readonly pages?: readonly DocPage[]
  /** The text attachments on the active line of the conversation the call is made in (attachment-cas.ts `chatBodies`). */
  readonly attachments?: {
    readonly list: () => Effect.Effect<
      readonly {
        readonly hash: ObjectId
        readonly name: string
        readonly mediaType: string
        readonly bytes: number
        readonly preview: string
        readonly node: number
        readonly turn: number
      }[]
    >
    readonly read: (hash: ObjectId) => Effect.Effect<string | undefined>
  }
  readonly cards?: {
    readonly read: (id: CardId) => Effect.Effect<ShelvedCard | undefined>
    readonly list: () => Effect.Effect<readonly ShelfEntry[]>
    /** The narrate request a card would send, as the host's Prompt Tree previews it: at an
     *  opening or supplied scene, under the routing's narrate model, the hat it wears and its wire. None when
     *  the shelf holds no such card. */
    readonly preview: (request: {
      readonly card: CardId
      /** A card previewed in place of the shelved one (a draft's, checked when drafted), under the player's rows on
       *  `card`'s id. */
      readonly candidate?: Schema.Json
      readonly input: string
      readonly opening?: number
      readonly scene?: PreviewScene
    }) => Effect.Effect<PreviewNarrateResult | undefined, CapabilityError>
  }
  /** Read-only search and window reading across free-chat (`kind = "chat"`) conversations. */
  readonly conversations?: ConversationPort
  /** The player's settings and assets as targets of a write, their receipts and the card drafts (writes.ts). */
  readonly writes?: WritePorts
  /** The model directory in force: what models.dev claims of a model, for reading only. */
  readonly modelNames?: () => Names
}

export type ConversationSearchScopePort =
  | { readonly kind: "workspace"; readonly exclude?: StoryId }
  | { readonly kind: "branch"; readonly conversation: StoryId; readonly anchor: NodeId | null }
  | { readonly kind: "conversation"; readonly conversation: StoryId }

export interface ConversationSearchHitRaw {
  readonly conversation: StoryId
  readonly title: string | null
  readonly node: NodeId
  readonly turn: number
  readonly role: "user" | "assistant"
  readonly snippet: string
}

export interface ConversationTurnRaw {
  readonly node: NodeId
  readonly turn: number
  readonly user: string
  readonly assistant: string
  /** Chronological visible user/assistant segments when a turn has interleaved mid-run steer/followUp inputs. */
  readonly messages?: readonly { readonly role: "user" | "assistant"; readonly text: string }[]
  readonly truncated?: boolean
}

export interface ConversationReadRaw {
  readonly conversation: StoryId
  readonly title: string | null
  readonly around: NodeId
  readonly turns: readonly ConversationTurnRaw[]
  readonly truncated: boolean
}

export interface ConversationPort {
  /** Search matching turns on active chat branches. Returns `undefined` when an explicit target conversation does not
   *  exist or is not a free chat (`kind = "chat"`). */
  readonly search: (request: {
    readonly query: string
    readonly scope: ConversationSearchScopePort
    readonly limit: number
  }) => Effect.Effect<{ readonly hits: readonly ConversationSearchHitRaw[]; readonly hasMore: boolean } | undefined>
  /** Read a chronological window of visible turns around `around` on the target chat's active branch. Returns
   *  `undefined` when the conversation is not a free chat or `around` is not on the allowed branch. */
  readonly read: (request: {
    readonly conversation: StoryId
    readonly anchor: NodeId | "head" | null
    readonly around: NodeId
    readonly before: number
    readonly after: number
    /** Optional 0-based character offset into the `around` turn's fields for reading past long-turn truncation. */
    readonly offset?: number
  }) => Effect.Effect<ConversationReadRaw | undefined>
}

/** The host's shelf, or the call is unavailable on this host. */
export const shelfPort = (op: OpPath, ctx: OpContext): Effect.Effect<NonNullable<OpPorts["cards"]>, CapabilityError> =>
  ctx.ports.cards
    ? Effect.succeed(ctx.ports.cards)
    : Effect.fail(
        new CapabilityError({
          capability: capabilityOf(op),
          code: "unavailable",
          message: `${op}: this host lends no shelf`,
        }),
      )

/** What one call runs against, lent by the host per call. */
export interface OpContext {
  readonly surface: Surface
  /** The player's own hands: set by the doors that are theirs alone (the settings page, the command line, an undo they
   *  asked for), never for a call a model or an outside program makes. It opens what only the player may change. */
  readonly player?: true
  /** The incident a conversation is bound to, held by the host (never read from the caller's input or settings). */
  readonly incident?: ChatIncidentGrant
  /** The conversation the call is made in, held by the host: a receipt or a draft it leaves names it. */
  readonly conversation?: StoryId
  /** The settled ancestor anchor of the active run in `conversation` (the pending turn's parent), held by the host so
   *  `conversation.search` / `conversation.read` with `"self"` read only the settled branch and never echo the pending turn. */
  readonly conversationAnchor?: NodeId | null
  /** The manual pages the calling role has switched off, by id (catalog/docs.ts). None: the whole manual. */
  readonly withheldDocs?: ReadonlySet<string>
  /** The surface's own id for the call (a tool call's id). */
  readonly callId?: string
  readonly ports: OpPorts
}

/** What a call may be made within: a conversation, whose line has attachments, and the incident a conversation is bound
 *  to, which froze its evidence. */
export type Binding = "conversation" | "incident"

type Codec = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>
type Encodable = Schema.Top & Schema.Constraint & Schema.ConstraintEncoder<unknown>

/** One operation of the catalog. Its name is dotted lowerCamel segments (`docs.search`, `world.act`): an MCP tool name
 *  as it is, a provider tool name with `_` for the dots, a path in Code Mode's `host` namespace. `input` reads JSON;
 *  `run` takes the same call, and in process may take compiled handles beside it (`I` wider than the decoded type). */
export interface CatalogOp<
  Name extends string = string,
  In extends Codec = Codec,
  Out extends Encodable = Encodable,
  I = In["Type"],
  O = Out["Type"],
  R = never,
> {
  readonly name: Name
  /** A short display name (MCP `title`). */
  readonly title: string
  /** What it does and when to reach for it, for a model and for `--list`. */
  readonly description: string
  readonly input: In
  readonly output: Out
  readonly effects: SideEffectProfile
  readonly tier: OpTier
  /** An input that runs, shown beside the operation's declaration where its type alone leaves the shape unclear
   *  (catalog.inspect). Each decodes with `input` (registry test). */
  readonly example?: In["Encoded"]
  /** Exists only for a call made within it. */
  readonly binding?: Binding
  /** The surfaces it may be called through, every one when unsaid: what names them is listed on no other and refused
   *  there (execute.ts). An operation that runs a role leaves out those a model calls from, so no loop opens another. */
  readonly surfaces?: readonly Surface[]
  /** Streams its prose as it is written (a `delta` frame on the HTTP door before its output). */
  readonly streams?: true
  readonly draft?: (output: O) => string | undefined
  /** The receipt a write left (M3 `MutationReceipt.id`), read off its output for the audit and the tool call's fact. */
  readonly receipt?: (output: O) => string | undefined
  /** What a write changed, read off its output: every running client hears it and reads those assets again
   *  (execute.ts `ChangesRef`). Every operation that `mutatesAsset` says (registry test). */
  readonly changes?: (output: O) => readonly LibraryChange[]
  readonly run: (input: I, ctx: OpContext) => Effect.Effect<O, CapabilityError, R>
}

/** Whether an operation may be called through `surface`. */
export const offeredOn = (op: Pick<CatalogOp, "surfaces">, surface: Surface): boolean =>
  !op.surfaces || op.surfaces.includes(surface)

/** A call in process with nothing lent: the SDK's own, and a test's. */
export const IN_PROCESS: OpContext = { surface: "sdk", ports: {} }

/** Any operation, as a table of them is read (its `run` called only with what its own `input` decoded). */
export type AnyOp = CatalogOp<string, Codec, Encodable, never, any, any>

const NAME = /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/

/** An operation. Each call is marked `@__PURE__` where it is made: defining one runs nothing, so a bundle that reaches
 *  no surface of it drops its execution with it. Its failures are read once as a `CapabilityError` of its group. */
export const defineOp = <
  const Name extends OpPath,
  In extends Codec,
  Out extends Encodable,
  E extends ModelFailure | Rejected | CapabilityError,
  I = In["Type"],
  O = Out["Type"],
  R = never,
>(
  op: Omit<CatalogOp<Name, In, Out, I, O, R>, "run"> & {
    readonly run: (input: I, ctx: OpContext) => Effect.Effect<O, E, R>
  } & (In["Type"] extends I ? unknown : { readonly "the input schema decodes what run cannot take": never }),
): CatalogOp<Name, In, Out, I, O, R> => {
  if (!NAME.test(op.name)) throw new TypeError(`catalog operation name ${op.name}: dotted lowerCamel segments`)
  const capability = capabilityOf(op.name)
  return {
    ...op,
    run: (input, ctx) =>
      Effect.suspend(() => op.run(input, ctx)).pipe(
        Effect.mapError(asCapabilityError(capability)),
        Effect.catchCause((cause) => {
          const squashed = Cause.squash(cause)
          return squashed instanceof Rejected || squashed instanceof CapabilityError
            ? Effect.fail(asCapabilityError(capability)(squashed))
            : Effect.failCause(cause)
        }),
      ),
  }
}

/** The name a provider's tool list takes (OpenAI and Anthropic refuse dots): `docs.search` is `docs_search`. Names
 *  carry no `_` of their own, so the way back is exact. */
export const wireToolName = (name: string): string => name.replaceAll(".", "_")
export const opNameOfWire = (wire: string): string => wire.replaceAll("_", ".")
