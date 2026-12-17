// The model-name table: the vendored baseline until a pull, then the row, whichever is newer; a failed pull keeps it.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import baseline from "../src/names.json" with { type: "json" }
import { open } from "../src/data.ts"
import { names, pull } from "../src/names.ts"
import type { outbound } from "../src/proxy-host.ts"

test("a pull replaces the table on a 200, moves its time on a 304 and leaves it on an error", async () => {
  const data = open(":memory:")
  const asked: (string | null)[] = []
  const answers =
    (res: Response): typeof outbound =>
    async (_url, init) => (asked.push(new Headers(init?.headers).get("if-none-match")), res)
  try {
    assert.equal(names(data).at, baseline.at)
    const same = await pull(data, answers(new Response(null, { status: 304 })))
    assert.deepEqual(same.names, baseline.names)
    assert.ok(same.at > baseline.at)

    const body = { "acme/one": { name: "One", family: "one", cost: 1 }, "acme/unnamed": {} }
    const next = await pull(data, answers(Response.json(body, { headers: { etag: '"v2"' } })))
    assert.deepEqual(next.names, { "acme/one": { name: "One", family: "one" } })

    await assert.rejects(pull(data, answers(new Response("", { status: 500 }))), /500/)
    assert.deepEqual(names(data), next)
    assert.deepEqual(asked, [baseline.etag, baseline.etag, '"v2"'])

    // a build that ships a newer baseline than the row reads its own
    data.names.write({ etag: '"old"', at: baseline.at - 1, names: {} })
    assert.deepEqual(names(data), { at: baseline.at, names: baseline.names })
  } finally {
    data.close()
  }
})
