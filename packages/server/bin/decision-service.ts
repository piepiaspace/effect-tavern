import { ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
import type { Database } from "bun:sqlite"
import {
  bind,
  compileLlmDecision,
  compileNativeDecision,
  connection,
  type CompileOptions,
  type DecisionConfig,
  type Fetch,
  type Provider,
  type Secret,
} from "@effect-tavern/provider"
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
  const network = db.query("select 1 from sqlite_master where type = 'table' and name = 'network'").get()
  const setting = network ? db.query<{ json: string }, []>("select json from network where id = 1").get() : null
  const defaultProxy: string | false | null = setting ? JSON.parse(setting.json) : null
  const route =
    (proxy?: string | false): Fetch =>
    (input, init) =>
      outbound(input, init, proxy ?? defaultProxy ?? undefined)
  if (config.mode === "native") {
    const fetch = route(config.proxy)
    return {
      name: `${config.driver} ${config.model}`,
      fetch,
      model: (extra?: CompileOptions) => compileNativeDecision(config, secretOf(config.secret), { fetch, ...extra }),
    }
  }
  const { provider, model } = config.target
  const saved = db
    .query<{ name: string; json: string }, [string]>("select name,json from provider where id=?")
    .get(provider)
  if (!saved) throw new Error(`no provider ${provider}`)
  const p: Provider = { ...JSON.parse(saved.json), id: ProviderId.make(provider), name: saved.name }
  const fetch = route(p.proxy)
  return {
    name: `${p.name} ${model}`,
    fetch,
    model: (extra?: CompileOptions) => {
      const m = p.models.find((m) => m.id === model)
      if (!m) throw new Error(`provider "${p.name}": no model ${model}`)
      const c = connection(p, m, secretOf(p.secret))
      return compileLlmDecision(bind(c, { fetch, ...extra }))
    },
  }
}
