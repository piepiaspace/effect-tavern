// The model directory: the vendored baseline until a pull, then the row, whichever is newer; a failed pull keeps it. Each
// model is one record of models.dev's listings, the same whatever order they come in.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { Names } from "@effect-tavern/provider/src/names.ts"
import baselineJson from "../src/names.json" with { type: "json" }
import { open } from "../src/data.ts"
import { clientNames, names, pull, versionOf } from "../src/names.ts"
import type { outbound } from "../src/proxy-host.ts"
import type { FetchedNames } from "../src/sqlite-names.ts"

const baseline = baselineJson as FetchedNames
const upstreamEtag = baseline.etag!.slice("api:".length)
const answer =
  (res: () => Response, asked: (string | null)[] = []): typeof outbound =>
  async (_url, init) => (asked.push(new Headers(init?.headers).get("if-none-match")), res())
/** What a pull of `body` leaves, in a library of its own. */
const pulled = async (body: unknown): Promise<Names> => {
  const data = open(":memory:")
  try {
    return (
      await pull(
        data,
        answer(() => Response.json(body)),
      )
    ).names
  } finally {
    data.close()
  }
}

test("a pull replaces the table on a 200, keeps its version on a 304 and leaves it on an error", async () => {
  const data = open(":memory:")
  const asked: (string | null)[] = []
  try {
    const baseVer = versionOf(baseline.etag)
    assert.equal(names(data).version, baseVer)
    const same = await pull(
      data,
      answer(() => new Response(null, { status: 304 }), asked),
    )
    assert.deepEqual(same, { version: baseVer, names: baseline.names })

    const body = { acme: { models: { one: { name: "One", family: "one" }, unnamed: {} } }, empty: {} }
    const next = await pull(
      data,
      answer(() => Response.json(body, { headers: { etag: 'W/"abcdef123456"' } }), asked),
    )
    assert.deepEqual(next, { version: "abcdef1", names: { "acme/one": { name: "One", family: "one" } } })

    await assert.rejects(
      pull(
        data,
        answer(() => new Response("", { status: 500 }), asked),
      ),
      /500/,
    )
    // an answer with no model in it is a listing that changed shape, not an empty directory
    await assert.rejects(
      pull(
        data,
        answer(() => Response.json({ acme: {} }), asked),
      ),
      /no models/,
    )
    assert.deepEqual(names(data), next)
    assert.deepEqual(asked, [upstreamEtag, upstreamEtag, 'W/"abcdef123456"', 'W/"abcdef123456"'])

    // a build that ships a newer baseline than the row reads its own
    data.names.write({ etag: 'api:"old"', at: baseline.at - 1, names: {} })
    assert.deepEqual(names(data), { version: baseVer, names: baseline.names })
  } finally {
    data.close()
  }
})

test("a row from the former listing is passed over however fresh, and its ETag is never sent", async () => {
  const data = open(":memory:")
  const asked: (string | null)[] = []
  try {
    for (const etag of ['W/"former"', null]) {
      data.names.write({ etag, at: baseline.at + 1e9, names: { "acme/old": { name: "Old", family: "" } } })
      assert.deepEqual(names(data).names, baseline.names)
    }
    const models = { one: { name: "One" } }
    const next = await pull(
      data,
      answer(() => Response.json({ acme: { models } }), asked),
    )
    assert.deepEqual(next, { version: "", names: { "acme/one": { name: "One", family: "" } } })
    // an answer that came without an ETag is still this listing's, and asks for no comparison
    assert.deepEqual(names(data), next)
    await pull(
      data,
      answer(() => Response.json({ acme: { models } }), asked),
    )
    assert.deepEqual(asked, [upstreamEtag, null])
  } finally {
    data.close()
  }
})

test("one record wins each key whole: the maker's, then the canonical id's, then the first by name", async () => {
  const canonical_model_id = "maker/model-1"
  const listings = {
    zeta: { models: { "model-1": { name: "Zeta's", canonical_model_id, cost: { input: 9 } } } },
    alpha: { models: { "m-1": { name: "Alpha's", canonical_model_id, tool_call: true } } },
    beta: { models: { "maker/model-1": { name: "Beta's", canonical_model_id, limit: { context: 8 } } } },
  }
  const reversed = (o: object) => Object.fromEntries(Object.entries(o).reverse())
  for (const order of [(o: object) => o, reversed]) {
    // no maker: the canonical id's listings, and of those the first provider; nothing taken from the others
    assert.deepEqual(await pulled(order(listings)), {
      "maker/model-1": { name: "Beta's", family: "", context: 8 },
    })
    const maker = {
      models: order({
        "model-1": { name: "Model 1", canonical_model_id, cost: { input: 1, output: 0 } },
        "model-latest": { name: "Model Latest", canonical_model_id, cost: { input: 2 } },
      }),
    }
    assert.deepEqual(await pulled(order({ ...listings, maker })), {
      "maker/model-1": { name: "Model 1", family: "", cost: { input: 1, output: 0 } },
      // the maker's other API name is a key of its own
      "maker/model-latest": { name: "Model Latest", family: "", cost: { input: 2 } },
    })
  }
})

test("a price is the owner's own, never a reseller's, whether or not it names the canonical model", async () => {
  const cost = { input: 3, output: 4 }
  const got = await pulled({
    relay: {
      models: {
        resold: { name: "Resold", canonical_model_id: "maker/resold", cost },
        own: { name: "Own", cost: { ...cost, cache_read: 1 } },
        odd: { name: "Odd", cost: { input: -1, output: "4" } },
      },
    },
    poe: { models: { "openai/gpt-3.5-turbo-instruct": { name: "GPT-3.5 Turbo Instruct", cost } } },
  })
  assert.deepEqual(got, {
    "maker/resold": { name: "Resold", family: "" },
    "openai/gpt-3.5-turbo-instruct": { name: "GPT-3.5 Turbo Instruct", family: "" },
    "relay/odd": { name: "Odd", family: "" },
    "relay/own": { name: "Own", family: "", cost },
  })
})

test("claims keep an explicit no and drop what is malformed; the browser's table leaves out an agent's", async () => {
  const shown = {
    name: "One",
    family: "one",
    reasoning: false,
    tools: false,
    vision: false,
    context: 1000,
    output: 100,
  }
  const table = await pulled({
    acme: {
      models: {
        one: {
          name: "One",
          family: "one",
          reasoning: false,
          tool_call: false,
          structured_output: false,
          modalities: { input: ["text"] },
          limit: { context: 1000, output: 100 },
          reasoning_options: [
            { type: "toggle" },
            { type: "budget_tokens", min: 1 },
            { type: "effort", values: ["low", 3, "high"] },
            { type: "effort", values: [] },
            { type: "other" },
            null,
          ],
          cost: { input: 1 },
        },
        two: { name: "Two", reasoning_options: [{ type: "effort" }], limit: { context: 0 } },
      },
    },
  })
  assert.deepEqual(table, {
    "acme/one": {
      ...shown,
      structuredOutput: false,
      reasoningOptions: [{ type: "toggle" }, { type: "budget_tokens" }, { type: "effort", values: ["low", "high"] }],
      cost: { input: 1 },
    },
    "acme/two": { name: "Two", family: "" },
  })
  assert.deepEqual(clientNames({ version: "v", names: table }), {
    version: "v",
    names: { "acme/one": shown, "acme/two": { name: "Two", family: "" } },
  })
})
