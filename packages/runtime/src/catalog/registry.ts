// The catalog: every operation of the tavern, once. Each surface is drawn from this list and nothing else (surfaces.ts:
// MCP, the conversation's tool loop, Code Mode, WebMCP; serve-capabilities.ts: the host's HTTP doors and, over them,
// `tavern capability`); the SDK's faces are its operations one by one (packages/sdk). An operation is defined beside the
// capability it calls and gathered here by name.
import { promptAgentOp } from "../capabilities/agent-prompt.ts"
import { agentRunOp } from "../capabilities/agent.ts"
import { promptNarrateOp, promptOffstageOp } from "../capabilities/compiler.ts"
import { divertOp } from "../capabilities/divert.ts"
import { dreamOp } from "../capabilities/dream.ts"
import { lookupOp } from "../capabilities/lookup.ts"
import { narrateOp } from "../capabilities/narrate.ts"
import { polishOp } from "../capabilities/polish.ts"
import { recordOp } from "../capabilities/record.ts"
import { theaterGenerateOp, theaterJudgeOp } from "../capabilities/theater.ts"
import { worldActOp, worldHoldsOp, worldPatchOp, worldStoryOp } from "../capabilities/world-ops.ts"
import { attachmentsListOp, attachmentsReadOp } from "./attachments.ts"
import { conversationReadOp, conversationSearchOp } from "./conversations.ts"
import { cardsUnrollOp, cardsValidateOp, promptPreviewOp } from "./cards.ts"
import {
  configApplyOp,
  configProposeOp,
  configReadOp,
  configTestProviderOp,
  receiptsListOp,
  receiptsUndoOp,
} from "./config.ts"
import { cardsDiscardOp, cardsDraftOp, cardsListOp, cardsReadOp } from "./drafts.ts"
import { docsListOp, docsReadOp, docsSearchOp } from "./docs.ts"
import { diagnosticsIncidentOp, diagnosticsMessagesOp } from "./incident.ts"
import type { AnyOp, Binding, CatalogOp } from "./op.ts"

const byName = <const D extends readonly Pick<CatalogOp, "name">[]>(...all: D) =>
  Object.fromEntries(all.map((d) => [d.name, d])) as {
    readonly [K in D[number]["name"]]: Extract<D[number], { name: K }>
  }

export const ops = byName(
  docsSearchOp,
  docsReadOp,
  docsListOp,
  attachmentsListOp,
  attachmentsReadOp,
  conversationSearchOp,
  conversationReadOp,
  cardsValidateOp,
  cardsUnrollOp,
  cardsListOp,
  cardsReadOp,
  cardsDraftOp,
  cardsDiscardOp,
  promptPreviewOp,
  diagnosticsIncidentOp,
  diagnosticsMessagesOp,
  configReadOp,
  configProposeOp,
  configApplyOp,
  configTestProviderOp,
  receiptsListOp,
  receiptsUndoOp,
  worldActOp,
  worldPatchOp,
  worldHoldsOp,
  worldStoryOp,
  promptNarrateOp,
  promptOffstageOp,
  promptAgentOp,
  lookupOp,
  narrateOp,
  polishOp,
  recordOp,
  theaterGenerateOp,
  theaterJudgeOp,
  divertOp,
  dreamOp,
  agentRunOp,
)

export type Ops = typeof ops
export type OpName = keyof Ops
/** The catalog in its one order (MCP lists tools in a stable order: a client's cache and a model's prompt cache hold). */
export const catalog = Object.values(ops) as readonly AnyOp[]
export const opNames = Object.keys(ops) as OpName[]
export const isOpName = (name: string): name is OpName => Object.hasOwn(ops, name)

/** The operations the host's HTTP doors open (`POST /capabilities/<name>`): every one but Code Mode's own and those
 *  that exist only within a conversation or its incident. */
export type DoorName = {
  [K in OpName]: Ops[K] extends { readonly binding: Binding } ? never : K
}[OpName]
/** The doors that answer once, in JSON. */
export type AnsweredDoor = { [K in DoorName]: Ops[K] extends { readonly streams: true } ? never : K }[DoorName]
