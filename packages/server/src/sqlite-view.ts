import { CardId, HatId, PackId, PersonaId, ProviderId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
// What a card's view stands on, in one read (`viewRows`): the story's row, the card's local row and origin, the two
// install defaults, the packs and personas any of them may name, picked by the ids those rows hold, and the routing row
// with the providers its narrate pair or default names and the hats it puts on narrate (the window's source a story runs
// under, library-connections.ts `windowSourceIn`, which picks the hat). One `batch` is
// one crossing of the app's /__db bridge; which candidate wins is library.ts's (`personaFor`, `storyPersona`, the
// pack rule), never a second copy of it in SQL. Read at a top-level boundary only: the app's Go `dbBatch` refuses to
// open a transaction inside one.
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import type { Origin, Persona, StoredStory } from "@effect-tavern/runtime/src/library.ts"
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import type { PipelinePolicy } from "@effect-tavern/runtime/src/plan.ts"
import type { Layer, Local } from "@effect-tavern/runtime/src/layer.ts"
import { batch, rows, type BatchDatabase } from "./sqlite-batch.ts"
import { localValue } from "./sqlite-pack-edits.ts"
import { STORY_ROW, type Row } from "./sqlite-queries.ts"
import { mediaUrl } from "./serve-media.ts"
/** The row's own columns that a request needs (identity, card, persona, pack) and what names its turns. */
export interface StoryHead {
  id: StoryId
  card: CardId
  persona: PersonaId | null
  pack: PackId | null
  yields: boolean
  policy: PipelinePolicy | null // the player's stage policy for the story; null: none
  title: string | null
  cardTitle: string
}
/** The stored policy: JSON its PATCH checked whole (api.ts `StoryPatchPayload`), or null. */
const policyOf = (v: unknown): PipelinePolicy | null => (v == null ? null : (JSON.parse(v as string) as PipelinePolicy))
export const storyHead = (r: Row): StoryHead => ({
  id: StoryId.make(Number(r["id"])),
  card: CardId.make(r["card"] as string, { disableChecks: true }),
  persona: r["persona"] == null ? null : PersonaId.make(r["persona"] as string, { disableChecks: true }),
  yields: r["yields"] === 1,
  policy: policyOf(r["policy"]),
  pack: r["pack"] == null ? null : PackId.make(r["pack"] as string, { disableChecks: true }),
  title: (r["title"] as string | null) ?? null,
  cardTitle: (r["cardTitle"] as string | null) ?? (r["card"] as string),
})
/** A row of the story listing (sqlite-queries.ts `STORY_LIST`). */
export const storyRow = (r: Row): StoredStory => ({
  id: StoryId.make(Number(r["id"])),
  card: CardId.make(r["card"] as string, { disableChecks: true }),
  title: (r["title"] as string | null) ?? null,
  starred: r["starred"] === 1,
  persona: r["persona"] == null ? null : PersonaId.make(r["persona"] as string, { disableChecks: true }),
  pack: r["pack"] == null ? null : PackId.make(r["pack"] as string, { disableChecks: true }),
  policy: policyOf(r["policy"]),
  updated: r["updated"] as number,
  turns: r["turns"] as number,
  last: r["last"] ? (JSON.parse(r["last"] as string) as Input) : null,
})
export const personaRow = (r: Row): Persona => ({
  id: PersonaId.make(r["id"] as string, { disableChecks: true }),
  name: r["name"] as string,
  text: JSON.parse(r["json"] as string) as string,
})
export const packRow = (r: Row): Layer => ({
  ...(JSON.parse(r["json"] as string) as Layer),
  id: PackId.make(r["id"] as string, { disableChecks: true }),
  name: r["name"] as string,
})
export const hatRow = (r: Row): Hat => ({
  ...(JSON.parse(r["json"] as string) as Hat),
  id: HatId.make(r["id"] as string, { disableChecks: true }),
  name: r["name"] as string,
})

export interface PickRows {
  /** The story asked for; none when none was asked or it is not here. */
  story?: StoryHead
  /** The player's row on the card as library.ts reads it (a built-in card's pack left out); none when it has none. */
  local?: Local
  defaults: { pack: PackId | null; persona: PersonaId | null }
  /** Every pack and persona the story, the local row or the defaults name. */
  packs: readonly Layer[]
  personas: readonly Persona[]
}

/** The pick rows for a card (and optionally a story) in one batch: local row, install defaults, candidate packs and
 *  personas, and the story's head row when `storyId` is given. Read at a top-level boundary only. */
export function pickRows(
  db: BatchDatabase,
  {
    cardId,
    storyId,
    packId,
    personaId,
  }: { cardId: CardId; storyId?: StoryId; packId?: PackId | null; personaId?: PersonaId | null },
): PickRows {
  const story = storyId ?? null
  const pack = packId ?? null
  const persona = personaId ?? null
  const steps = [
    rows(`select ${localValue} as local from local l left join card c on c.id=l.card where l.card=?1`, cardId),
    rows(
      "select (select pack from pack_default where id=1) as pack, (select persona from persona_default where id=1) as persona",
    ),
    rows(
      `select id, name, json from pack where id in (?1, (select pack from story where id=?2),
         (select json_extract(json,'$.pack') from local where card=?3), (select pack from pack_default where id=1))`,
      pack,
      story,
      cardId,
    ),
    rows(
      `select id, name, json from persona where id in (?1, (select persona from story where id=?2),
         (select json_extract(json,'$.persona') from local where card=?3),
         (select persona from persona_default where id=1))`,
      persona,
      story,
      cardId,
    ),
    ...(storyId !== undefined ? [rows(STORY_ROW, storyId)] : []),
  ]
  const [localRows, defaultRows, packRows, personaRows, storyRows] = batch(db, steps).map(objects)
  const l = localRows[0]
  const d = defaultRows[0]
  const s = storyRows?.[0]
  return {
    ...(s && { story: storyHead(s) }),
    ...(l?.["local"] != null && { local: JSON.parse(l["local"] as string) as Local }),
    defaults: {
      pack: d["pack"] == null ? null : PackId.make(d["pack"] as string, { disableChecks: true }),
      persona: d["persona"] == null ? null : PersonaId.make(d["persona"] as string, { disableChecks: true }),
    },
    packs: packRows.map(packRow),
    personas: personaRows.map(personaRow),
  }
}

export interface ViewRows extends PickRows {
  /** The card (the story's, else the one asked for); none when it is not on the shelf. `json` only for a card not
   *  among `held`. */
  card?: { id: CardId; origin: Origin; json?: string }
  /** The card's bundle files: bundle path to the host path serving its bytes; none when it has none. */
  assets?: Readonly<Record<string, string>>
  /** The routing row (decoded by the caller, as `routing.read`), and the providers its narrate pair and its default
   *  name: at most two. */
  routing: unknown
  providers: readonly Provider[]
  /** The hats the routing row can put on narrate (its main hat, its narrate stage's): at most two. */
  hats: readonly Hat[]
}

export const objects = (result: unknown): Row[] => {
  const { columns, rows } = result as { columns: string[]; rows: unknown[][] }
  return rows.map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i]])))
}

/** The view's rows of the card `cardId`, or with none asked of the story `storyId`'s card, and of that story, in one
 *  batch: a card asked for is the card read, whichever card the story is of (library.ts refuses that pair). `held` are
 *  the cards whose prepared form the shelf already has (shelf.ts): their json stays in the table. */
export function viewRows(
  db: BatchDatabase,
  { storyId, cardId, held }: { storyId?: StoryId; cardId?: CardId; held: readonly CardId[] },
): ViewRows {
  const story = storyId ?? null
  const card = cardId ?? null
  const cardOf = "coalesce(?2, (select card from story where id=?1))"
  const [storyRows, cardRows, defaultRows, packRows, personaRows, mediaRows, routingRows, providerRows, hatRows] =
    batch(db, [
      rows(STORY_ROW, story),
      rows(
        `select c.id, c.origin, case when c.id in (select value from json_each(?3)) then null else c.json end as json,
         ${localValue} as local
       from card c left join local l on l.card=c.id where c.id=${cardOf}`,
        story,
        card,
        JSON.stringify(held),
      ),
      rows(
        "select (select pack from pack_default where id=1) as pack, (select persona from persona_default where id=1) as persona",
      ),
      rows(
        `select id, name, json from pack where id in ((select pack from story where id=?1),
         (select json_extract(json,'$.pack') from local where card=${cardOf}), (select pack from pack_default where id=1))`,
        story,
        card,
      ),
      rows(
        `select id, name, json from persona where id in ((select persona from story where id=?1),
         (select json_extract(json,'$.persona') from local where card=${cardOf}),
         (select persona from persona_default where id=1))`,
        story,
        card,
      ),
      rows(
        `select cm.path, cm.hash, mb.ext from card_media cm join media_blob mb on mb.hash=cm.hash where cm.card=${cardOf}`,
        story,
        card,
      ),
      rows("select json from routing where id=1"),
      rows(
        `select id, name, json from provider where id in ((select json_extract(json,'$.stages.narrate.provider') from routing
         where id=1), (select json_extract(json,'$.default.provider') from routing where id=1))`,
      ),
      rows(
        `select id, name, json from hat where id in ((select json_extract(json,'$.hat') from routing where id=1),
         (select json_extract(json,'$.stageHats.narrate') from routing where id=1))`,
      ),
    ]).map(objects)
  const s = storyRows[0]
  const c = cardRows[0]
  const d = defaultRows[0]
  return {
    ...(s && { story: storyHead(s) }),
    ...(c && {
      card: {
        id: CardId.make(c["id"] as string, { disableChecks: true }),
        origin: c["origin"] ? (JSON.parse(c["origin"] as string) as Origin) : { via: "file" },
        ...(c["json"] != null && { json: c["json"] as string }),
      },
    }),
    ...(c?.["local"] != null && { local: JSON.parse(c["local"] as string) as Local }),
    defaults: {
      pack: d["pack"] == null ? null : PackId.make(d["pack"] as string, { disableChecks: true }),
      persona: d["persona"] == null ? null : PersonaId.make(d["persona"] as string, { disableChecks: true }),
    },
    packs: packRows.map(packRow),
    personas: personaRows.map(personaRow),
    routing: routingRows[0] ? JSON.parse(routingRows[0]["json"] as string) : undefined,
    providers: providerRows.map((p) => ({
      ...(JSON.parse(p["json"] as string) as Omit<Provider, "id" | "name">),
      id: ProviderId.make(p["id"] as string, { disableChecks: true }),
      name: p["name"] as string,
    })),
    hats: hatRows.map(hatRow),
    ...(mediaRows.length && {
      assets: Object.fromEntries(
        mediaRows.map((m) => [m["path"] as string, mediaUrl(m["hash"] as string, m["ext"] as string)]),
      ),
    }),
  }
}
