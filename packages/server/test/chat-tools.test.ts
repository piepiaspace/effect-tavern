// A conversation's tools end to end on the SQLite store (runtime support/chat-tools.ts; the runtime runs the same in
// memory): the blobs a node names written in the same batch as the node, each with its tool_ref edge, paged back by
// hash; the calls filed with their nodes. A chat row opened empty here stands in for the host's opening, which writes
// the row with the first node the session writes.
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll } from "vite-plus/test"
import { normalizeChatSettings } from "@effect-tavern/runtime/src/chat.ts"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { ChatCall } from "@effect-tavern/runtime/src/session.ts"
import { chatToolScenarios } from "@effect-tavern/runtime/support/chat-tools.ts"
import { open } from "../src/data.ts"

const dir = mkdtempSync(join(tmpdir(), "tavern-chat-tools-"))
const file = join(dir, "tavern.db")
const data = open(file, { lock: false })
const raw = new Database(file)
afterAll(() => {
  raw.close()
  data.close()
  rmSync(dir, { recursive: true, force: true })
})

chatToolScenarios("on SQLite", (settings) => {
  const { id } = raw
    .query(
      `insert into story (kind, card, updated, chat, head, next, turns) values ('chat', null, ?, ?, null, 0, 0) returning id`,
    )
    .get(Date.now(), JSON.stringify(normalizeChatSettings(settings))) as { id: number }
  const story = StoryId.make(id)
  const store = data.chatStore(story)
  const calls = () =>
    (Object.values(data.calls(story).list()).flat() as readonly unknown[]).filter(
      (c): c is ChatCall => (c as { phase?: unknown }).phase === "chat",
    )
  return {
    store: {
      ...store,
      readBlobs: (hashes) => {
        // every blob a node names is in the blob table with its edge, written with the node
        const edges = raw
          .query("select count(*) as n from tool_ref where story=? and hash in (select value from json_each(?))")
          .get(id, JSON.stringify(hashes)) as { n: number }
        const found = store.readBlobs(hashes)
        if (edges.n < found.size) throw new Error("a blob read back without its tool_ref edge")
        return found
      },
    },
    calls,
  }
})
