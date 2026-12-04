import { ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { Database } from "bun:sqlite"
import type { CompileOptions, DecisionConfig, Fetch, Provider, Secret } from "@effect-tavern/provider"
import { decisionConnection } from "../src/connections.ts"
import { outbound } from "../src/proxy-host.ts"

/** Calibration can read older libraries without migrating or opening the story for writes. */
export function decisionService(db: Database) {
  const row = db.query<{ json: string }, []>("select json from decision where id = 1").get()
  if (!row) throw new Error("no decision model saved in this library")
  const config: DecisionConfig = { mode: "native", ...JSON.parse(row.json) }
  const secretOf = (id?: string): Secret | undefined => {
    if (!id) return undefined
    const key = db.query<{ name: string; json: string }, [string]>("select name,json from secret where id=?").get(id)
    return key ? { ...JSON.parse(key.json), id: SecretId.make(id), name: key.name } : undefined
  }
  const providerOf = (id: ProviderId): Provider => {
    const saved = db
      .query<{ name: string; json: string }, [string]>("select name,json from provider where id=?")
      .get(id)
    if (!saved) throw new Error(`no provider ${id}`)
    return { ...JSON.parse(saved.json), id: ProviderId.make(id), name: saved.name }
  }
  const network = db.query("select 1 from sqlite_master where type = 'table' and name = 'network'").get()
  const setting = network ? db.query<{ json: string }, []>("select json from network where id = 1").get() : null
  const defaultProxy: string | false | null = setting ? JSON.parse(setting.json) : null
  const fetchFor =
    ({ proxy }: Pick<Provider, "proxy">): Fetch =>
    (input, init) =>
      outbound(input, init, proxy ?? defaultProxy ?? undefined)
  const service = decisionConnection(config, { providerOf, secretOf, network: fetchFor })
  return {
    name: service.name,
    fetch: service.fetch,
    model: (options?: CompileOptions) => service.connect(options).model,
  }
}
