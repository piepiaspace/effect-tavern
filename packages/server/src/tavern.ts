// A tavern from an open library store and a model: the library over them, seeded on a first run when given a key,
// behind the HTTP handler. It comes with no card: the shelf is the store's `card` table (shelf.ts), empty on a new
// install, and a story names its own card (library.ts). The environment is the caller's: dev.ts reads it (DATA, MODEL,
// HAT, the local key) and opens the store; a test passes `open(":memory:")` and installs the cards it plays.
import { BUILTIN_AGENTS, editWorks, fillModel } from "@effect-tavern/runtime/src/agents/index.ts"
import { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { Data } from "./data.ts"
import { library } from "./library.ts"
import { outsideDoor, type Admit } from "./outside-door.ts"
import { handle } from "./serve.ts"

/** First run on a developer machine: the key becomes the vault's one secret and the library's one provider, and its
 *  Haiku is written onto every work of the built-in roles, as the player's own "fill" would: a plain setting on each,
 *  read back nowhere else. Only on an empty install: once a provider or a secret exists, the player's tables are left
 *  alone. */
const seed = (data: Data, key: string) => {
  if (data.providers.list().length || data.secrets.list().length) return
  data.secrets.put({ id: SecretId.make("anthropic"), name: "Anthropic", type: "api_key", value: key })
  data.providers.put({
    id: ProviderId.make("anthropic"),
    name: "Anthropic",
    enabled: true,
    defaultFormat: "anthropic",
    endpoints: { anthropic: { url: "https://api.anthropic.com" } },
    secret: SecretId.make("anthropic"),
    models: [
      { id: ModelId.make("claude-haiku-5-5"), effort: "low" },
      { id: ModelId.make("claude-sonnet-5-5"), effort: "low" },
    ],
  })
  const fill = fillModel({ provider: ProviderId.make("anthropic"), model: ModelId.make("claude-haiku-5-5") })
  for (const definition of BUILTIN_AGENTS)
    data.agents.write(definition.id, editWorks({ definition, delta: data.agents.read(definition.id) }, fill))
}

/** The tavern; its `handler` is the session's Wire (wire.ts), what a listener mounts through `node`. */
export const tavern = ({
  seed: seeded,
  scripted = false,
  page = false,
  outside,
  version = "dev",
  ...o
}: Parameters<typeof library>[0] & {
  /** Seed an empty install with this key (`seed`). */
  seed?: { key: string }
  /** Every stage on the scripted model, and the page beside the API: what GET /host says (serve.ts `handle`). */
  scripted?: boolean
  page?: boolean
  /** Who may call its MCP door (outside-door.ts); none, no door. */
  outside?: Admit
  /** The program's, as an MCP client reads it. */
  version?: string
}) => {
  if (seeded) seed(o.data, seeded.key)
  const lib = library(o)
  const handler = outsideDoor(lib, handle(lib, { scripted, page, mcp: outside?.kind === "token" }), {
    ...(outside && { admit: outside }),
    version,
  })
  return { data: o.data, lib, handler }
}
