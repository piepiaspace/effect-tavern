import type { Database } from "bun:sqlite"
// (#348) A node keeps its facts by source (runtime journal.ts): what was folded from four slots becomes pre, record and
// amendments, each node the same way and exactly, with no mark on any of them. Set-based, so the page's library takes
// it in one exec across its bridge (docs/standards/app.md).
//   opening {patches, events}        -> pre (none when both are empty)
//   patches, events                  -> record (none when both are empty); its events still hold an old act's
//   adjustPatch                      -> one "migrated" amendment (the old acts' and setFields' patches, in order)
//   actSeq                           -> actCount: the next act draws the seed after the old ones
//   end "end"                        -> proseStatus "supplied" for an edit's prose or a line-less node's (a greeting,
//                                       a passage with no note), "generated" for other prose, "omitted" for none
//   end "stopped" | "truncated"      -> proseStatus "stopped" | "truncated"
//   end "over"                       -> over "rule" with beforeOver (the card's over made it so), else over "passage"
//                                       (its passage's end); proseStatus from beforeOver as above ("end" when none)
//   windowStart                      -> gone: the transcript's window is a pure function of the path (runtime
//                                       projection.ts), nothing of it stored
//   a turn (a line, a note or an      -> stages.lookup "committed" unless it holds an outcome: the lookup settled before
//   invocation)                          the prose; a node stopped with none is left without, so a narrate retry looks
//                                       up again (runtime narration.ts `lookedUp`)
//                                    -> frozenPlan: the plan it ran under, as a turn resolves one now over the same
//                                       ground (runtime plan.ts): narrated, unless its prose is the player's own (an
//                                       edit: no lookup, narrate or polish), a stage it kept an outcome of opened; dream
//                                       by the story's dreaming switch, else the card's `memory.dreaming`, else on (read
//                                       here, before `migrateStoryPolicy` moves them). A node no line made (a greeting,
//                                       a passage with no note) was laid: no plan ran on it, and it keeps none

const facts = (patches: string, events: string) => `json_object(
  'patches', json(coalesce(json_extract(json, '${patches}'), '[]')),
  'events', json(coalesce(json_extract(json, '${events}'), '[]')))`
const some = (path: string) => `coalesce(json_array_length(json, '${path}'), 0) > 0`
const ended = `case when json_extract(json, '$.end') = 'over' then coalesce(json_extract(json, '$.beforeOver'), 'end')
  else coalesce(json_extract(json, '$.end'), 'end') end`
const prose = `exists (select 1 from json_each(node.json, '$.reply') r
  where json_extract(r.value, '$.type') = 'text' and coalesce(json_extract(r.value, '$.text'), '') != '')`
const bool = (cond: string) => `json(case when ${cond} then 'true' else 'false' end)`
const kept = (stage: string) => `json_type(json, '$.stages.${stage}') is not null`
const narrated = `coalesce(json_extract(json, '$.sibling'), '') != 'edit'`
const dreaming = `coalesce((select case s.dreaming when 1 then 1 when 0 then 0
  else coalesce(json_extract(c.json, '$.memory.dreaming'), 1) end
  from story s left join card c on c.id = s.card where s.id = node.story), 1) = 1`
const said = `(coalesce(json_extract(json, '$.input.text'), '') != ''
  or coalesce(json_type(json, '$.input.note'), 'null') != 'null' or ${some("$.input.invoke")})`

const CAUSAL_NODES_SQL = `
update node set json = json_set(json, '$.pre', json(${facts("$.opening.patches", "$.opening.events")}))
  where ${some("$.opening.patches")} or ${some("$.opening.events")};
update node set json = json_set(json, '$.record', json(${facts("$.patches", "$.events")}))
  where ${some("$.patches")} or ${some("$.events")};
update node set json = json_set(json, '$.amendments',
  json_array(json_object('kind', 'migrated', 'patches', json(json_extract(json, '$.adjustPatch')))))
  where ${some("$.adjustPatch")};
update node set json = json_set(json, '$.actCount', json_extract(json, '$.actSeq'))
  where coalesce(json_extract(json, '$.actSeq'), 0) > 0;
update node set json = json_set(json, '$.proseStatus', case
  when ${ended} in ('stopped', 'truncated') then ${ended}
  when not ${prose} then 'omitted'
  when coalesce(json_extract(json, '$.sibling'), '') = 'edit' or not ${said} then 'supplied'
  else 'generated' end);
update node set json = json_set(json, '$.over',
  case when json_type(json, '$.beforeOver') is not null then 'rule' else 'passage' end)
  where json_extract(json, '$.end') = 'over';
update node set json = json_remove(json, '$.opening', '$.patches', '$.events', '$.adjustPatch', '$.actSeq', '$.end',
  '$.beforeOver');
update node set json = json_remove(json, '$.windowStart') where json_type(json, '$.windowStart') is not null;
update node set json = json_set(json, '$.frozenPlan', json_object(
  'lookup', ${bool(`${narrated} or ${kept("lookup")}`)},
  'narrate', ${bool(`${narrated} or ${kept("narrate")}`)},
  'polish', ${bool(`${narrated} or ${kept("polish")} or json_type(json, '$.rawProse') is not null`)},
  'record', json('true'), 'theater', json('true'), 'offstage', json('true'),
  'dream', ${bool(dreaming)}))
  where ${said};
update node set json = json_set(json, '$.stages.lookup', json('{"status":"committed"}'))
  where ${said} and json_type(json, '$.stages.lookup') is null
    and not (json_extract(json, '$.proseStatus') = 'stopped' and not ${prose});
`

/** Every stored node in the shape above. */
export function migrateCausalNodes(db: Database) {
  db.exec(CAUSAL_NODES_SQL)
}
