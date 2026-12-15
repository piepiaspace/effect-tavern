// Raw YAML/JSON Storybook parse route for the workshop importer (browser has no YAML parser; server uses Bun.YAML).
import { decodeStorybook } from "@effect-tavern/runtime/src/storybook.ts"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"

export const storybookParseRoute = (
  replyResponse: (
    run: () => HttpServerResponse.HttpServerResponse,
    status?: number,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse>,
) =>
  HttpRouter.route("POST", "/storybook/parse", (req: HttpServerRequest.HttpServerRequest) =>
    req.text.pipe(
      Effect.orElseSucceed(() => ""),
      Effect.flatMap((text) =>
        replyResponse(() => HttpServerResponse.jsonUnsafe({ storybook: decodeStorybook(Bun.YAML.parse(text)) }), 400),
      ),
    ),
  )
