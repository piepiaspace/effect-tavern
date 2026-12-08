import { TavernApi } from "@effect-tavern/runtime/src/api.ts"
import { ThemeId } from "@effect-tavern/runtime/src/ids.ts"
import type { Effect } from "effect"
import type { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import type { Library } from "./library.ts"

export const makeThemesLive = (
  lib: Library,
  reply: <A>(f: () => A | Promise<A>, status?: number) => Effect.Effect<A | HttpServerResponse.HttpServerResponse>,
  routeId: (schema: typeof ThemeId, raw: string, list: () => readonly { id: ThemeId }[]) => ThemeId,
) =>
  HttpApiBuilder.group(TavernApi, "themes", (h) =>
    h
      .handle("list", () => reply(() => lib.themes.list()))
      .handle("put", ({ params, payload }) =>
        reply(() => {
          const id = routeId(ThemeId, params.id, lib.themes.list)
          return lib.themes.put({ id, ...payload })
        }),
      )
      .handle("remove", ({ params }) =>
        reply(() => {
          const id = routeId(ThemeId, params.id, lib.themes.list)
          return lib.themes.delAndList(id)
        }),
      ),
  )
