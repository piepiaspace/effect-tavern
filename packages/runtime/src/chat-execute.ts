// The seam a chat run asks its model through (#352): one execution of a request yields loop events step by step (a
// step opening, a streamed piece, a tool call starting and settling with its output already trimmed, a step's model call
// answered, the end), the shape of the provider's tool loop, so the session folds the same events whatever runs behind
// it. A tool call's approval is asked through the run's signal (`ask`), whose holder (run-gate.ts) puts it to the
// player and answers it. M1 feeds the seam from the provider's streaming call, one step, no tools (`streamOnce`).
import type { CompiledCache } from "@effect-tavern/provider/src/cache.ts"
import { streamed, type CallOptions, type Message, type Model, type Part } from "@effect-tavern/provider/src/call.ts"
import type { Fault, ModelError, Usage } from "@effect-tavern/provider/src/fault.ts"
import type { StageTool } from "@effect-tavern/provider/src/stage-tool.ts"
import { Effect, Stream, type Option, type Schema } from "effect"
import type { ChatToolCallFact } from "./chat.ts"
import type { BlobSink } from "./chat-fold.ts"
import type { ChatQuestion, ChatStreamPart } from "./chat-protocol.ts"
import type { ChatWindow } from "./chat-request.ts"
import type { NodeId } from "./ids.ts"

/** A chat run's way to hear the player: the Stop (read at once at the model boundary, awaited by the stream), and a
 *  question put to whoever answers (a tool call's approval: yes, no, or none when nobody answered, which the asker
 *  takes as no). The gate's run signal (run-signal.ts `RunSignal<ChatQuestion, boolean>`) is one; with no `ask`, every
 *  question is answered none. */
export interface ChatSignal {
  readonly stopped: () => boolean
  readonly onStop: Effect.Effect<void>
  readonly ask?: (question: ChatQuestion) => Effect.Effect<Option.Option<boolean>>
}

/** What one execution of a chat request yields, step by step: the shape of the provider's tool loop (a step opening, a
 *  streamed piece, a tool call starting, settling with its output already trimmed, a step's model call answered, the
 *  end). */
export type ChatLoopEvent =
  | { readonly kind: "step-start"; readonly step: number }
  | { readonly kind: "part"; readonly step: number; readonly part: ChatStreamPart }
  | {
      readonly kind: "tool-start"
      readonly step: number
      readonly toolCallId: string
      readonly name: string
      readonly input: Schema.Json
    }
  | { readonly kind: "tool-end"; readonly step: number; readonly call: ChatToolCallFact }
  | {
      readonly kind: "step-call"
      readonly step: number
      /** The request as sent (provider cache.ts `onSend`), the reply, what it spent, when and how long. */
      readonly messages: readonly Message[]
      readonly out: unknown
      readonly usage: Usage
      readonly at: number
      readonly ms: number
      readonly finishReason: string
      readonly cache?: "off"
    }
  | { readonly kind: "done"; readonly finishReason: string; readonly rawFinishReason?: string }

/** One execution: the bound model, the request, the call options, the tools in force (each tool's output goes back in
 *  its trimmed form, `trimToolOutput` into `blobs`), and the run's signal. `options.onSend` is told each step's request
 *  as compiled. */
export interface ChatExecution {
  readonly model: Model
  readonly messages: readonly Message[]
  readonly options: CallOptions
  readonly tools: Readonly<Record<string, StageTool>>
  readonly blobs: BlobSink
  readonly signal: ChatSignal
}
export type ChatExecutor = (x: ChatExecution) => Stream.Stream<ChatLoopEvent, ModelError>

/** A provider stream part as a chat's: text and reasoning, opened, grown and closed under their stream ids. */
const chatPartOf = (p: Part): ChatStreamPart[] => {
  const meta = "providerMetadata" in p && p.providerMetadata ? { providerMetadata: p.providerMetadata as never } : {}
  switch (p.type) {
    case "text-start":
    case "text-end":
      return [{ type: p.type, id: p.id }]
    case "text-delta":
      return [{ type: p.type, id: p.id, text: p.text }]
    case "reasoning-start":
    case "reasoning-end":
      return [{ type: p.type, id: p.id, ...meta }]
    case "reasoning-delta":
      return [{ type: p.type, id: p.id, text: p.text, ...meta }]
    default:
      return []
  }
}

/** The seam as M1 feeds it: the provider's streaming call, one step, no tools (a hat's delivery tool is the call's own:
 *  its text streams as the reply). */
export const streamOnce: ChatExecutor = ({ model, messages, options }) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const at = Date.now()
      let sent: CompiledCache | undefined
      const { parts, reply } = yield* streamed(model, messages, {
        ...options,
        onSend: (s) => {
          sent ??= s
          options.onSend?.(s)
        },
      })
      const end = Stream.fromEffect(reply).pipe(
        Stream.flatMap((r) =>
          Stream.make<ChatLoopEvent[]>(
            {
              kind: "step-call",
              step: 0,
              messages: sent?.messages ?? [],
              out: r.parts,
              usage: r.usage,
              at,
              ms: Date.now() - at,
              finishReason: r.finishReason,
              ...(sent?.off && { cache: "off" as const }),
            },
            {
              kind: "done",
              finishReason: r.finishReason,
              ...(r.rawFinishReason && { rawFinishReason: r.rawFinishReason }),
            },
          ),
        ),
      )
      const streamedParts = parts.pipe(
        Stream.map((p) => chatPartOf(p).map((part): ChatLoopEvent => ({ kind: "part", step: 0, part }))),
        Stream.flattenIterable,
      )
      return Stream.make<ChatLoopEvent[]>({ kind: "step-start", step: 0 }).pipe(
        Stream.concat(streamedParts),
        Stream.concat(end),
      )
    }),
  )

/** A model call as the logbook files it with its node: the request as sent, what came back, what it spent; `fault` when
 *  it failed, `out: { status: "cancelled" }` when a Stop cut it. */
export interface ChatCall {
  readonly kind: "call"
  readonly phase: "chat"
  readonly node: NodeId
  readonly step: number
  readonly msgs: readonly Message[]
  readonly out: unknown
  readonly usage: Usage
  readonly at: number
  readonly ms: number
  readonly model?: string
  readonly finishReason?: string
  readonly fault?: Fault
  readonly cache?: "off"
  readonly window?: ChatWindow
}
