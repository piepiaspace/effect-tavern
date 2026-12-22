// Card files over the wire, raw beside the API contract (runtime api.ts): an upload (`POST /cards`: a card's text, or a
// .zip bundle, told apart by its first bytes, never by a name or a header) and a download (`GET /cards/:id/export`:
// the card as it stands, a .zip when it carries files of its own, else its YAML; `/export.yaml` the text alone, what
// a terminal reads).
import { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { cardDisposition } from "./export.ts"
import type { Library } from "./library.ts"
import { bytesSource } from "./read-source-https.ts"

type ReplyResponse = (
  run: () => HttpServerResponse.HttpServerResponse | Promise<HttpServerResponse.HttpServerResponse>,
  status?: number,
) => Effect.Effect<HttpServerResponse.HttpServerResponse>

const encoder = new TextEncoder()

export const cardFileRoutes = (
  lib: Library,
  replyResponse: ReplyResponse,
  cardId: (raw: string) => CardId,
  takeBody?: (request: HttpServerRequest.HttpServerRequest) => Uint8Array | undefined,
) => [
  HttpRouter.route("POST", "/cards", (request: HttpServerRequest.HttpServerRequest) =>
    Effect.gen(function* () {
      const url = new URL(request.url, "http://tavern")
      if (url.search && url.search !== "?replace=1")
        return HttpServerResponse.jsonUnsafe({ code: "not-found", message: "not found" }, { status: 404 })
      let bytes = takeBody?.(request)
      if (!bytes) {
        const buf = yield* request.arrayBuffer.pipe(Effect.orElseSucceed(() => new ArrayBuffer(0)))
        bytes = new Uint8Array(buf)
      }
      const replace = url.search === "?replace=1"
      return yield* replyResponse(async () =>
        HttpServerResponse.jsonUnsafe(
          await lib.cards.installFromWithList(bytesSource(bytes, "card.yaml"), { via: "file" }, { replace }),
        ),
      )
    }),
  ),
  HttpRouter.route("GET", "/cards/:id/export.yaml", () =>
    Effect.gen(function* () {
      const { params } = yield* HttpRouter.RouteContext
      return yield* replyResponse(() => {
        const exported = lib.cards.file(cardId(params["id"] ?? ""))
        const bytes = encoder.encode(exported.text)
        return HttpServerResponse.uint8Array(bytes, {
          headers: {
            "content-length": String(bytes.byteLength),
            "content-type": "application/yaml; charset=utf-8",
            "content-disposition": cardDisposition(exported.card),
          },
        })
      }, 404)
    }),
  ),
  HttpRouter.route("GET", "/cards/:id/export", () =>
    Effect.gen(function* () {
      const { params } = yield* HttpRouter.RouteContext
      return yield* replyResponse(async () => {
        const { card, text, zip } = await lib.cards.exportFile(cardId(params["id"] ?? ""))
        const bytes = zip ?? encoder.encode(text)
        return HttpServerResponse.uint8Array(bytes, {
          headers: {
            "content-length": String(bytes.byteLength),
            "content-type": zip ? "application/zip" : "application/yaml; charset=utf-8",
            "content-disposition": cardDisposition(card, zip ? "zip" : "yaml"),
          },
        })
      }, 404)
    }),
  ),
]
