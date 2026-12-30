// The tavern behind test/companion.tsx: a real library whose one connection is a relay on this machine, so an incident
// is one the server froze off a real refusal and nothing leaves the machine. The relay turns the storyteller down as the
// fixture says (`refuse`) and answers the assistant with the next reply queued for it (`/__fixture/script`); what the
// assistant was sent last is there to read (`/__fixture/heard`). test/porting.tsx stands on it too.
import { fake } from "@effect-tavern/provider"
import { assignModel, BUILTIN_AGENTS, editWorks } from "@effect-tavern/runtime/src/agents/index.ts"
import { ModelId, ProviderId } from "@effect-tavern/runtime/src/ids.ts"
import { bunPreparePure, bunRunCodeModeEffect } from "@effect-tavern/runtime/support/sandbox.ts"
import { open as openData } from "../../server/src/data.ts"
import { app } from "../../server/src/listener.ts"
import { memoryMediaCas } from "../../server/src/media-cas.ts"
import { tavern } from "../../server/src/tavern.ts"

interface Reply {
  readonly text: string
  readonly reasoning?: string
  readonly toolCalls?: readonly { readonly name: string; readonly input: unknown; readonly id: string }[]
}
export interface Script {
  /** The storyteller's requests are turned down with this status from here on. */
  readonly refuse?: number
  readonly replies?: readonly Reply[]
}
const REASONS: Record<number, string> = { 400: "context length exceeded", 401: "invalid api key" }

const spoken = ({ text, reasoning, toolCalls = [] }: Reply): Response => {
  const chunk = (delta: object, finish_reason: string | null = null) =>
    `data: ${JSON.stringify({ id: "reply", object: "chat.completion.chunk", created: 0, model: "ferryman", choices: [{ index: 0, delta, finish_reason }] })}\n\n`
  const calls = toolCalls.map(({ name, input, id }, index) => ({
    index,
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(input) },
  }))
  return new Response(
    [
      ...(reasoning ? [chunk({ role: "assistant", reasoning_content: reasoning })] : []),
      ...(text ? [chunk({ role: "assistant", content: text })] : []),
      ...(calls.length ? [chunk({ role: "assistant", tool_calls: calls })] : []),
      chunk({}, calls.length ? "tool_calls" : "stop"),
      "data: [DONE]\n\n",
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  )
}

export const companionHost = () => {
  const data = openData(":memory:")
  const media = memoryMediaCas()
  const replies: Reply[] = []
  let refuse = 400
  let heard: unknown = null
  const relay = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (req) => {
      const { tools = [], messages } = (await req.json()) as {
        tools?: { function: { name: string } }[]
        messages: unknown
      }
      if (tools.some((tool) => tool.function.name === "ask_user")) {
        heard = messages
        return spoken(replies.shift() ?? { text: "好了。" })
      }
      return Response.json({ error: { message: REASONS[refuse] } }, { status: refuse })
    },
  })
  const { lib, handler } = tavern({
    data,
    model: () =>
      fake(() => {
        throw new Error("every request of this fixture goes to its relay")
      }),
    preparePure: bunPreparePure,
    runCodeModeEffect: bunRunCodeModeEffect,
    media,
  })
  const relayed = { provider: ProviderId.make("relay"), model: ModelId.make("ferryman") }
  lib.providers.put({
    id: relayed.provider,
    name: "Relay",
    enabled: true,
    defaultFormat: "openai-compatible",
    endpoints: { "openai-compatible": { url: relay.url.origin } },
    secret: lib.secrets.add({ name: "relay", value: "mock-relay-key" }).id,
    models: [{ id: relayed.model }],
  })
  for (const definition of BUILTIN_AGENTS)
    lib.agents.set(definition.id, editWorks({ definition, delta: {} }, assignModel(relayed)))
  return {
    api: app(handler, { bind: "127.0.0.1", hosts: [], lang: "en" }),
    media,
    routes: {
      "/__fixture/heard": () => Response.json(heard),
      "/__fixture/script": async (req: Request) => {
        const script = (await req.json()) as Script
        refuse = script.refuse ?? refuse
        replies.push(...(script.replies ?? []))
        return new Response(null, { status: 204 })
      },
    },
    close: async () => {
      await relay.stop(true)
      data.close()
    },
  }
}
