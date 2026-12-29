import { TavernApi } from "@effect-tavern/runtime/src/api.ts"
import type { Effect } from "effect"
import type { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import type { Library } from "./library.ts"

export const makeAppearanceLive = (
  lib: Library,
  reply: <A>(f: () => A | Promise<A>, status?: number) => Effect.Effect<A | HttpServerResponse.HttpServerResponse>,
) =>
  HttpApiBuilder.group(TavernApi, "appearance", (h) =>
    h
      .handle("get", () => reply(() => lib.appearance.get()))
      .handle("put", ({ payload }) => reply(() => lib.appearance.put(payload))),
  )
