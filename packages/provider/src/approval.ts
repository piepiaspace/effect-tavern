// Who may run a tool call, asked right before it runs. `authorize` (a loop option) reads the permission as it stands at
// that moment, so a permission lowered mid-run binds the very next call; a call it marks `ask` waits on a person through
// `ApprovalHandlerRef`. With nobody to ask (headless, a test, a CLI), the default handler declines: fail-closed.
import { Context, Deferred, Effect } from "effect"

export type ToolAuthorization =
  | { readonly kind: "allow" }
  /** A person decides; `summary` is what they are shown (one line, the op's own words). */
  | { readonly kind: "ask"; readonly summary: string }
  | { readonly kind: "deny"; readonly reason: string }

/** The call a loop is about to run, as `authorize` and `rewriteResult` see it. */
export interface ToolCallRequest {
  readonly step: number
  readonly toolCallId: string
  readonly name: string
  readonly input: unknown
}

export type ToolApprovalDecision = { readonly approved: true } | { readonly approved: false; readonly reason?: string }

export interface PendingApproval {
  /** Unique within the process: a stale answer can never settle a later call that reused a provider's call id. */
  readonly approvalId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly summary: string
  readonly input: unknown
}

export interface ApprovalHandler {
  readonly requestApproval: (request: PendingApproval) => Effect.Effect<ToolApprovalDecision>
}

export const ApprovalHandlerRef = Context.Reference<ApprovalHandler>("tavern/ApprovalHandler", {
  defaultValue: (): ApprovalHandler => ({
    requestApproval: () => Effect.succeed({ approved: false, reason: "interactive approval unavailable" }),
  }),
})

let issued = 0
/** A fresh approval id. */
export const approvalId = (): string => `approval-${Date.now().toString(36)}-${++issued}`

/** An interactive handler: each request waits on a Deferred until `resolve` answers it. A request leaves the registry
 *  however it ends (answered, or interrupted because the run stopped), so `pending` is what a reconnecting view shows.
 *  Provide `handler` as `ApprovalHandlerRef` around the run. */
export const makeApprovalRegistry = () => {
  const waiting = new Map<string, { request: PendingApproval; decision: Deferred.Deferred<ToolApprovalDecision> }>()
  const handler: ApprovalHandler = {
    requestApproval: (request) =>
      Effect.suspend(() => {
        const decision = Deferred.makeUnsafe<ToolApprovalDecision>()
        waiting.set(request.approvalId, { request, decision })
        return Deferred.await(decision).pipe(
          Effect.ensuring(Effect.sync(() => void waiting.delete(request.approvalId))),
        )
      }),
  }
  return {
    handler,
    pending: (): PendingApproval[] => [...waiting.values()].map((w) => w.request),
    /** Answers a waiting request; false when none waits under that id (answered, withdrawn, or never asked). */
    resolve: (id: string, decision: ToolApprovalDecision): boolean => {
      const w = waiting.get(id)
      if (!w) return false
      waiting.delete(id)
      return Deferred.doneUnsafe(w.decision, Effect.succeed(decision))
    },
  }
}
export type ApprovalRegistry = ReturnType<typeof makeApprovalRegistry>
