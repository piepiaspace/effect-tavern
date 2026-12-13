// The off-stage stages' tasks and the sandbox's host API, as constants with no dependency (browser-safe).

export const STAGE_ROLE =
  'You are running an off-stage analysis pass for an interactive story. The standing context is reference for the narrator. Never continue the story, write in character, or address the player. Pronouns inside <persona> ("you"/"你"/"我") describe the player character, not you.'
export const DIRECT =
  "Provide a brief nextDirection for the narrator only when the playbook, rules, recent scenes, or recalled context call for guidance. Follow the player's lead when they redirect the scene; leave nextDirection unset for an ordinary continuation. Do not write dialogue or narrate."
export const SLEEP_DIRECT =
  "Review the settled state and recent scenes. Set a brief nextDirection for the following turn only if a concrete next beat is emerging. Keep beats and offscreen as concise lists of currently active outline progress and consequential off-stage developments—carry forward what is still active, drop what has resolved (return an empty list to clear a resolved list), and leave fields unset on quiet turns. Never invent activity to fill a field or dictate the player's next move."
export const REVIEW_MOTIFS =
  "List a motif only when a distinctive image or turn of phrase recurs across multiple scenes above. Give one short description per repeated pattern in motifs, or omit it when none recur. Write each motif in the primary language of <recent_scenes>."
export const RECORD_STATE =
  "Update only the state fields and events explicitly established in <scene>; never continue the story, write prose, or infer events beyond <scene>. Omit unchanged fields."
export const POLISH =
  'Each span marked <target> in <draft> has one or more prose issues identified by its tags and hits, with the corresponding rewrite strategy listed in <guide> above. Rewrite each <target> so it reads naturally and fits the voice in the standing context and writing guidelines above. You may tighten wording, drop redundant filler, or restructure sentences within a <target> for better rhythm—do not force the same length, and do not substitute other cliché micro-expressions. Return an empty string "" ONLY when the entire <target> is pure atmospheric filler carrying zero plot facts, actions, or information and deleting it leaves the paragraph seamless. Return a span unchanged if it already reads naturally. Never alter established plot facts, concrete actions, clues, person, or dialogue outside <target>. Answer each target by its id with plain text alone, no marks, and never continue <draft>.'

export const HOST_TS_DECLARATION = `declare namespace host {
  namespace state {
    /** World state snapshot: "full" (default) returns the complete state; "news" collapses unchanged initial default subtrees. */
    function get(mode?: "full" | "news"): Readonly<State>;
    function pointer(path: string): unknown;
    function derived(): Readonly<Record<string, unknown>>;
    function notebook(): Readonly<StageNotebook> | undefined;
    /** RFC 6902 JSON Patch from sinceNodeId (default: previous turn; null: initial state) to the current anchor state. */
    function diff(sinceNodeId?: number | null): Promise<ReadonlyArray<{ op: "add" | "remove" | "replace"; path: string; value?: unknown }>>;
  }
  namespace lore {
    function catalog(): Promise<ReadonlyArray<{ resourceId: string; title: string; summary?: string; resident?: true; sections?: ReadonlyArray<{ resourceId: string; title: string; summary?: string }> }>>;
    function search(query: string, limit?: number): Promise<ReadonlyArray<{ resourceId: string; title: string; summary?: string; resident?: true; sections?: ReadonlyArray<{ resourceId: string; title: string }> }>>;
    function read(ids: ReadonlyArray<string>): Promise<Record<string, string>>;
  }
  namespace history {
    /** Newest turns, oldest first; fewer than asked when together they exceed 32 KiB. */
    function recent(turns?: number): Promise<ReadonlyArray<{ nodeId: number; turn: number; input: string; prose: string; truncated?: boolean }>>;
    /** Turns that hold every whitespace-separated term of the query; "quote" a phrase to keep it whole. */
    function search(query: string, opts?: number | { limit?: number; cursor?: string; maxBytes?: number }): Promise<{ anchorNodeId: number | null; hits: ReadonlyArray<{ nodeId: number; turn: number; kind: "input" | "note" | "reply"; snippet: string }>; nextCursor?: string; truncated: boolean }>;
    function window(aroundNodeId: number, opts?: { before?: number; after?: number; maxBytes?: number }): Promise<{ anchorNodeId: number | null; aroundNodeId: number; turns: ReadonlyArray<{ nodeId: number; turn: number; input: string; note?: string; prose: string; truncated?: boolean }>; truncated: boolean }>;
  }
  /** What this branch has learned and kept, by key ("a/b/c"); turnRefs are nodeIds, readable with history.window. */
  namespace notes {
    function list(prefix?: string): Promise<{ notes: ReadonlyArray<{ key: string; summary: string; turnRefs: ReadonlyArray<number>; updatedAtTurn: number }>; truncated: boolean }>;
    /** Notes that hold every term of the query in their key, summary or body, newest first. */
    function search(query: string): Promise<{ notes: ReadonlyArray<{ key: string; summary: string; turnRefs: ReadonlyArray<number>; updatedAtTurn: number }>; truncated: boolean }>;
    function read(keys: ReadonlyArray<string>): Promise<ReadonlyArray<{ key: string; body: string; turnRefs: ReadonlyArray<number>; truncated?: boolean }>>;
  }
  function decide(
    questions: Record<string, { type: "boolean"; instructions: string; criteria?: { true?: string; false?: string } } | { type: "choice"; instructions: string; criteria: Record<string, string | null> } | { type: "score"; instructions: string; criteria: readonly [string, string, ...string[]] }>,
    context?: Record<string, string>,
  ): Promise<Record<string, unknown> | null>;
}`

export const DREAM = `This is an off-stage request, not the player's line: do not continue the scene or answer in character. Keep the story's long-term notes.
From the turns listed in <turns>, keep what later scenes will need once this text is out of sight: commitments, how relationships changed, facts established about people, places and things, open threads. Leave out what the standing context already says, passing moods, and anything the text does not establish.
- A note is one subject, under a key of one to four names joined by "/", in the story's own language. When <notes> already has the subject, use its key: your note replaces the old one whole, so carry over what still holds. Rewrite only notes whose body is in <note_bodies>.
- \`summary\`: one line, at most 200 characters, enough to tell whether the note is worth opening. \`body\`: the facts, plainly.
- \`turnRefs\`: the numbers (without #) of the turns the note rests on, from <turns> or from the note's own list in <notes>. Never empty.
- \`forget\`: keys of notes that no longer hold.
Answer with one JSON object and nothing else: {"notes":[{"key":string,"summary":string,"body":string,"turnRefs":number[]}],"forget":string[]}. Leave both lists empty when there is nothing to keep.`

export const DREAM_HANDOFF = `
- \`handoff\`: also include a concise prose handoff (2-4 short paragraphs, in the story's own language) capturing the active epoch up to the latest turn — current place, emotional state, immediate tensions and unresolved beats — so narration can resume smoothly when earlier turns leave the window. Plain prose only; never list raw event IDs or state keys.`

const LOOKUP_CRITERIA =
  "When a catalog line carries [judge: ...], select it if <recent_scenes> and <input> satisfy that criterion; otherwise select entries that <input> (and player note) names, asks about, or acts on, skipping incidental comparisons and explicitly declined entries."

const DIRECT_GUIDANCE =
  "Set a brief `nextDirection` only when the playbook, rules, recent scenes, recalled context, or state call for guidance; follow the player's lead when they redirect the scene, and leave `nextDirection` unset (or null/empty) for an ordinary continuation."

const LOOKUP_SANDBOX_PROTOCOL =
  'Use `run_code` to inspect lore (`host.lore.catalog/search/read`), branch history (`host.history.recent/search/window`), the kept notes listed in <notes> (`host.notes.list/search/read`), synchronous state (`host.state.*`), or decision probes (`host.decide`). `host.lore.read` is strictly read-only and delivers nothing by itself. Return `{ kind: "inspect", value }` if you need to read retrieved text before deciding, or return'

export const CODE_MODE_PROMPTS = {
  lookupObj: `Choose the context this turn needs. ${LOOKUP_CRITERIA} Return the resource IDs to deliver in \`deliver\` (empty array when nothing is needed). Never reply to <input>, write dialogue, or continue the story.`,
  lookupDirectObj: `Choose the context this turn needs in \`deliver\` (empty array when nothing is needed). ${LOOKUP_CRITERIA} ${DIRECT_GUIDANCE} Never write dialogue or continue the story.`,
  lookupCode: `Choose the context this turn needs. ${LOOKUP_CRITERIA} ${LOOKUP_SANDBOX_PROTOCOL} \`{ kind: "commit", value: { deliver?: string[] } }\` to finish. Only IDs in \`deliver\` are delivered to the narrator. Never write dialogue or continue the story.`,
  lookupDirectCode: `Choose the context this turn needs and optional stage direction. ${LOOKUP_CRITERIA} ${DIRECT_GUIDANCE} ${LOOKUP_SANDBOX_PROTOCOL} \`{ kind: "commit", value: { deliver?: string[], nextDirection?: string | null } }\` to finish. Only IDs in \`deliver\` are delivered to the narrator. Never write dialogue or continue the story.`,
  directCode:
    'Use `run_code` to inspect synchronous state (`host.state.*`), lore (`host.lore.*`), branch history (`host.history.*`), kept notes (`host.notes.*`), or decision probes (`host.decide`). Return `{ kind: "inspect", value }` to examine fetched excerpts in the next step, or `{ kind: "commit", value: { nextDirection?: string | null } }` to finish (omit or pass `null` for `nextDirection` on an ordinary continuation). Never write dialogue or narrate.',
  sleepCode:
    'Use `run_code` to inspect synchronous state (`host.state.*`), `host.lore.*`, `host.history.*`, `host.notes.*`, and `host.decide` as needed. Return `{ kind: "inspect", value }` to examine fetched excerpts in the next step, or `{ kind: "commit", value: { nextDirection?, beats?, offscreen?, motifs? } }` to finish. Leave fields unset on quiet turns; never invent activity to fill a field.',
  recordCode:
    'Use `run_code` to update world state from <scene>. Clone `host.state.get()` synchronously (via `structuredClone(host.state.get())`) or read paths with `host.state.pointer(path)`, mutate only fields explicitly established in <scene>, and return `{ kind: "commit", value: { state: nextState, events?: string[] } }` with the full updated state object. Return `{ kind: "inspect", value }` only if you need to inspect large state slices first. Never invent events beyond <scene>.',
} as const
