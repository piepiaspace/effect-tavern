import { CallCadenceRef, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { CallOptions, Effort } from "@effect-tavern/provider/src/call.ts"
import { minEffort } from "@effect-tavern/provider/src/effort.ts"
import { Effect } from "effect"
import type { Hat } from "../fragment.ts"
import { projectHatForAgent } from "../hat-projection.ts"
import type { OmittedItem } from "../trace.ts"
import { capabilitiesFor, workOf, type InvocationGrants } from "./capabilities.ts"
import type { CapabilityPack, WorkContract } from "./definition.ts"
import { instructionsOf, layoutFor, type InstructionProjection, type PromptLayout } from "./instructions.ts"
import { makeEvidenceLedger, type AnswerCodec, type Check, type EvidenceLedger, type Question } from "./question.ts"
import type { ResolvedAgent } from "./resolve.ts"

type Execution = "direct" | "agent"

export interface PreparedInvocation<Raw = unknown, Accepted = Raw> {
  readonly contract: WorkContract
  readonly execution: Execution
  readonly hat?: Hat
  readonly omitted: readonly OmittedItem[]
  readonly effort?: Effort
  readonly capabilities: ReadonlySet<CapabilityPack>
  /** Everything the role is told, in its order, with the places its compiler fills (prompt-layout.ts). */
  readonly layout: PromptLayout
  readonly instructions: InstructionProjection
  /** What the work's budget says of one request; a loop reads the budget as its whole run's (stage-execution.ts). */
  readonly call: Pick<CallOptions, "timeout" | "maxOutputTokens">
  readonly evidence: EvidenceLedger
  readonly answer?: {
    readonly schema: AnswerCodec<Raw, Accepted>["schema"]
    check(raw: Raw): Check<Accepted>
  }
  run<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>
}

export interface AgentHandle {
  readonly role: ResolvedAgent
  prepare<Raw = unknown, Accepted = Raw>(
    work: string,
    question?: Question<Raw, Accepted>,
  ): PreparedInvocation<Raw, Accepted>
}

/** A standalone request never claims session reuse. A loop can still reuse its own prefix. */
export const invocationCadence = (contract: CallCadence, outer: CallCadence, execution: Execution): CallCadence => {
  const requested = contract === "session" ? outer : contract
  return requested === "oneshot" && execution === "agent" ? "burst" : requested
}

function executionFor(work: WorkContract, tools: boolean, capabilities: ReadonlySet<CapabilityPack>): Execution {
  const end = work.completion
  switch (end.kind) {
    case "decision":
      return "direct"
    case "text":
      return end.tools ? "agent" : "direct"
    case "json":
    case "prose":
      return tools && end.exploration && capabilities.size ? "agent" : "direct"
  }
}

/** The same contract prepares previews, single calls and loops. The caller still owns delivery and acceptance. */
export function openHandle(role: ResolvedAgent, grants?: InvocationGrants): AgentHandle {
  return {
    role,
    prepare<Raw, Accepted>(work: string, question: Question<Raw, Accepted> = {}): PreparedInvocation<Raw, Accepted> {
      const contract = workOf(role, work)
      const { model, pages } = question
      const enabled = capabilitiesFor(role, contract, grants)
      // a caller that asks for the loop where nothing is on to explore with means the work's optional packs
      const available =
        question.execution === "agent" && !enabled.size ? capabilitiesFor(role, contract, grants, true) : enabled
      const execution = question.execution ?? executionFor(contract, model?.tools !== false, available)
      const capabilities = execution === "agent" ? available : new Set<CapabilityPack>()
      const worn = contract.prompt.parts.some((p) => p.kind === "hat") ? question.hat : undefined
      const { hat, omitted } = execution === "agent" ? projectHatForAgent(worn) : { hat: worn, omitted: [] }
      const layout = layoutFor(role, contract, capabilities, { hat, pages })
      const cost = contract.demands?.cost ?? role.definition.model.cost
      const effort = role.effort ?? (cost === "economy" && model ? minEffort(model) : undefined)
      const evidence = question.evidence ?? makeEvidenceLedger()
      const codec = question.codec
      const { activeMs, outputTokens } = contract.budget
      return {
        contract,
        execution,
        capabilities,
        ...(hat && { hat }),
        omitted,
        ...(effort && { effort }),
        layout,
        instructions: instructionsOf(role, layout, hat),
        evidence,
        call: {
          ...(activeMs && { timeout: { firstChunkMs: activeMs } }),
          ...(outputTokens && { maxOutputTokens: outputTokens }),
        },
        ...(codec && {
          answer: {
            get schema() {
              return codec.schema
            },
            check: (raw: Raw) => codec.check(raw, evidence.snapshot()),
          },
        }),
        run: (effect) =>
          Effect.flatMap(Effect.service(CallCadenceRef), (around) =>
            Effect.provideService(effect, CallCadenceRef, invocationCadence(contract.cadence, around, execution)),
          ),
      }
    },
  }
}
