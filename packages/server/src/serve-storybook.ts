// Raw YAML/JSON Storybook parse route for the workshop importer (browser has no YAML parser; server uses Bun.YAML).
import { decodeStorybook } from "@effect-tavern/runtime/src/storybook.ts"
import { Effect } from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { InvalidRequest } from "./errors.ts"
import { readInput } from "./request-input.ts"

const parseStorybook = (text: string) => {
  let raw: unknown
  try {
    raw = Bun.YAML.parse(text)
  } catch (e) {
    throw new InvalidRequest({ message: e instanceof Error ? e.message : "Invalid storybook YAML", cause: e })
  }
  return readInput(decodeStorybook, raw, "Invalid storybook")
}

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
        replyResponse(() => HttpServerResponse.jsonUnsafe({ storybook: parseStorybook(text) }), 400),
      ),
    ),
  )
