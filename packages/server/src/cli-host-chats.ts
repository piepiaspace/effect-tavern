// The terminal's free chats over the tavern's API (#352, serve-chats.ts), the same routes a client and the SDK take: the
// JSON group through the typed client, the streams (open, command, attach) and the files (export) raw. A stream's
// frames reach `emit` as they come (runtime chat-protocol.ts `ChatFrame`); `answers` says the reader answers the
// run's questions (a person at a terminal), else none is ever asked of it.
import type { ChatPatched, ChatPatchPayload, ChatView } from "@effect-tavern/runtime/src/api-chats.ts"
import type {
  ChatWireAnswer,
  ChatFrame,
  ChatOpen,
  ChatStopped,
  ChatWireCommand,
} from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { NodeId, RunId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { ChatRow, Hit } from "@effect-tavern/runtime/src/library.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse.ts"
import type { TavernApi } from "@effect-tavern/runtime/src/api.ts"
import type { Effect } from "effect"
import type { HttpApiClient } from "effect/http-api"

export interface ChatsHost {
  list(): Promise<readonly ChatRow[]>
  search(q: string): Promise<readonly Hit[]>
  get(id: StoryId): Promise<ChatView>
  /** A conversation opened by its first line (`POST /chats`): its frames, `created` naming it. */
  open(open: ChatOpen, answers: boolean, emit: (frame: ChatFrame) => void): Promise<void>
  /** Any command (`POST /chats/:id/commands`): a run's frames, or the one change a write asking no model makes. */
  command(id: StoryId, command: ChatWireCommand, answers: boolean, emit: (frame: ChatFrame) => void): Promise<void>
  /** The run in flight, from its snapshot on; nothing when idle. */
  attach(id: StoryId, answers: boolean, emit: (frame: ChatFrame) => void): Promise<void>
  stop(id: StoryId, runId?: RunId): Promise<ChatStopped>
  answer(id: StoryId, answer: ChatWireAnswer): Promise<{ readonly answered: boolean }>
  patch(id: StoryId, patch: ChatPatchPayload): Promise<ChatPatched>
  /** The idle ones among `ids` gone; the list as it stands after. */
  remove(ids: readonly StoryId[]): Promise<readonly ChatRow[]>
  export(id: StoryId, format: "md" | "json"): Promise<string>
  calls(id: StoryId, node: NodeId): Promise<readonly ChatCall[]>
}

type Api = HttpApiClient.ForApi<typeof TavernApi>

export const chatsHost = ({
  api,
  run,
  raw,
}: {
  api: Api
  run: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>
  /** A raw request answered, a refusal thrown as the tavern said it (cli-host.ts `answered`). */
  raw: (path: string, method?: string, body?: unknown) => Promise<Response>
}): ChatsHost => {
  const frames = async (response: Response, emit: (frame: ChatFrame) => void) => {
    if (response.status === 204 || !response.body) return
    await readTurnEvents<ChatFrame>(response.body, emit)
  }
  const q = (answers: boolean) => (answers ? "?answers=1" : "")
  return {
    list: () => run(api.chats.list()),
    search: (text) => run(api.chats.search({ query: { q: text } })),
    get: (id) => run(api.chats.get({ params: { id: String(id) } })),
    open: async (open, answers, emit) => frames(await raw(`/chats${q(answers)}`, "POST", open), emit),
    command: async (id, command, answers, emit) =>
      frames(await raw(`/chats/${id}/commands${q(answers)}`, "POST", command), emit),
    attach: async (id, answers, emit) => frames(await raw(`/chats/${id}/run${q(answers)}`), emit),
    stop: (id, runId) =>
      run(api.chats.stop({ params: { id: String(id) }, payload: runId === undefined ? {} : { runId } })),
    answer: (id, answer) => run(api.chats.answer({ params: { id: String(id) }, payload: answer })),
    patch: (id, patch) => run(api.chats.patch({ params: { id: String(id) }, payload: patch })),
    remove: (ids) => run(api.chats.deleteMany({ payload: { ids } })),
    export: async (id, format) => (await raw(`/chats/${id}/export.${format}`)).text(),
    calls: (id, node) => run(api.chats.calls({ params: { id: String(id), node: String(node) } })),
  }
}
