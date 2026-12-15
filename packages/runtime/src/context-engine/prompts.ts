// The off-stage stages' tasks and the sandbox's host API, as constants with no dependency (browser-safe).

export const STAGE_ROLE =
  'You are running an off-stage analysis pass for an interactive story. The standing context is reference for the narrator. Never continue the story, write in character, or address the player. Pronouns inside <persona> ("you"/"你"/"我") describe the player character, not you.'
export const REVIEW_MOTIFS =
  "List a motif only when a distinctive image or turn of phrase recurs across multiple scenes above. Give one short description per repeated pattern in motifs, or omit it when none recur. Write each motif in the primary language of <recent_scenes>."
export const RECORD_STATE =
  "Update only the state fields and events explicitly established in <scene>; never continue the story, write prose, or infer events beyond <scene>. Omit unchanged fields."
export const POLISH =
  'Each span marked <target> in <draft> has one or more prose issues identified by its tags and hits, with the corresponding rewrite strategy listed in <guide> above. Rewrite each <target> so it reads naturally and fits the voice in the standing context and writing guidelines above. You may tighten wording, drop redundant filler, or restructure sentences within a <target> for better rhythm—do not force the same length, and do not substitute other cliché micro-expressions. Return an empty string "" ONLY when the entire <target> is pure atmospheric filler carrying zero plot facts, actions, or information and deleting it leaves the paragraph seamless. Return a span unchanged if it already reads naturally. Never alter established plot facts, concrete actions, clues, person, or dialogue outside <target>. Answer each target by its id with plain text alone, no marks, and never continue <draft>.'

const HOST_TS = {
  state: `  namespace state {
    /** World state snapshot: "full" (default) returns the complete state; "news" collapses unchanged initial default subtrees. */
    function get(mode?: "full" | "news"): Readonly<State>;
    function pointer(path: string): unknown;
    function derived(): Readonly<Record<string, unknown>>;
    /** RFC 6902 JSON Patch from sinceNodeId (default: previous turn; null: initial state) to the current anchor state. */
    function diff(sinceNodeId?: number | null): Promise<ReadonlyArray<{ op: "add" | "remove" | "replace"; path: string; value?: unknown }>>;
  }`,
  lore: `  namespace lore {
    function catalog(): Promise<ReadonlyArray<{ resourceId: string; title: string; summary?: string; resident?: true; sections?: ReadonlyArray<{ resourceId: string; title: string; summary?: string }> }>>;
    function search(query: string, limit?: number): Promise<ReadonlyArray<{ resourceId: string; title: string; summary?: string; resident?: true; sections?: ReadonlyArray<{ resourceId: string; title: string }> }>>;
    function read(ids: ReadonlyArray<string>): Promise<Record<string, string>>;
  }`,
  history: `  namespace history {
    /** Newest turns, oldest first; fewer than asked when together they exceed 32 KiB. */
    function recent(turns?: number): Promise<ReadonlyArray<{ nodeId: number; turn: number; input: string; prose: string; truncated?: boolean }>>;
    /** Turns that hold every whitespace-separated term of the query; "quote" a phrase to keep it whole. */
    function search(query: string, opts?: number | { limit?: number; cursor?: string; maxBytes?: number }): Promise<{ anchorNodeId: number | null; hits: ReadonlyArray<{ nodeId: number; turn: number; kind: "input" | "note" | "reply"; snippet: string }>; nextCursor?: string; truncated: boolean }>;
    function window(aroundNodeId: number, opts?: { before?: number; after?: number; maxBytes?: number }): Promise<{ anchorNodeId: number | null; aroundNodeId: number; turns: ReadonlyArray<{ nodeId: number; turn: number; input: string; note?: string; prose: string; truncated?: boolean }>; truncated: boolean }>;
  }`,
  notes: `  /** What this branch has learned and kept, by key ("a/b/c"); turnRefs are nodeIds, readable with history.window. */
  namespace notes {
    function list(prefix?: string): Promise<{ notes: ReadonlyArray<{ key: string; summary: string; turnRefs: ReadonlyArray<number>; updatedAtTurn: number }>; truncated: boolean }>;
    /** Notes that hold every term of the query in their key, summary or body, newest first. */
    function search(query: string): Promise<{ notes: ReadonlyArray<{ key: string; summary: string; turnRefs: ReadonlyArray<number>; updatedAtTurn: number }>; truncated: boolean }>;
    function read(keys: ReadonlyArray<string>): Promise<ReadonlyArray<{ key: string; body: string; turnRefs: ReadonlyArray<number>; truncated?: boolean }>>;
  }`,
  decide: `  function decide(
    questions: Record<string, { type: "boolean"; instructions: string; criteria?: { true?: string; false?: string } } | { type: "choice"; instructions: string; criteria: Record<string, string | null> } | { type: "score"; instructions: string; criteria: readonly [string, string, ...string[]] }>,
    context?: Record<string, string>,
  ): Promise<Record<string, unknown> | null>;`,
} as const

const hostDeclaration = (spaces: readonly (keyof typeof HOST_TS)[]) =>
  `declare namespace host {\n${spaces.map((k) => HOST_TS[k]).join("\n")}\n}`

export const HOST_TS_DECLARATION = hostDeclaration(["state", "lore", "history", "notes", "decide"])
/** What a dream reads with: the notes, the turns they rest on, and what the state already tracks. */
export const DREAM_HOST_TS_DECLARATION = hostDeclaration(["state", "history", "notes"])

const DREAM_CORE = `This is an off-stage request, not the player's line: do not continue the scene or answer in character. Keep the story's long-term notes: what later scenes will need once the turns in <turns> are out of the narrator's sight.
1. Verify. Check the notes the new turns touch, directly or sideways (another name, an object, a consequence), against what the turns now show. When a note was wrong or the story has turned it, rewrite it and keep the turn: what was believed, and what is known now. What one character claims, or a question the story leaves open, stays open: keep both sides rather than settle it.
2. Enrich. Keep what the turns establish and later scenes will need: commitments, how relationships changed, facts about people, places and things, open threads. Leave out what the standing context or <state> already holds, passing moods, a passer-by's small talk, and anything the text does not establish. When nothing of the kind happened, change nothing.
3. Organize. A note is one subject, under a key of one to four names joined by "/", in the story's own language. Keep a subject under the key it already has; when two notes hold one subject, write it under one and forget the other. Point to a related note with [[its/key]]. A longer note opens with where things stand now, then how they came to be; past 16 KiB, split it into linked notes.
A note you write replaces the one under its key whole, so carry over what still holds. \`summary\`: one line of at most 200 characters, enough to tell whether the note is worth opening. \`body\`: the facts, plainly. \`turnRefs\`: the numbers (without #) of the turns it rests on, from <turns> or from the note's own list; never empty. \`forget\`: keys of notes that no longer hold or were merged into another.`

/** A dream in one answer: it rewrites only the notes whose bodies it was shown. */
export const DREAM = `${DREAM_CORE}
Do not rewrite an existing note unless its body is in <note_bodies>.
Answer with one JSON object and nothing else: {"notes":[{"key":string,"summary":string,"body":string,"turnRefs":number[]}],"forget":string[]}. Leave both lists empty when nothing needs keeping.`

/** A dream in the sandbox: it reads what it needs, and rewrites only notes it read whole. */
export const DREAM_CODE = `${DREAM_CORE}
Use \`run_code\` to read what you need: \`host.notes.list/search/read\` for the notes, \`host.history.search/window\` for the earlier turns a note rests on, \`host.state\` for more of the state than <state> shows. Read a note whole before you rewrite it: one you have not read whole in this session cannot be rewritten. Return \`{ kind: "inspect", value }\` to see what you fetched and go on, and \`{ kind: "commit", value: { notes?: [{ key, summary, body, turnRefs }], forget?: string[] } }\` to finish; commit \`{}\` when nothing needs keeping.`

/** The first of a dream's two answers, when the notes are too many to show whole: which to open. */
export const DREAM_PICK = `This is an off-stage request, not the player's line: do not continue the scene or answer in character. The turns in <turns> are new since the story's notes were last kept. From <notes>, pick the notes these turns touch, directly or sideways (another name, an object, a consequence), that should be checked against them or extended.
Answer with one JSON object and nothing else: {"inspect":string[]}, the keys most relevant first; an empty list when none.`

export const HANDOFF = `This is an off-stage request, not the player's line: do not continue the scene or answer in character. The oldest turns of this story are about to leave the narrator's view.
Write \`handoff\`: 2-4 short paragraphs of plain prose, in the story's own language, that carry the story from <story_summary> (when given) through the turns in <turns> up to the latest one: where things stand, who is present and how they feel, the tensions and promises still open. It replaces those turns for the narrator, so keep what the next scene needs and nothing it will not. Never list event ids or state keys.
Answer with one JSON object and nothing else: {"handoff":string}.`

const LOOKUP_CRITERIA =
  "When a catalog line carries [judge: ...], select it if <recent_scenes> and <input> satisfy that criterion; otherwise select entries (and any dormant notes in <notes>) that <input> (and player note) names, asks about, or acts on, skipping incidental comparisons and explicitly declined entries."

const LOOKUP_SANDBOX_PROTOCOL =
  'Use `run_code` to inspect lore (`host.lore.catalog/search/read`), branch history (`host.history.recent/search/window`), the kept notes listed in <notes> (`host.notes.list/search/read`), synchronous state (`host.state.*`), or decision probes (`host.decide`). `host.lore.read` is strictly read-only and delivers nothing by itself. Return `{ kind: "inspect", value }` if you need to read retrieved text before deciding, or return'

export const CODE_MODE_PROMPTS = {
  lookupObj: `Choose the context this turn needs. ${LOOKUP_CRITERIA} Return the catalog resource IDs to deliver in \`deliver\` and any note keys from <notes> to recall in \`recallNotes\` (empty arrays when nothing is needed). Never reply to <input>, write dialogue, or continue the story.`,
  lookupCode: `Choose the context this turn needs. ${LOOKUP_CRITERIA} ${LOOKUP_SANDBOX_PROTOCOL} \`{ kind: "commit", value: { deliver?: string[], recallNotes?: string[] } }\` to finish. Only IDs in \`deliver\` and note keys in \`recallNotes\` are delivered to the narrator. Never write dialogue or continue the story.`,
  recordCode:
    'Use `run_code` to update world state from <scene>. Clone `host.state.get()` synchronously (via `structuredClone(host.state.get())`) or read paths with `host.state.pointer(path)`, mutate only fields explicitly established in <scene>, and return `{ kind: "commit", value: { state: nextState, events?: string[] } }` with the full updated state object. Return `{ kind: "inspect", value }` only if you need to inspect large state slices first. Never invent events beyond <scene>.',
} as const
