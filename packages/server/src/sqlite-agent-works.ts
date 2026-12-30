// v51: a role's model, effort, Hat and instructions become each work's own. Keep the works and their slots here as v50 had
// them: neither a later role's works nor the current card decoder decides what a player had when this step ran.
import type { Database } from "bun:sqlite"
import { checkpointObject } from "./checkpoint.ts"
import { cardBodies, MOVE_CARDS } from "./sqlite-agent-roles.ts"
import { unreachableV47 } from "./sqlite-queries.ts"

/** The works a language model does. `cue` and `judge` ask a decision service and take none of these settings. */
const WORKS: Readonly<Record<string, readonly string[]>> = {
  "builtin:narrator": ["narrate", "polish"],
  "builtin:worldkeeper": ["lookup", "record", "dreamPick", "dream", "product"],
  "builtin:author": ["chat", "compile", "sort", "review"],
  "builtin:sweep": ["title", "motifs", "product"],
}
/** The ones among them no Hat was ever worn for. Every built-in work has room for the player's instructions. */
const HATLESS = new Set(["chat", "title"])

interface Role {
  model?: object
  effort?: string
  hat?: string
  userAdditions?: string
}
interface Demands {
  needs?: string[]
  prefers?: string[]
  cost?: string
}
interface Work {
  prompt: { parts: { kind: string }[] }
  demands?: Demands
}
interface Companion {
  id: string
  follows?: string
  model?: Demands
  works: Record<string, Work>
}
interface Card {
  agents?: Companion[]
}
interface Slots {
  hat: boolean
  additions: boolean
}

const slotsOf = ({ prompt }: Work): Slots => {
  const kinds = new Set(prompt.parts.map((part) => part.kind))
  return { hat: kinds.has("hat"), additions: kinds.has("additions") }
}

/** What the player set on the role itself, on each of its works that has a place for it. What a role ran on by following
 *  another was never set on it, and is not made a setting here. */
function spread({ model, effort, hat, userAdditions, ...rest }: Role, works: Readonly<Record<string, Slots>>) {
  const each = Object.entries(works).flatMap(([name, takes]) => {
    const own = {
      ...(model && { model }),
      ...(effort && { effort }),
      ...(hat && takes.hat && { hat }),
      ...(userAdditions && takes.additions && { userAdditions }),
    }
    return Object.keys(own).length ? [[name, own] as const] : []
  })
  return { ...(each.length && { works: Object.fromEntries(each) }), ...rest }
}

const both = (a: readonly string[] = [], b: readonly string[] = []) => [...new Set([...a, ...b])]
/** A companion follows no role, and what it asked of its model is what its one work, `product`, asks. */
function standalone({ follows: _follows, model, ...companion }: Companion): Companion {
  const product = companion.works["product"]
  if (!model || !product) return companion
  const demands = {
    ...model,
    ...product.demands,
    needs: both(model.needs, product.demands?.needs),
    prefers: both(model.prefers, product.demands?.prefers),
  }
  return { ...companion, works: { ...companion.works, product: { ...product, demands } } }
}

/** Six bridge requests with the transaction's own two, as v48's: setup, one read, one insert, then everything moves. */
export function migrateAgentWorks(db: Database) {
  // An undo would put a role's old shape back.
  db.exec(`delete from mutation_receipt where target_kind='agent';
    create temp table moved(kind text, was text, role text, body text, hash text, primary key(kind,was,role));`)
  const sources = db
    .query<{ kind: "role" | "card" | "blob"; key: string; body: string; role: string }, []>(`
    select 'role' as kind, card as key, json as body, role from agent_role
    union all select kind, key, body, '' from (${cardBodies("agents")})`)
    .all()

  const works = new Map(
    Object.entries(WORKS).map(([role, names]) => [
      `/${role}`,
      Object.fromEntries(names.map((name): [string, Slots] => [name, { hat: !HATLESS.has(name), additions: true }])),
    ]),
  )
  const moved: { kind: string; was: string; role: string; body: string; hash?: string }[] = []
  for (const { kind, key, body } of sources) {
    if (kind === "role") continue
    const card = JSON.parse(body) as Card
    if (!card.agents) continue // only its prose has the word
    if (kind === "card")
      for (const { id, works: its } of card.agents)
        works.set(`${key}/${id}`, its["product"] ? { product: slotsOf(its["product"]) } : {})
    const next = { ...card, agents: card.agents.map(standalone) }
    if (kind === "card") moved.push({ kind, was: key, role: "", body: JSON.stringify(next) })
    else moved.push({ kind, was: key, role: "", ...checkpointObject(next) })
  }
  for (const { kind, key, role, body } of sources) {
    if (kind !== "role") continue
    const json = JSON.stringify(spread(JSON.parse(body) as Role, works.get(`${key}/${role}`) ?? {}))
    if (json !== "{}") moved.push({ kind, was: key, role, body: json })
  }
  db.query(`insert into moved
    select value->>'kind', value->>'was', value->>'role', value->>'body', value->>'hash' from json_each(?)`).run(
    JSON.stringify(moved),
  )

  // The cards first: a changed companion takes its settings with it (`card_agents_changed`), and they are written after.
  db.exec(`${MOVE_CARDS}
    delete from agent_role;
    insert into agent_role(card,role,json) select was,role,body from moved where kind='role';
    delete from blob where hash in (select was from moved where kind='blob') and ${unreachableV47};
    drop table moved;`)
}
