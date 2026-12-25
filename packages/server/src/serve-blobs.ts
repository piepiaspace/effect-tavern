// `GET /stories/:id/blobs/:hash` and `GET /chats/:id/blobs/:hash`: a body the conversation's own nodes name (a tool's
// output, a long prompt, an attachment), never another's.
import { ObjectId, type StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Schema } from "effect"
import { HttpServerResponse, type HttpServerRequest } from "effect/http"
import { ifNoneMatchMatches } from "./http-etag.ts"

export interface BlobSource {
  /** Whether the conversation names the hash; its body is not read. */
  readonly hasBlob: (id: StoryId, hash: ObjectId) => boolean
  readonly blob: (id: StoryId, hash: ObjectId) => string | undefined
}

/** The hash is the body's own, so a reader keeps it for good and asks again only whether it is still named. */
export const blobResponse = (
  request: HttpServerRequest.HttpServerRequest,
  source: BlobSource,
  id: StoryId,
  hash: string | undefined,
): HttpServerResponse.HttpServerResponse => {
  const missing = () =>
    HttpServerResponse.jsonUnsafe(
      { code: "not-found", message: `conversation ${id} names no blob ${hash}` },
      { status: 404 },
    )
  if (!Schema.is(ObjectId)(hash)) return missing()
  const etag = `"${hash}"`
  const headers = { etag, "cache-control": "private, max-age=31536000, immutable" }
  if (ifNoneMatchMatches(request.headers["if-none-match"], etag))
    return source.hasBlob(id, hash) ? HttpServerResponse.empty({ status: 304, headers }) : missing()
  const body = source.blob(id, hash)
  return body === undefined
    ? missing()
    : HttpServerResponse.text(body, { headers: { "content-type": "text/plain; charset=utf-8", ...headers } })
}
