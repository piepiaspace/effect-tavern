// A JSON call to the server by its route in `TavernApi` (`"PUT /providers/:id"`): the route, its params, query, body
// and answer are the contract's types, read with `import type` only, so neither `TavernApi` nor a schema comes into
// the page; values go out as they are (api.ts `route` admits only schemas whose values are their wire form). Routes
// outside the contract (the action stream `POST /`, `GET /turn`, raw text uploads, exports) go through `callStory`.
import type {
  ApiRoute,
  RouteParamName,
  RoutePayload,
  RouteQuery,
  RouteSuccess,
  StoryRoute,
} from "@effect-tavern/runtime/src/api.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { responseValue } from "./response.ts"
import { registry } from "./atom.ts"
import { stories } from "./library.ts"

/** Names the story a request is about (`x-tavern-story`): the open one unless `id` says otherwise; none, no header. */
export const callStory = (
  url: string,
  init: RequestInit = {},
  id: StoryId | null | undefined = registry.get(stories)?.current,
): Promise<Response> => {
  if (id == null) return fetch(url, init)
  const headers = new Headers(init.headers)
  headers.set("x-tavern-story", String(id))
  return fetch(url, { ...init, headers })
}

/** The routes that declare `x-tavern-story`: a key the contract lacks, or one it has and this leaves out, is an
 *  error here. */
const storyRoutes: Record<StoryRoute, true> = {
  "GET /stories": true,
  "POST /stories": true,
  "DELETE /stories": true,
  "PUT /stories/:id": true,
  "DELETE /stories/:id": true,
  "GET /card": true,
  "GET /context": true,
  "GET /nodes": true,
  "DELETE /nodes/:id": true,
  "GET /nodes/:id/detail": true,
  "GET /nodes/:id/trace": true,
  "GET /nodes/:id/note": true,
  "POST /nodes/:id/dream": true,
  "POST /stop": true,
  "POST /preview-act": true,
}
const namesStory = (route: ApiRoute): route is StoryRoute => Object.hasOwn(storyRoutes, route)

/** A browser's ceiling on keepalive bodies is 64 KiB, all such requests together. */
const KEEPALIVE = 60_000

/** A part the route takes; optional when every field of it is. */
type Part<K extends string, V> = [V] extends [never]
  ? unknown
  : Record<never, never> extends V
    ? { readonly [k in K]?: V }
    : { readonly [k in K]: V }
type Params<R extends ApiRoute> = [RouteParamName<R>] extends [never]
  ? never
  : { readonly [K in RouteParamName<R>]: string | number }
type Parts<R extends ApiRoute> = Part<"params", Params<R>> &
  Part<"query", RouteQuery<R>> &
  Part<"payload", RoutePayload<R>> &
  /** Another story than the open one; null sends none. */
  (R extends StoryRoute ? { readonly story?: StoryId | null } : unknown) & {
    readonly signal?: AbortSignal
    /** Outlive the page (a save on the way out), where the body is small enough to be allowed to. */
    readonly keepalive?: boolean
  }
type Args<R extends ApiRoute> = Record<never, never> extends Parts<R> ? [parts?: Parts<R>] : [parts: Parts<R>]
type Loose = {
  readonly params?: Readonly<Record<string, string | number>>
  readonly query?: Readonly<Record<string, string | undefined>>
  readonly payload?: unknown
  readonly story?: StoryId | null
  readonly signal?: AbortSignal
  readonly keepalive?: boolean
}

/** The route's answer as it comes, for a caller that reads a refusal itself. */
export const request = <R extends ApiRoute>(route: R, ...[parts]: Args<R>): Promise<Response> => {
  const p: Loose = parts ?? {}
  const space = route.indexOf(" ")
  const method = route.slice(0, space)
  let url = `/api${route.slice(space + 1).replace(/:([^/]+)/g, (_, k: string) => encodeURIComponent(String(p.params?.[k])))}`
  const query = Object.entries(p.query ?? {}).flatMap(([k, v]) =>
    v === undefined ? [] : [`${encodeURIComponent(k)}=${encodeURIComponent(v)}`],
  )
  if (query.length) url += `?${query.join("&")}`
  const body = p.payload === undefined ? undefined : JSON.stringify(p.payload)
  const init: RequestInit = {
    ...(method !== "GET" && { method }),
    ...(body !== undefined && { body, headers: { "content-type": "application/json" } }),
    ...(p.signal && { signal: p.signal }),
    ...(p.keepalive && body !== undefined && new Blob([body]).size < KEEPALIVE && { keepalive: true }),
  }
  if (!namesStory(route)) return fetch(url, init)
  return p.story === undefined ? callStory(url, init) : callStory(url, init, p.story)
}

/** The route's answer, decoded; a non-2xx answer throws the server's reason. */
export const req = async <R extends ApiRoute>(route: R, ...args: Args<R>): Promise<RouteSuccess<R>> =>
  responseValue<RouteSuccess<R>>(await request(route, ...args))
