// Attachment CAS (v45 -> v46), on-demand reads, single-attachment stripping with immediate blob GC, and storage reclaim.
import assert from "node:assert/strict"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { fake } from "@effect-tavern/provider"
import { MAX_HISTORY_ATTACHMENT_BYTES } from "@effect-tavern/runtime/src/prompt-input.ts"
import { hashUtf8 } from "@effect-tavern/runtime/src/storage.ts"
import { test } from "vite-plus/test"
import { open } from "../src/data.ts"
import { library } from "../src/library.ts"
import { handle } from "../src/serve.ts"
import { latest } from "../src/sqlite-schema.ts"
import { withTempDir } from "./helpers.ts"

const CARD = {
  id: "harbor",
  title: "Harbor",
  fiction: [{ id: "dock", text: "Fog over the dock." }],
  greetings: [{ text: "The ferry waits." }],
  lore: [],
  guard: [],
}

const json = (url: string, init?: RequestInit) => new Request(`http://tavern.local${url}`, init)

test("v45 -> v46 migrates inline attachments to blob + attachment_ref and rewrites node & story summaries", () =>
  withTempDir("tavern-v46-", (dir) => {
    const file = join(dir, "lib.db")
    open(file).close()
    const db = new Database(file)
    // Simulate a v45 database with an inline attachment on a chat node and its story summary.
    db.exec("drop table if exists attachment_ref; pragma user_version = 45;")
    const body = "Legacy inline body " + "甲".repeat(500)
    const input = { text: "hello", attachments: [{ name: "legacy.txt", mediaType: "text/plain", text: body }] }
    const node = { id: 0, parent: null, input, status: "generated", steps: [{ parts: [{ type: "text", text: "ok" }] }] }
    db.query(
      "insert into story (id, kind, card, updated, chat, head, next, turns, last_input, first_input) values (1, 'chat', null, 1, '{}', 0, 1, 1, ?, ?)",
    ).run(JSON.stringify(input), JSON.stringify(input))
    db.query("insert into node (story, id, parent, json) values (1, 0, null, ?)").run(JSON.stringify(node))
    db.close()

    const reopened = open(file)
    try {
      const check = new Database(file)
      assert.equal(check.query("pragma user_version").values()[0][0], latest)
      const expectedHash = hashUtf8(body)
      const blobRow = check.query("select body, byte_len from blob where hash = ?").get(expectedHash) as {
        body: string
        byte_len: number
      } | null
      assert.equal(blobRow?.body, body)
      const refRow = check.query("select story, node, hash from attachment_ref where story = 1 and node = 0").get() as {
        story: number
        node: number
        hash: string
      } | null
      assert.equal(refRow?.hash, expectedHash)
      const migratedNode = JSON.parse(
        (check.query("select json from node where story = 1 and id = 0").get() as { json: string }).json,
      )
      assert.equal(migratedNode.input.attachments[0].text, undefined)
      assert.equal(migratedNode.input.attachments[0].hash, expectedHash)
      assert.equal(migratedNode.input.attachments[0].preview, body.slice(0, 160))
      const migratedSummary = JSON.parse(
        (check.query("select last_input from story where id = 1").get() as { last_input: string }).last_input,
      )
      assert.equal(migratedSummary.attachments[0].text, undefined)
      assert.equal(migratedSummary.attachments[0].hash, expectedHash)
      check.close()
    } finally {
      reopened.close()
    }
  }))

test("attachments externalize to CAS on write, serve by hash with isolation, strip with immediate blob GC, and reclaim old storage", () =>
  withTempDir("tavern-att-cas-", async (dir) => {
    const file = join(dir, "lib.db")
    const data = open(file)
    const lib = library({ data, model: () => fake(() => ({ text: "Received." })) })
    const api = handle(lib)
    try {
      // Install card and create a story
      await api(json("/cards", { method: "POST", body: JSON.stringify(CARD) }))
      const createdStory = (await (
        await api(json("/stories", { method: "POST", body: JSON.stringify({ card: "harbor" }) }))
      ).json()) as {
        current: number
      }
      const storyId = createdStory.current
      const storyBody = "Story reference attachment: " + "雨".repeat(400)
      const storyHash = hashUtf8(storyBody)
      const turnRes = await api(
        json("/", {
          method: "POST",
          headers: { "x-tavern-story": String(storyId), "content-type": "application/json" },
          body: JSON.stringify({
            kind: "advance",
            input: {
              text: "Read this",
              attachments: [{ name: "notes.md", mediaType: "text/markdown", text: storyBody }],
            },
          }),
        }),
      )
      assert.equal(turnRes.status, 200)
      await turnRes.text()

      // Stored node has CAS header only; GET /stories/:id/attachments/:hash returns full body.
      const timeline = (await (
        await api(json("/nodes", { headers: { "x-tavern-story": String(storyId) } }))
      ).json()) as {
        nodes: { id: number; input: { text: string; attachments?: { hash?: string; text?: string }[] } }[]
      }
      const node = timeline.nodes[0]
      assert.equal(node.input.attachments?.[0]?.hash, storyHash)
      assert.equal(node.input.attachments?.[0]?.text, undefined)
      const fetched = await api(json(`/stories/${storyId}/attachments/${storyHash}`))
      assert.equal(fetched.status, 200)
      assert.equal(await fetched.text(), storyBody)
      // Cross-story isolation: another story cannot read it.
      const otherStory = (await (
        await api(json("/stories", { method: "POST", body: JSON.stringify({ card: "harbor" }) }))
      ).json()) as {
        current: number
      }
      assert.equal((await api(json(`/stories/${otherStory.current}/attachments/${storyHash}`))).status, 404)

      // Strip the single attachment: prose survives and blob is immediately GC'd.
      const stripped = await api(
        json(`/stories/${storyId}/nodes/${node.id}/attachments/${storyHash}`, { method: "DELETE" }),
      )
      assert.equal(stripped.status, 200)
      assert.equal((await api(json(`/stories/${storyId}/attachments/${storyHash}`))).status, 404)
      const db = new Database(file)
      assert.equal(db.query("select count(*) from blob where hash = ?").values()[0][0], 0)
      assert.equal(db.query("select count(*) from attachment_ref where hash = ?").values()[0][0], 0)

      // Create a chat with a large (>64 KiB) attachment, backdate its blob by 40 days, and test GET /storage + POST /storage/reclaim.
      const bigBody = "B".repeat(MAX_HISTORY_ATTACHMENT_BYTES + 2048)
      const bigHash = hashUtf8(bigBody)
      const openChatRes = await api(
        json("/chats", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            input: {
              text: "Check big file",
              attachments: [{ name: "big.txt", mediaType: "text/plain", text: bigBody }],
            },
          }),
        }),
      )
      assert.equal(openChatRes.status, 200)
      const sseText = await openChatRes.text()
      const chatMatch = sseText.match(/"conversation":(\d+)/)
      assert.ok(chatMatch)
      const chatId = Number(chatMatch[1])
      assert.equal(await (await api(json(`/chats/${chatId}/attachments/${bigHash}`))).text(), bigBody)

      // Backdate blob created_at by 40 days
      db.query("update blob set created_at = ? where hash = ?").run(Date.now() - 40 * 86_400_000, bigHash)

      const statsBefore = (await (await api(json("/storage"))).json()) as {
        attachmentCount: number
        oldLargeAttachmentCount: number
        oldLargeAttachmentBytes: number
      }
      assert.equal(statsBefore.attachmentCount, 1)
      assert.equal(statsBefore.oldLargeAttachmentCount, 1)
      assert.ok(statsBefore.oldLargeAttachmentBytes > MAX_HISTORY_ATTACHMENT_BYTES)

      const reclaimRes = (await (
        await api(
          json("/storage/reclaim", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ stripAttachmentsOlderThanDays: 30 }),
          }),
        )
      ).json()) as {
        strippedAttachments: number
        removedBlobs: number
        stats: { attachmentCount: number; oldLargeAttachmentCount: number }
      }
      assert.equal(reclaimRes.strippedAttachments, 1)
      assert.ok(reclaimRes.removedBlobs >= 1)
      assert.equal(reclaimRes.stats.attachmentCount, 0)
      assert.equal(reclaimRes.stats.oldLargeAttachmentCount, 0)
      assert.equal((await api(json(`/chats/${chatId}/attachments/${bigHash}`))).status, 404)
      db.close()
    } finally {
      data.close()
    }
  }))
