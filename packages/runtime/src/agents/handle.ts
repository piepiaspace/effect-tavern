import { CallCadenceRef, zoned, type CallCadence } from "@effect-tavern/provider/src/cache.ts"
import type { Effort } from "@effect-tavern/provider/src/call.ts"
import { minEffort } from "@effect-tavern/provider/src/effort.ts"
import { Effect } from "effect"
import type { PromptDocument } from "../capabilities/prompt.ts"
import type { DetailedRequest } from "../request.ts"
import { DocumentBuilder } from "../document-builder.ts"
import type { Hat } from "../fragment.ts"
import { projectHatForAgent } from "../hat-projection.ts"
import type { OmittedItem } from "../trace.ts"
import { capabilitiesFor, workOf, type InvocationGrants } from "./capabilities.ts"
import type { CapabilityPack, WorkContract } from "./definition.ts"
import { instructionsFor, type InstructionProjection } from "./instructions.ts"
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
  readonly instructions: InstructionProjection
  readonly evidence: EvidenceLedger
  readonly answer?: {
    readonly schema: AnswerCodec<Raw, Accepted>["schema"]
    check(raw: Raw): Check<Accepted>
  }
  run<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>
  document(doc: DetailedRequest): DetailedRequest
  document(doc: PromptDocument): PromptDocument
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
      return tools && end.exploration && capabilities.size ? "agent" : "direct"
    case "prose":
      return tools && capabilities.size ? "agent" : "direct"
  }
}

/** Preserve the caller's document and cache marks. The compiler already placed the task and its Hat slots. */
function projectDocument(role: ResolvedAgent, text: string, omissions: readonly OmittedItem[]) {
  function document(doc: DetailedRequest): DetailedRequest
  function document(doc: PromptDocument): PromptDocument
  function document(doc: PromptDocument): PromptDocument {
    if (!text && !omissions.length) return doc
    const added = new DocumentBuilder()
    if (text)
      added.addText(
        zoned({ role: "system", content: text }, "static"),
        "head",
        "lead",
        { kind: "local", path: `agents.${role.definition.id}`, label: role.definition.name },
        "lead",
      )
    if (!("messages" in doc)) return [...added.messages, ...doc]
    return {
      ...doc,
      messages: [...added.messages, ...doc.messages],
      traces: [...added.traces, ...doc.traces.map((t) => ({ ...t, index: t.index + added.messages.length }))],
      omitted: [...omissions, ...doc.omitted],
    }
  }
  return document
}

/** The same contract prepares previews, single calls and loops. The caller still owns delivery and acceptance. */
export function openHandle(role: ResolvedAgent, grants?: InvocationGrants): AgentHandle {
  return {
    role,
    prepare<Raw, Accepted>(work: string, question: Question<Raw, Accepted> = {}): PreparedInvocation<Raw, Accepted> {
      const contract = workOf(role, work)
      const available = capabilitiesFor(role, contract, grants)
      const execution = question.execution ?? executionFor(contract, question.model?.tools !== false, available)
      const capabilities = execution === "agent" ? available : new Set<CapabilityPack>()
      const hat = contract.prompt.parts.some((p) => p.kind === "hat") ? question.hat : undefined
      const projected = execution === "agent" ? projectHatForAgent(hat) : { hat, omitted: [] }
      const instructions = instructionsFor(role, contract, capabilities, question.base, question.pages)
      const effort =
        role.effort ??
        (role.definition.model.cost === "economy" && question.model ? minEffort(question.model) : undefined)
      const evidence = question.evidence ?? makeEvidenceLedger()
      const codec = question.codec
      return {
        contract,
        execution,
        capabilities,
        ...projected,
        ...(effort && { effort }),
        instructions: instructions.projection,
        evidence,
        ...(codec && {
          answer: {
            get schema() {
              return codec.schema
            },
            check: (raw: Raw) => codec.check(raw, evidence.snapshot()),
          },
        }),
        document: projectDocument(role, instructions.contributed, projected.omitted),
        run: (effect) =>
          Effect.flatMap(Effect.service(CallCadenceRef), (around) =>
            Effect.provideService(effect, CallCadenceRef, invocationCadence(contract.cadence, around, execution)),
          ),
      }
    },
  }
}
