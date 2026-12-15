// A JSON call to the server by its route in `TavernApi` (`"PUT /providers/:id"`): the route, its params, query, body
// and answer are the contract's types, read with `import type` only, so no Effect runtime comes into the page. Routes
// outside the contract (the action stream `POST /`, `GET /turn`, raw text uploads, exports) go through `callStory`.
import type {
  ApiRoute,
  RouteParamName,
  RoutePayload,
  RouteQuery,
  RouteSuccess,
} from "@effect-tavern/runtime/src/api.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { responseValue } from "./response.ts"
import { registry, stories } from "./store.ts"

/** Names the story a request is about (`x-tavern-story`): the open one unless `id` says otherwise. */
export const callStory = (
  url: string,
  init: RequestInit = {},
  id = registry.get(stories)?.current,
): Promise<Response> => {
  if (id == null) return fetch(url, init)
  const headers = new Headers(init.headers)
  headers.set("x-tavern-story", String(id))
  return fetch(url, { ...init, headers })
}

type Part<K extends string, V> = [V] extends [never] ? unknown : { readonly [k in K]: V }
type Params<R extends ApiRoute> = [RouteParamName<R>] extends [never]
  ? never
  : { readonly [K in RouteParamName<R>]: string | number }
type Parts<R extends ApiRoute> = Part<"params", Params<R>> &
  Part<"query", RouteQuery<R>> &
  Part<"payload", RoutePayload<R>> & {
    readonly signal?: AbortSignal
    readonly keepalive?: boolean
    /** Another story than the open one. */
    readonly story?: StoryId
  }
type Args<R extends ApiRoute> = object extends Parts<R> ? [parts?: Parts<R>] : [parts: Parts<R>]
type Loose = {
  readonly params?: Readonly<Record<string, string | number>>
  readonly query?: Readonly<Record<string, string | undefined>>
  readonly payload?: unknown
  readonly signal?: AbortSignal
  readonly keepalive?: boolean
  readonly story?: StoryId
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
  const init: RequestInit = {
    ...(method !== "GET" && { method }),
    ...(p.payload !== undefined && { body: JSON.stringify(p.payload) }),
    ...(p.signal && { signal: p.signal }),
    ...(p.keepalive && { keepalive: true }),
  }
  return callStory(url, init, p.story ?? registry.get(stories)?.current)
}

/** The route's answer, decoded; a non-2xx answer throws the server's reason. */
export const req = async <R extends ApiRoute>(route: R, ...args: Args<R>): Promise<RouteSuccess<R>> =>
  responseValue<RouteSuccess<R>>(await request(route, ...args))
