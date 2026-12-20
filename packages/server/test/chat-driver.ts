import assert from "node:assert/strict"
import type { FakeReply } from "@effect-tavern/provider"
import type { ChatFrame } from "@effect-tavern/runtime/src/chat-protocol.ts"

export const call = (name: string, input: unknown, id: string): FakeReply => ({
  text: "",
  toolCalls: [{ name, input, id }],
})

/** An SSE body read frame by frame as it arrives. */
export const sse = (res: Response) => {
  assert.equal(res.headers.get("content-type")?.split(";")[0], "text/event-stream")
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  const seen: ChatFrame[] = []
  const next = async (): Promise<ChatFrame | undefined> => {
    for (;;) {
      const at = buf.indexOf("\n\n")
      if (at >= 0) {
        const block = buf.slice(0, at)
        buf = buf.slice(at + 2)
        const data = block.split("\n").find((l) => l.startsWith("data: "))
        if (!data) continue // a keepalive, the end frame
        const frame = JSON.parse(data.slice(6)) as ChatFrame
        seen.push(frame)
        return frame
      }
      const { done, value } = await reader.read()
      if (done) return undefined
      buf += decoder.decode(value, { stream: true })
    }
  }
  return {
    seen,
    next,
    /** Frames up to and with the first of `kind`. */
    until: async <K extends ChatFrame["kind"]>(kind: K): Promise<Extract<ChatFrame, { kind: K }>> => {
      for (;;) {
        const f = await next()
        if (!f) assert.fail(`the stream ended before ${kind}: ${seen.map((s) => s.kind).join(" ")}`)
        if (f.kind === kind) return f as Extract<ChatFrame, { kind: K }>
      }
    },
    /** The reader goes away (a tab closed). */
    close: () => reader.cancel(),
    rest: async () => {
      while (await next());
      return seen
    },
  }
}

export const post = (url: string, body: unknown, method = "POST") =>
  fetch(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
