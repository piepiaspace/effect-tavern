import assert from "node:assert/strict"
import type { FakeCall, FakeReply } from "@effect-tavern/provider"
import { app, listen } from "../src/listener.ts"
import { handle } from "../src/serve.ts"
import type { Library } from "../src/library.ts"
import type { ChatFrame } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { TITLE_TASK } from "@effect-tavern/runtime/src/chat-title.ts"

/** A request for a chat's title, not for a turn of it. */
export const titling = (o: FakeCall) => o.prompt[0]?.role === "system" && o.prompt[0].content === TITLE_TASK
/** A request to observe a stretch of a chat, not for a turn of it. */
export const observing = (o: FakeCall) => o.responseFormat?.type === "json" && o.responseFormat.name === "observe"
type Script = (o: FakeCall) => FakeReply | Promise<FakeReply>
/** A script read by a chat's turns alone: its title and its record are asked for beside them and none is given. */
export const turns =
  (script: Script): Script =>
  (o) =>
    titling(o) || observing(o) ? { text: "" } : script(o)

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

/** Expose the same /api mount as tavern start so CLI and stream readers share a listener. */
export const withChatServer = async (lib: Library, read: (base: string) => Promise<void>) => {
  const bind = "127.0.0.1"
  const server = listen(app(handle(lib), { bind, hosts: [], lang: "en" }), bind, 0)
  try {
    await read(`http://${bind}:${server.port}/api`)
  } finally {
    await server.stop(true)
  }
}
