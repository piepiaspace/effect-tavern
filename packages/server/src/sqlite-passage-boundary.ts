// v54 (#374, #390): what a passage closes behind it has a name. v53's `boundary: true` started the transcript again and
// kept what the story had learned, which is a `chapter`; no card could ask for a `reset`. A card's `boundary: false` said
// nothing and goes. A free chat's searchable text takes the lines the player put in while a turn ran.
// Keep both rules here as v54 had them: neither the current card decoder nor a later `extractNodeText` decides them.
import type { Database } from "bun:sqlite"
import { checkpointObject } from "./checkpoint.ts"
import { cardBodies, MOVE_CARDS } from "./sqlite-agent-roles.ts"
import { unreachableV47 } from "./sqlite-queries.ts"
import { SPACE } from "./sqlite-search.ts"

interface Asset {
  passages?: { boundary?: unknown }[]
}

const ofCard = (card: Asset): Asset | undefined =>
  Array.isArray(card.passages) && card.passages.some((p) => typeof p.boundary === "boolean")
    ? {
        ...card,
        passages: card.passages.map(({ boundary, ...p }) =>
          boundary === undefined || boundary === false
            ? p
            : { ...p, boundary: boundary === true ? "chapter" : boundary },
        ),
      }
    : undefined

/** The opening line, then each line admitted between its steps, in the order they came: one a line, blank ones left out. */
const STEERED = `
    update node_text set text=(select group_concat(line, char(10)) from (
      select -1 as step, 0 as at, json_extract(n.json,'$.input.text') as line from node n
        where n.story=node_text.story and n.id=node_text.node
      union all
      select s.key, i.key, json_extract(i.value,'$.input.text')
        from node n, json_each(n.json,'$.steps') s, json_each(s.value,'$.inputs') i
        where n.story=node_text.story and n.id=node_text.node
      order by step, at
    ) where trim(coalesce(line,''), ${SPACE})<>'')
    where exists (
      select 1 from story c join node n on n.story=c.id, json_each(n.json,'$.steps') s, json_each(s.value,'$.inputs') i
      where c.kind='chat' and n.story=node_text.story and n.id=node_text.node
        and trim(coalesce(json_extract(i.value,'$.input.text'),''), ${SPACE})<>''
    );`

/** Six bridge requests with the upgrade's own two: the nodes and the search text, one read of every card body, one bulk
 *  insert, then every reference moved after its new body exists. */
export function migratePassageBoundary(db: Database) {
  db.exec(`
    update node set json=json_set(json,'$.boundary','chapter') where json_type(json,'$.boundary')='true';
    ${STEERED}
    create temp table moved(kind text, was text, body text, hash text, primary key(kind,was));`)
  const moved = db
    .query<{ kind: "card" | "blob"; key: string; body: string }, []>(cardBodies("boundary"))
    .all()
    .flatMap(({ kind, key, body }) => {
      const next = ofCard(JSON.parse(body) as Asset)
      if (!next) return []
      return [{ kind, was: key, ...(kind === "card" ? { body: JSON.stringify(next) } : checkpointObject(next)) }]
    })
  db.query(
    `insert into moved select value->>'kind', value->>'was', value->>'body', value->>'hash' from json_each(?)`,
  ).run(JSON.stringify(moved))
  db.exec(`${MOVE_CARDS}
    delete from blob where hash in (select was from moved where kind='blob') and ${unreachableV47};
    drop table moved;`)
}
