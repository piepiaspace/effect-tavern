// The catalog's unit: one operation of the tavern, protocol-neutral. Its name, what it says of itself, its input and
// output as executable schemas (what a caller sends is decoded, what it gets back is encoded), what it does to the world
// beyond its answer (its side effects, declared once and read by the guard), where it is offered, and the operation
// itself. Every surface is drawn from the one list of these (registry.ts): the host's own HTTP and command line, the
// conversation's tool loop, MCP, Code Mode's `host` namespace, WebMCP. None of them adds meaning of its own.
//
// What an operation runs against is its context, lent per call by the host: the surface it came through, the incident a
// conversation is bound to, and narrow ports onto the host's stores. Secrets are not in it at all: no port reads one.
// Browser-safe: no value import from @effect-tavern/provider.
import { Cause, Effect, Schema } from "effect"
import type { ChatIncidentGrant, ToolGroup } from "../chat.ts"
import type { Card } from "../card.ts"
import type { CardId, StoryId } from "../ids.ts"
import type { Rows } from "../layer.ts"
import type { LibraryChange } from "../outside.ts"
import {
  asCapabilityError,
  CapabilityError,
  capabilityOf,
  type ModelFailure,
  type OpPath,
} from "../capabilities/env.ts"
import { Rejected } from "../rejected.ts"
import type { WritePorts } from "./writes.ts"

/** What an operation does beyond answering, declared statically: the guard maps it, under the caller's scope, to allow,
 *  ask or deny before every call. A flag is present only when true; an operation with none only reads what the tavern
 *  ships or what the call hands in. */
export interface SideEffectProfile {
  /** Reads a story's own prose (a node's text, a whole transcript): an incident's frozen request shape is not this. */
  readonly readsPrivateTranscript?: true
  /** Asks a model, spending the player's credit. */
  readonly spendsModel?: true
  /** Reaches the network beyond the player's models (a provider probe, an outside MCP server). */
  readonly externalNetwork?: true
  /** Writes a persistent asset or setting (a card, a pack, a persona, the routing); each write leaves a receipt. */
  readonly mutatesAsset?: true
  /** Removes something a receipt cannot bring back. */
  readonly destructive?: true
  /** A write that, repeated with the same input, changes nothing more (MCP's idempotentHint). */
  readonly idempotent?: true
}

/** Where an operation is offered: as a flat tool a conversation's model sees (`direct`), only when asked for by name
 *  (`deferred`: MCP lists it, a conversation finds it through discovery), or only inside Code Mode's sandbox. */
export const OpTier = Schema.Literals(["direct", "deferred", "codemode-only"])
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

/** The host's stores, lent as narrow ports: each reads one thing, and none reads a secret. A port the host does not lend
 *  leaves the operation that needs it unavailable there. */
export interface OpPorts {
  readonly cards?: { readonly read: (id: CardId) => Effect.Effect<ShelvedCard | undefined> }
  /** The player's settings and assets as targets of a write, their receipts and the card drafts (writes.ts). */
  readonly writes?: WritePorts
}

/** What one call runs against, lent by the host per call. */
export interface OpContext {
  readonly surface: Surface
  /** The incident a conversation is bound to, held by the host (never read from the caller's input or settings). */
  readonly incident?: ChatIncidentGrant
  /** The conversation the call is made in, held by the host: a receipt or a draft it leaves names it. */
  readonly conversation?: StoryId
  /** The surface's own id for the call (a tool call's id). */
  readonly callId?: string
  readonly ports: OpPorts
}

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
  /** The tool group a conversation enables it with (chat.ts `ToolGroup`). */
  readonly group: ToolGroup
  /** Exists only where the context holds that binding: `incident` operations read what the bound incident froze. */
  readonly binding?: "incident"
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
