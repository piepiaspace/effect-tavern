import type { Model } from "@effect-tavern/provider/src/call.ts"
import type { Schema } from "effect"
import type { DocPage } from "../catalog/docs.ts"
import type { Hat } from "../fragment.ts"

export interface ReadonlyEvidence {
  readonly fullyReadNotes: ReadonlySet<string>
}

export interface EvidenceLedger {
  /** Called from a tool's onAccepted callback, only for complete note bodies. */
  acceptNote(key: string): void
  snapshot(): ReadonlyEvidence
}

export function makeEvidenceLedger(): EvidenceLedger {
  const notes = new Set<string>()
  return {
    acceptNote: (key) => notes.add(key),
    snapshot: () => ({ fullyReadNotes: new Set(notes) }),
  }
}

export type Check<A> = { readonly ok: true; readonly value: A } | { readonly ok: false; readonly message: string }

/** Trusted in-process code. A check is synchronous and may reject an answer, never commit it. */
export interface AnswerCodec<Raw, Accepted> {
  readonly schema: Readonly<Record<string, Schema.Json>>
  readonly check: (raw: Raw, evidence: ReadonlyEvidence) => Check<Accepted>
}

export interface Question<Raw = unknown, Accepted = Raw> {
  readonly model?: Model
  readonly hat?: Hat
  /** Whether the model takes tools, asked with no model in hand (a plan's, a preview's); the model's own otherwise. */
  readonly tools?: boolean
  /** The low-level caller may already have frozen the protocol for a replay. */
  readonly execution?: "direct" | "agent"
  /** The caller hands the loop tools of its own: the role explores with them, and needs no optional pack for it. */
  readonly equipped?: boolean
  readonly pages?: readonly DocPage[]
  readonly codec?: AnswerCodec<Raw, Accepted>
  readonly evidence?: EvidenceLedger
}
