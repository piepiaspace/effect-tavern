import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import type { ApiRoute, RoutePayload, RouteQuery, RouteSuccess } from "@effect-tavern/runtime/src/api.ts"
import type { Persona } from "@effect-tavern/runtime/src/library.ts"
import { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { request, req } from "../src/route.ts"
import { registry, stories } from "../src/store.ts"

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const is = <_T extends true>(): void => {}

// The contract's types reach the client by route.
is<Equal<RouteSuccess<"GET /personas">, readonly Persona[]>>()
is<Equal<RouteSuccess<"POST /stop">, { stopped: "withdrawn" | "halted" | null }>>()
is<Equal<RoutePayload<"POST /stop">, never>>()
is<Equal<RouteQuery<"GET /personas">, never>>()
is<Equal<RouteQuery<"GET /nodes/:id/note">, { readonly key: string }>>()
is<Equal<RoutePayload<"POST /depots">, { readonly location: string }>>()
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
]

const seen: [string, RequestInit | undefined][] = []
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  seen.push([typeof input === "string" ? input : input instanceof URL ? input.href : input.url, init])
  return Response.json({ ok: true })
}) as typeof fetch

test("a route call fills its params and query, sends its body, and names the story", async () => {
  registry.set(stories, { current: StoryId.make(3), stories: [] })
  seen.length = 0
  await req("GET /nodes/:id/note", { params: { id: 9 }, query: { key: "a b/c" } })
  await req("PUT /personas/:id", { params: { id: "p/1" }, payload: { name: "Ann", text: "hi" } })
  await req("POST /stop")
  await req("GET /stories/search", { query: {} })
  assert.deepEqual(
    seen.map(([url, init]) => [
      init?.method ?? "GET",
      url,
      init?.body,
      new Headers(init?.headers).get("x-tavern-story"),
    ]),
    [
      ["GET", "/api/nodes/9/note?key=a%20b%2Fc", undefined, "3"],
      ["PUT", "/api/personas/p%2F1", JSON.stringify({ name: "Ann", text: "hi" }), "3"],
      ["POST", "/api/stop", undefined, "3"],
      ["GET", "/api/stories/search", undefined, "3"],
    ],
  )
})

test("the refusals above are type-level only", () => assert.equal(typeof refused, "function"))

test("a route call can name another story than the open one", async () => {
  registry.set(stories, { current: StoryId.make(3), stories: [] })
  seen.length = 0
  await request("GET /nodes", { story: StoryId.make(5) })
  assert.equal(new Headers(seen[0]?.[1]?.headers).get("x-tavern-story"), "5")
})
