// Pure zero-dependency prompt & TypeScript host API constants for off-stage Code Mode (browser-safe).

export const HOST_TS_DECLARATION = `declare namespace host {
  namespace state {
    function get(): Readonly<State>;
    function pointer(path: string): unknown;
    function derived(): Readonly<Record<string, unknown>>;
    function notebook(): Readonly<StageNotebook> | undefined;
  }
  namespace lore {
    function catalog(): Promise<ReadonlyArray<{ resourceId: string; title: string; summary?: string; resident?: true; sections?: ReadonlyArray<{ resourceId: string; title: string; summary?: string }> }>>;
    function search(query: string, limit?: number): Promise<ReadonlyArray<{ resourceId: string; title: string; summary?: string; resident?: true; sections?: ReadonlyArray<{ resourceId: string; title: string }> }>>;
    function read(ids: ReadonlyArray<string>): Promise<Record<string, string>>;
  }
  namespace history {
    function recent(turns?: number): Promise<ReadonlyArray<{ nodeId: number; turn: number; input: string; prose: string }>>;
    function search(query: string, opts?: number | { limit?: number; cursor?: string; maxBytes?: number }): Promise<{ anchorNodeId: number | null; hits: ReadonlyArray<{ nodeId: number; turn: number; kind: "input" | "note" | "reply"; snippet: string }>; nextCursor?: string; truncated: boolean }>;
    function window(aroundNodeId: number, opts?: { before?: number; after?: number; maxBytes?: number }): Promise<{ anchorNodeId: number | null; aroundNodeId: number; turns: ReadonlyArray<{ nodeId: number; turn: number; input: string; note?: string; prose: string; truncated?: boolean }>; truncated: boolean }>;
  }
  function decide(
    questions: Record<string, { type: "boolean"; instructions: string; criteria?: { true?: string; false?: string } } | { type: "choice"; instructions: string; criteria: Record<string, string | null> } | { type: "score"; instructions: string; criteria: readonly [string, string, ...string[]] }>,
    context?: Record<string, string>,
  ): Promise<Record<string, unknown> | null>;
}`

export const CODE_MODE_PROMPTS = {
  lookupObj:
    "Choose the context this turn needs: when a catalog line carries [judge: ...], select it if <recent_scenes> and <input> satisfy that criterion; otherwise select entries that <input> names, asks about or acts on. Return the resource IDs to deliver in `deliver` (empty array when nothing is needed). Use the player note as well as the line. Skip incidental comparisons and explicitly declined entries; never reply to <input>, write dialogue, or continue the story.",
  lookupDirectObj:
    "Choose the context this turn needs in `deliver` (empty array when nothing is needed): when a catalog line carries [judge: ...], select it if <recent_scenes> and <input> satisfy that criterion; otherwise select entries that <input> names, asks about or acts on (skip incidental comparisons and explicitly declined entries). Set a brief `nextDirection` only when the playbook, rules, recent scenes, recalled context, or state call for guidance. Follow the player's lead when they redirect the scene; leave `nextDirection` unset (or empty string) for an ordinary continuation. Never write dialogue or continue the story.",
  lookupCode:
    'Choose the context this turn needs: when a catalog line carries [judge: ...], select it if <recent_scenes> and <input> satisfy that criterion; otherwise select entries that <input> (and player note) names, asks about or acts on, skipping incidental comparisons and explicitly declined entries. Use `run_code` to inspect lore (`host.lore.catalog/search/read`), branch history (`host.history.recent/search/window`), synchronous state (`host.state.*`), or decision probes (`host.decide`). `host.lore.read` is strictly read-only and delivers nothing by itself. Return `{ kind: "inspect", value }` if you need to read retrieved text before deciding, or return `{ kind: "commit", value: { deliver?: string[] } }` to finish. Only IDs in `deliver` are delivered to the narrator. Never write dialogue or continue the story.',
  lookupDirectCode:
    'Choose the context this turn needs (when a catalog line carries [judge: ...], select it if <recent_scenes> and <input> satisfy that criterion; otherwise select entries that <input> names, asks about or acts on, skipping incidental comparisons and explicitly declined entries), and set a brief `nextDirection` only when the playbook, rules, recent scenes, recalled context, or state call for guidance (follow the player\'s lead on redirections; omit or pass `null` on an ordinary continuation). Use `run_code` to inspect lore (`host.lore.catalog/search/read`), branch history (`host.history.recent/search/window`), synchronous state (`host.state.*`), or decision probes (`host.decide`). `host.lore.read` is strictly read-only and delivers nothing by itself. Return `{ kind: "inspect", value }` if you need to read retrieved text before deciding, or return `{ kind: "commit", value: { deliver?: string[], nextDirection?: string | null } }` to finish. Only IDs in `deliver` are delivered to the narrator. Never write dialogue or continue the story.',
  directCode:
    'Use `run_code` to inspect synchronous state (`host.state.*`), lore (`host.lore.*`), branch history (`host.history.*`), or decision probes (`host.decide`). Return `{ kind: "inspect", value }` to examine fetched excerpts in the next step, or `{ kind: "commit", value: { nextDirection?: string | null } }` to finish (omit or pass `null` for `nextDirection` on an ordinary continuation). Never write dialogue or narrate.',
  sleepCode:
    'Use `run_code` to inspect synchronous state (`host.state.*`), `host.lore.*`, `host.history.*`, and `host.decide` as needed. Return `{ kind: "inspect", value }` to examine fetched excerpts in the next step, or `{ kind: "commit", value: { nextDirection?, beats?, offscreen?, motifs? } }` to finish. Leave fields unset on quiet turns; never invent activity to fill a field.',
  recordCode:
    'Use `run_code` to update world state from <scene>. Clone `host.state.get()` synchronously (via `structuredClone(host.state.get())`) or read paths with `host.state.pointer(path)`, mutate only fields explicitly established in <scene>, and return `{ kind: "commit", value: { state: nextState, events?: string[] } }` with the full updated state object. Return `{ kind: "inspect", value }` only if you need to inspect large state slices first. Never invent events beyond <scene>.',
} as const
