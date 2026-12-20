// The one guard every catalog call passes, from every surface (a conversation's tool loop, MCP, Code Mode's bridge, each
// call a sandboxed script makes, WebMCP, the host's own doors): the caller's authority read at the moment of the call,
// mapped against the operation's declared side effects to allow, ask or deny; a person asked through the approval seam
// when the scope says ask; and every outcome audited. A scope lowered while a run goes on binds its next call, because
// nothing here is read before then. Browser-safe: no value import from @effect-tavern/provider.
import { Cause, Clock, Context, Effect, Exit, Schema } from "effect"
import { ChatScopePreset, ChatToolCallStatus } from "../chat.ts"
import { CapabilityError, capabilityOf } from "../capabilities/env.ts"
import { Surface, type CatalogOp, type OpContext, type SideEffectProfile } from "./op.ts"

export const Verdict = Schema.Literals(["allow", "ask", "deny"])
export type Verdict = typeof Verdict.Type

/** The side effects a scope weighs (`idempotent` describes a write, it adds no risk): what a person asked is told the
 *  call would do, by its code (a client words it). */
export const Risk = Schema.Literals([
  "readsPrivateTranscript",
  "spendsModel",
  "externalNetwork",
  "mutatesAsset",
  "destructive",
])
export type Risk = typeof Risk.Type
const RISKS: readonly Exclude<keyof SideEffectProfile, "idempotent">[] = Risk.literals
const RANK: Readonly<Record<Verdict, number>> = { allow: 0, ask: 1, deny: 2 }

/** The three scopes a player picks (只读探索 / 创作与试跑 / 系统管理), each a verdict per side effect. An operation with no
 *  side effect is allowed under all three; one with several takes the strictest of its verdicts. */
export const SCOPES: { readonly [P in ChatScopePreset]: { readonly [K in Risk]: Verdict } } = {
  readonly: {
    readsPrivateTranscript: "ask",
    spendsModel: "ask",
    externalNetwork: "ask",
    mutatesAsset: "deny",
    destructive: "deny",
  },
  workspace: {
    readsPrivateTranscript: "ask",
    spendsModel: "allow",
    externalNetwork: "ask",
    mutatesAsset: "ask",
    destructive: "deny",
  },
  admin: {
    readsPrivateTranscript: "allow",
    spendsModel: "allow",
    externalNetwork: "allow",
    // every write leaves a receipt that undoes it
    mutatesAsset: "allow",
    destructive: "ask",
  },
}

/** What a scope says of a profile, and the side effect that decided it (none when every one allows). */
export const verdictFor = (
  effects: SideEffectProfile,
  scope: ChatScopePreset,
): { readonly verdict: Verdict; readonly because?: Risk } => {
  let out: { verdict: Verdict; because?: Risk } = { verdict: "allow" }
  for (const risk of RISKS) {
    const v = effects[risk] ? SCOPES[scope][risk] : "allow"
    if (RANK[v] > RANK[out.verdict]) out = { verdict: v, because: risk }
  }
  return out
}

/** What a call would do, by the side effect the scope asks about: the words a person asked reads. */
export const SAYS: Readonly<Record<Risk, string>> = {
  readsPrivateTranscript: "reads a story's own prose",
  spendsModel: "asks a model",
  externalNetwork: "reaches the network",
  mutatesAsset: "writes an asset or a setting",
  destructive: "removes what no receipt brings back",
}

/** Who is calling, with what right. `owner`: the player's own hands (the host's doors behind its request gate, the
 *  command line, the SDK in process), allowed all. `scope`: an agent acting for the player, its scope read anew at
 *  every call (a conversation's settings, an MCP client's grant). */
export type Authority =
  | { readonly kind: "owner" }
  | { readonly kind: "scope"; readonly scope: Effect.Effect<ChatScopePreset> }

/** A call as the guard reads it: the operation's context, the caller's authority, the surface's own id for the call,
 *  and who is asked when the scope says ask: a surface with a person behind it lends one (a conversation's run puts
 *  the question on its run gate, run-gate.ts); none, and nobody can say yes: fail closed. */
export interface CallContext extends OpContext {
  readonly authority: Authority
  readonly approvals?: Approvals
}

/** What a person is asked to approve. */
export interface ApprovalRequest {
  readonly op: string
  readonly title: string
  readonly effects: SideEffectProfile
  /** The side effect the scope asks about. */
  readonly because: Risk
  readonly input: unknown
  readonly surface: Surface
  readonly callId?: string
}
/** A person's answer. `pending`: nobody answered yet, the question went out with the refusal for the caller to bring
 *  the answer back on a call of its own (an MCP client's multi round-trip request): the audit keeps no answer then. */
export type ApprovalDecision =
  | { readonly approved: true }
  | { readonly approved: false; readonly reason?: string; readonly pending?: true }

/** The approval seam (`CallContext.approvals`): the person's answer, or a refusal with its reason. */
export interface Approvals {
  readonly request: (request: ApprovalRequest) => Effect.Effect<ApprovalDecision>
}
const NOBODY: Approvals = {
  request: () => Effect.succeed({ approved: false, reason: "no one is there to approve it" }),
}

/** One call as the audit keeps it; `status` in the words a conversation's tool call keeps (chat.ts). */
export const AuditEntry = Schema.Struct({
  op: Schema.String,
  surface: Surface,
  verdict: Verdict,
  /** The scope in force at the call; none for the owner. */
  scope: Schema.optionalKey(ChatScopePreset),
  /** A person's answer, when the scope asked. */
  approved: Schema.optionalKey(Schema.Boolean),
  status: ChatToolCallStatus,
  code: Schema.optionalKey(Schema.String),
  callId: Schema.optionalKey(Schema.String),
  receiptId: Schema.optionalKey(Schema.String),
  at: Schema.Int,
  ms: Schema.Finite,
})
export type AuditEntry = typeof AuditEntry.Type

export interface AuditSink {
  readonly record: (entry: AuditEntry) => Effect.Effect<void>
}
export const AuditRef: Context.Reference<AuditSink> = Context.Reference("tavern/catalog/Audit", {
  defaultValue: (): AuditSink => ({ record: () => Effect.void }),
})

type Guarded = Pick<CatalogOp, "name" | "title" | "effects">

const denied = (op: Guarded, message: string) =>
  new CapabilityError({ capability: capabilityOf(op.name), code: "denied", message: `${op.name}: ${message}` })

/** `work` (the operation's call on its decoded input) behind the guard: the caller's scope read now, the verdict, the
 *  person asked when it says ask (and the scope read again after the wait, so one lowered meanwhile still binds), then
 *  the call, audited however it ends. Code Mode never waits on a person: an ask there is a deny, and the model may make
 *  the call as a direct tool instead. */
export const authorizeAndAudit = <A, R>(
  op: Guarded,
  call: CallContext,
  input: unknown,
  work: Effect.Effect<A, CapabilityError, R>,
  receiptOf?: (a: A) => string | undefined,
): Effect.Effect<A, CapabilityError, R> =>
  Effect.gen(function* () {
    const audit = yield* AuditRef
    const at = yield* Clock.currentTimeMillis
    const judge = Effect.gen(function* () {
      if (call.authority.kind === "owner") return { verdict: "allow" as Verdict }
      const scope = yield* call.authority.scope
      const { verdict, because } = verdictFor(op.effects, scope)
      return { scope, because, verdict: verdict === "ask" && call.surface === "codemode" ? "deny" : verdict }
    })
    const first = yield* judge
    const base = {
      op: op.name,
      surface: call.surface,
      ...(first.scope && { scope: first.scope }),
      ...(call.callId !== undefined && { callId: call.callId }),
    }
    const refuse = (verdict: Verdict, message: string, approved?: boolean) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        audit.record({
          ...base,
          verdict,
          ...(approved !== undefined && { approved }),
          status: "denied",
          code: "denied",
          at,
          ms: now - at,
        }),
      ).pipe(Effect.andThen(Effect.fail(denied(op, message))))
    const why = (because: Risk | undefined, scope: ChatScopePreset | undefined) =>
      `it ${because ? SAYS[because] : "acts"}, which the ${scope} scope `

    if (first.verdict === "deny")
      return yield* refuse(
        "deny",
        `${why(first.because, first.scope)}does not allow${call.surface === "codemode" ? " inside Code Mode" : ""}`,
      )
    let approved: boolean | undefined
    if (first.verdict === "ask") {
      const decision = yield* (call.approvals ?? NOBODY).request({
        op: op.name,
        title: op.title,
        effects: op.effects,
        because: first.because ?? "spendsModel",
        input,
        surface: call.surface,
        ...(call.callId !== undefined && { callId: call.callId }),
      })
      if (!decision.approved)
        return yield* refuse(
          "ask",
          `declined${decision.reason ? `: ${decision.reason}` : ""}`,
          decision.pending ? undefined : false,
        )
      approved = true
      const again = yield* judge
      if (again.verdict === "deny")
        return yield* refuse("deny", `${why(again.because, again.scope)}no longer allows`, true)
    }
    return yield* work.pipe(
      Effect.onExit((exit) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          const receiptId = Exit.isSuccess(exit) ? receiptOf?.(exit.value) : undefined
          const error = Exit.isFailure(exit) ? Cause.findError(exit.cause) : undefined
          const status = Exit.isSuccess(exit) ? "completed" : Cause.hasInterruptsOnly(exit.cause) ? "aborted" : "failed"
          return audit.record({
            ...base,
            verdict: first.verdict,
            ...(approved !== undefined && { approved }),
            status,
            ...(error && error._tag === "Success" && { code: error.success.code }),
            ...(receiptId !== undefined && { receiptId }),
            at,
            ms: now - at,
          })
        }),
      ),
    )
  })
