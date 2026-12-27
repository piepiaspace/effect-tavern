import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { ApiRoute, RoutePayload, RouteQuery, RouteSuccess } from "@effect-tavern/runtime/src/api.ts"
import type { AgentDelta } from "@effect-tavern/runtime/src/agents/index.ts"
import type { Call } from "@effect-tavern/runtime/src/session.ts"
import type { Persona } from "@effect-tavern/runtime/src/library.ts"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { request, req } from "../src/route.ts"
import { registry } from "../src/atom.ts"
import { stories } from "../src/library.ts"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const is = <_T extends true>(): void => {}

// The contract's types reach the client by route.
is<Equal<RouteSuccess<"GET /personas">, readonly Persona[]>>()
is<Equal<RouteSuccess<"POST /stop">, { stopped: "withdrawn" | "halted" | null }>>()
is<Equal<RouteSuccess<"GET /nodes/:id/trace">, readonly Call[]>>()
is<Equal<RoutePayload<"POST /stop">, never>>()
is<Equal<RouteQuery<"GET /personas">, never>>()
is<Equal<RouteQuery<"GET /nodes/:id/note">, { readonly key: string }>>()
is<Equal<RoutePayload<"POST /depots">, { readonly location: string }>>()
is<Equal<RoutePayload<"PUT /agents/:id">["delta"], AgentDelta>>()
// A call the contract does not allow does not compile; these are never sent.
const refused = (): unknown[] => [
  // @ts-expect-error a route the contract does not have
  "GET /personaz" satisfies ApiRoute,
  // @ts-expect-error a real path under the wrong method
  "POST /personas/:id" satisfies ApiRoute,
  // @ts-expect-error a body the route does not take
  req("POST /depots", { payload: { place: "x" } }),
  // @ts-expect-error a path param left out
  req("DELETE /personas/:id", {}),
  // @ts-expect-error a route with a body needs it
  req("POST /depots"),
  // @ts-expect-error a route that reads no story is given none
  req("GET /host", { story: StoryId.make(1) }),
  // @ts-expect-error the preview's candidate card is a card
  req("POST /preview", { payload: { facet: "card", candidateCard: { id: 1 } } }),
]

const seen: [string, RequestInit | undefined][] = []
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  seen.push([typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init])
  return Response.json({ ok: true })
}) as typeof fetch
const sent = () =>
  seen.map(([url, init]) => {
    const headers = new Headers(init?.headers)
    return [init?.method ?? "GET", url, init?.body, headers.get("x-tavern-story"), headers.get("content-type")]
  })

test("a route call fills its params and query and sends its body as JSON", async () => {
  registry.set(stories, { current: StoryId.make(3), stories: [] })
  seen.length = 0
  await req("GET /nodes/:id/note", { params: { id: 9 }, query: { key: "a b/c" } })
  await req("PUT /personas/:id", { params: { id: "p/1" }, payload: { name: "Ann", text: "hi" } })
  await req("POST /stop")
  await req("GET /stories/search")
  assert.deepEqual(sent(), [
    ["GET", "/api/nodes/9/note?key=a%20b%2Fc", undefined, "3", null],
    ["PUT", "/api/personas/p%2F1", JSON.stringify({ name: "Ann", text: "hi" }), null, "application/json"],
    ["POST", "/api/stop", undefined, "3", null],
    ["GET", "/api/stories/search", undefined, null, null],
  ])
})

test("only a route that reads the story names it: the open one, another, or none", async () => {
  registry.set(stories, { current: StoryId.make(3), stories: [] })
  seen.length = 0
  await req("GET /host")
  await request("GET /nodes")
  await request("GET /nodes", { story: StoryId.make(5) })
  await request("GET /nodes", { story: null })
  assert.deepEqual(
    sent().map(([, url, , story]) => [url, story]),
    [
      ["/api/host", null],
      ["/api/nodes", "3"],
      ["/api/nodes", "5"],
      ["/api/nodes", null],
    ],
  )
})

test("a keepalive body goes out keepalive only under the browser's ceiling", async () => {
  seen.length = 0
  await request("PUT /network/proxy", { payload: "system", keepalive: true })
  await request("PUT /network/proxy", { payload: `http://${"x".repeat(60_000)}`, keepalive: true })
  await request("PUT /network/proxy", { payload: "system" })
  assert.deepEqual(
    seen.map(([, init]) => init?.keepalive),
    [true, undefined, undefined],
  )
})

test("the refusals above are type-level only", () => assert.equal(typeof refused, "function"))
