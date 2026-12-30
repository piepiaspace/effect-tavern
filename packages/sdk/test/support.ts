// What the SDK's tests share: the caller's sandbox made from the shipped QuickJS WebAssembly through the SDK's own
// `/sandbox`, a refusal read off a call that throws or rejects, a model answered in the test,
// and a view's frame.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { runInNewContext } from "node:vm"
import wasm from "quickjs-wasi/quickjs.wasm" with { type: "file" }
import { CapabilityError, type ModelSpec } from "@effect-tavern/sdk"
import type { FrontendFrame } from "@effect-tavern/sdk/frontend"
import { createSandbox } from "@effect-tavern/sdk/sandbox"

export const sandbox = await createSandbox(new Uint8Array(readFileSync(wasm)))

/** The `CapabilityError` a call refused with, thrown at once or rejected. */
export const refusal = async (call: Promise<unknown> | (() => unknown)) => {
  const e = await (async () => (typeof call === "function" ? call() : call))().then(
    () => assert.fail("expected a refusal"),
    (e: unknown) => e,
  )
  assert.ok(e instanceof CapabilityError, String(e))
  return e
}

export interface CapturedRequest {
  readonly stream?: boolean
  readonly tools?: readonly { readonly function: { readonly name: string } }[]
  readonly messages: readonly { readonly role: string; readonly content: unknown }[]
}

/** An outside caller's local fetch-intercepted OpenAI-compatible model spec (zero internal provider/runtime imports). */
export const localModel = (
  reply: (request: CapturedRequest) => string | { commit: object } | { call: string; input: object },
): { model: ModelSpec; requests: CapturedRequest[] } => {
  const requests: CapturedRequest[] = []
  const model: ModelSpec = {
    url: "https://example.invalid/v1",
    key: "offline",
    model: "demo",
    fetch: async (_url, init) => {
      const bodyText = typeof init?.body === "string" ? init.body : "{}"
      const request = JSON.parse(bodyText) as CapturedRequest
      requests.push(request)
      const output = reply(request)
      const message =
        typeof output === "string"
          ? { role: "assistant", content: output }
          : {
              role: "assistant",
              tool_calls: [
                {
                  ...(request.stream && { index: 0 }),
                  id: "call_" + requests.length,
                  type: "function",
                  function:
                    "commit" in output
                      ? { name: "commit", arguments: JSON.stringify(output.commit) }
                      : { name: output.call, arguments: JSON.stringify(output.input) },
                },
              ],
            }
      const choice = { index: 0, finish_reason: typeof output === "string" ? "stop" : "tool_calls" }
      if (!request.stream) {
        return Response.json({
          id: "a",
          model: "demo",
          created: 1,
          object: "chat.completion",
          choices: [{ ...choice, message }],
        })
      }
      const chunk = {
        id: "b",
        model: "demo",
        created: 2,
        object: "chat.completion.chunk",
        choices: [{ ...choice, delta: message }],
      }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    },
  }
  return { model, requests }
}

/** A page's frame: the document's scripts run in a window of their own, which hears what the host posts to it. */
export const frame = (doc: string) => {
  const listeners: Record<string, ((e: unknown) => void)[]> = {}
  const on = (type: string, fn: (e: unknown) => void) => void (listeners[type] ??= []).push(fn)
  const page: Record<string, unknown> = {
    console,
    setTimeout,
    queueMicrotask,
    addEventListener: on,
    document: { addEventListener: on },
  }
  page.window = page
  let loaded: (() => void) | undefined
  let guestPort: MessagePort | undefined
  const element: FrontendFrame = {
    contentWindow: {
      postMessage: (data, _origin, ports) => {
        if (ports?.[0]) guestPort = ports[0]
        for (const fn of listeners.message ?? []) fn({ data, ports })
      },
    },
    addEventListener: (_type, fn) => void (loaded = fn),
    removeEventListener: () => {},
  }
  const load = () => {
    const scripts = [...doc.matchAll(/<script id="__tavern_(?:prelude|author_js)__">([\s\S]*?)<\/script>/g)]
    for (const [, code] of scripts) runInNewContext(code, page)
    loaded?.()
  }
  return { element, load, port: () => guestPort }
}
