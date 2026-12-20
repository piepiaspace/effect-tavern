// The way a route of the shared HTTP contract is declared (api.ts `TavernApi` and the groups beside it, api-chats.ts):
// one helper a method, a path whose `:name` segments are its params, a success schema and the query, headers and payload
// it takes, each a schema that decodes to its own wire form (the browser sends and reads values as they are).
import { Schema } from "effect"
import { HttpApiEndpoint } from "effect/http-api"

/** Zero-overhead type carrier for complex domain responses already validated by the library. */
export const ok = <T>() => Schema.declare<T>((_u): _u is T => true)

export type PathParamNames<P extends string> = P extends `${string}/:${infer Param}/${infer Rest}`
  ? Param | PathParamNames<`/${Rest}`>
  : P extends `${string}/:${infer Param}`
    ? Param
    : never

export type PathParams<P extends string> = [PathParamNames<P>] extends [never]
  ? never
  : { readonly [K in PathParamNames<P>]: typeof Schema.String }

export const pathParams = (path: string) => {
  const names = [...path.matchAll(/\/:([^/]+)/g)].map((m) => m[1])
  return names.length ? Object.fromEntries(names.map((k) => [k, Schema.String])) : undefined
}

/** The browser sends and reads a route's values as they are (no encoder: client route.ts), so each schema here decodes
 *  to its own wire form: an id's brand is erased on the wire, a transformation is not; a query value is a string. */
type AsSent<S> = S extends Schema.Top ? (S["Type"] extends S["Encoded"] ? unknown : never) : unknown
type QueryAsSent<Q> = Q extends Schema.Struct.Fields ? StringValued<Schema.Struct<Q>> : StringValued<Q>
type StringValued<S> = S extends Schema.Top
  ? S["Type"] extends S["Encoded"] & { readonly [k: string]: string | undefined }
    ? unknown
    : never
  : unknown

export const route =
  <M extends "GET" | "POST" | "PUT" | "PATCH" | "DELETE">(method: M) =>
  <
    const Id extends string,
    const Path extends `/${string}`,
    Success extends Schema.Top,
    Query extends HttpApiEndpoint.QueryConstraint = never,
    Payload extends HttpApiEndpoint.PayloadConstraint<M> = never,
    Headers extends HttpApiEndpoint.HeadersConstraint = never,
  >(
    id: Id,
    path: Path,
    success: Success & AsSent<Success>,
    opts?: {
      readonly query?: Query & QueryAsSent<Query>
      readonly headers?: Headers
      readonly payload?: Payload & AsSent<Payload>
    },
  ) => {
    const params = pathParams(path)
    return HttpApiEndpoint.make(method)<Id, Path, PathParams<Path>, Query, Payload, Headers, Success>(id, path, {
      disableCodecs: true,
      ...(params && { params }),
      ...opts,
      success,
    } as never)
  }

export const get = route("GET")
export const post = route("POST")
export const put = route("PUT")
export const patch = route("PATCH")
export const del = route("DELETE")

/** A body of exactly these fields: one it does not name is refused, not dropped (the endpoint decodes with the
 *  default options, which drop excess keys silently). */
export const strictStruct = <F extends Schema.Struct.Fields>(fields: F) => {
  const keys = new Set(Object.keys(fields))
  return Schema.Record(Schema.String, Schema.Unknown)
    .check(
      Schema.makeFilter((body: { readonly [k: string]: unknown }) => {
        const extra = Object.keys(body).filter((k) => !keys.has(k))
        return extra.length === 0 || `unknown field ${extra.join(", ")}`
      }),
    )
    .pipe(Schema.decodeTo(Schema.Struct(fields)))
}
