// The external MCP servers on the wire (runtime external-mcp.ts, server external-mcp.ts): listed with their tools and
// how the last listing went, written whole, removed or explicitly refreshed.
import { TavernApi } from "@effect-tavern/runtime/src/api.ts"
import type { Effect } from "effect"
import type { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import type { Library } from "./library.ts"

export const makeExternalMcpLive = (
  lib: Library,
  reply: <A>(f: () => A | Promise<A>, status?: number) => Effect.Effect<A | HttpServerResponse.HttpServerResponse>,
) =>
  HttpApiBuilder.group(TavernApi, "externalMcp", (h) =>
    h
      .handle("list", () => reply(() => lib.externalMcp.list()))
      .handle("put", ({ params, payload }) => reply(() => lib.externalMcp.put(params.id, payload)))
      .handle("remove", ({ params }) => reply(() => lib.externalMcp.remove(params.id)))
      .handle("refresh", ({ params }) => reply(() => lib.externalMcp.refresh(params.id))),
  )
