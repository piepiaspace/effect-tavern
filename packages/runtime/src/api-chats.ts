// The free chats' JSON routes in the shared HTTP contract (api.ts `TavernApi`, #352): the list and its search, one
// conversation read whole, its own metadata and Run settings patched, its title asked of a model, removed one or many,
// a question of its run answered, its run stopped, a node's model requests for the Inspector, and a chat opened on a
// failed call, a story's or another chat's. What streams (opening a chat by its first line, a command, attaching to the run) and what is a
// file (a kept blob, an export) sits beside the contract on native routes (server serve-chats.ts).
import { Schema } from "effect"
import { HttpApiGroup } from "effect/http-api"
import { del, get, ok, patch, post, strictStruct } from "./api-route.ts"
import { ChatSettingsPatch, type ChatTurn } from "./chat.ts"
import { ChatWireAnswer, ChatStop, type ChatStopped, type ChatTimeline } from "./chat-protocol.ts"
import { StoryId } from "./ids.ts"
import type { ChatRow, Hit } from "./library.ts"
import { Revision } from "./revision.ts"
import type { ChatCall } from "./session.ts"

/** A conversation as its reader opens it (`GET /chats/:id`): its row and its timeline. */
export interface ChatView extends ChatTimeline {
  readonly chat: ChatRow
}

/** A chat's own metadata and Run settings (`PATCH /chats/:id`), exactly these fields: a title (blank or null: none), the
 *  star, the settings a setting at a time (chat.ts `ChatSettingsPatch`), decided on `expectedRevision` when given.
 *  The incident grant is none of them, so a body naming it is refused. */
export const ChatPatchPayload = strictStruct({
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  starred: Schema.optionalKey(Schema.Boolean),
  settings: Schema.optionalKey(strictStruct(ChatSettingsPatch.fields)),
  expectedRevision: Schema.optionalKey(Revision),
})
export type ChatPatchPayload = typeof ChatPatchPayload.Type

/** A title asked of the secondary model (`POST /chats/:id/title`). `auto`: only for a chat with none, joining the one
 *  the host is already asking for; otherwise the title is made again over the one there. */
export const ChatTitlePayload = strictStruct({ auto: Schema.optionalKey(Schema.Boolean) })
export type ChatTitlePayload = typeof ChatTitlePayload.Type
/** The title it left the chat with; null when none could be made, and the chat keeps what it had. */
export interface ChatTitled {
  readonly title: string | null
}

/** A patch's answer: the row as it stands and the revision the conversation stands at. */
export interface ChatPatched {
  readonly chat: ChatRow
  readonly revision: Revision
}

export interface ChatAttachmentRemovedResult {
  readonly ok: true
  readonly node: ChatTurn
  readonly revision: Revision
}

export const ChatIdsPayload = Schema.Struct({ ids: Schema.Array(StoryId) })

export const ChatsGroup = HttpApiGroup.make("chats")
  .add(get("list", "/chats", ok<readonly ChatRow[]>()))
  .add(get("search", "/chats/search", ok<readonly Hit[]>(), { query: { q: Schema.optionalKey(Schema.String) } }))
  .add(del("deleteMany", "/chats", ok<readonly ChatRow[]>(), { payload: ChatIdsPayload }))
  .add(get("get", "/chats/:id", ok<ChatView>()))
  .add(patch("patch", "/chats/:id", ok<ChatPatched>(), { payload: ChatPatchPayload }))
  .add(post("title", "/chats/:id/title", ok<ChatTitled>(), { payload: ChatTitlePayload }))
  .add(del("remove", "/chats/:id", ok<readonly ChatRow[]>()))
  .add(post("stop", "/chats/:id/stop", ok<ChatStopped>(), { payload: ChatStop }))
  .add(post("answer", "/chats/:id/answers", ok<{ answered: boolean }>(), { payload: ChatWireAnswer }))
  .add(get("calls", "/chats/:id/nodes/:node/calls", ok<readonly ChatCall[]>()))
  .add(post("incident", "/stories/:id/nodes/:node/incident", ok<{ chat: ChatRow }>()))
  .add(post("chatIncident", "/chats/:id/nodes/:node/incident", ok<{ chat: ChatRow }>()))
  .add(del("removeAttachment", "/chats/:id/nodes/:node/attachments/:hash", ok<ChatAttachmentRemovedResult>()))
