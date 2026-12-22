// Each stage presents a fixed subset of the same startup readers. No empty probes for absent SDK inputs.
import { loopTool, type LoopTool, type ToolContext } from "@effect-tavern/provider/src/tools.ts"
import { Schema } from "effect"
import type { StageView } from "../context-engine/stage-view.ts"
import { NodeId } from "../ids.ts"
import type { ExecutableStage } from "../plan.ts"

const probe = <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>>(
  schema: S,
  description: string,
  read: (input: S["Type"], ctx: ToolContext) => unknown,
): LoopTool => ({
  ...loopTool(schema, description, async (input, ctx) => {
    try {
      return { ok: true, value: read(input, ctx) }
    } catch (error) {
      return { ok: false, code: "unavailable", message: error instanceof Error ? error.message : String(error) }
    }
  }),
  probe: true,
})

const query = { query: Schema.String, limit: Schema.optionalKey(Schema.Int) }
const LoreCatalogInput = Schema.Struct({ query: Schema.optionalKey(Schema.String) })
const LoreSearchInput = Schema.Struct(query)
const LoreReadInput = Schema.Struct({ ids: Schema.Array(Schema.String) })
const HistoryRecentInput = Schema.Struct({ count: Schema.optionalKey(Schema.Int) })
const HistorySearchInput = Schema.Struct({
  ...query,
  cursor: Schema.optionalKey(Schema.String),
  outsideWindowOnly: Schema.optionalKey(Schema.Boolean),
})
const HistoryReadInput = Schema.Struct({ nodeIds: Schema.Array(NodeId) })
const NotesListInput = Schema.Struct({ prefix: Schema.optionalKey(Schema.String) })
const NotesReadInput = Schema.Struct({ keys: Schema.Array(Schema.String) })
const StateReadInput = Schema.Struct({ pointer: Schema.optionalKey(Schema.String) })
const StateDiffInput = Schema.Struct({ sinceNodeId: Schema.optionalKey(Schema.NullOr(NodeId)) })

// Leave room for the provider's JSON envelope.
const page = 15_000
export const stageTools = (
  stage: ExecutableStage,
  { lore, history, notes, state }: StageView,
  readNotes?: Set<string>,
) => {
  const tools: Record<string, LoopTool> = {}
  const on = (...stages: ExecutableStage[]) => stages.includes(stage)
  if (lore) {
    if (on("narrate"))
      tools.lore_catalog = probe(
        LoreCatalogInput,
        "List readable lore, or matching entries for a large catalog.",
        ({ query }) => lore.catalog(query ?? ""),
      )
    if (on("lookup", "narrate", "theater"))
      tools.lore_search = probe(LoreSearchInput, "Find lore entries and section IDs.", ({ query, limit }) =>
        lore.search(query, "all", Math.max(1, Math.min(limit ?? 8, 16))),
      )
    if (on("lookup", "narrate", "polish", "theater"))
      tools.lore_read = {
        ...loopTool(
          LoreReadInput,
          "Read up to eight accessible entries by resource ID. No disclosure.",
          async ({ ids }) => lore.peek(ids),
        ),
        probe: true,
      }
  }
  if (history) {
    if (on("record", "polish"))
      tools.history_recent = probe(HistoryRecentInput, "Read recent scenes in order.", ({ count }) =>
        history.recent(count, page),
      )
    if (on("lookup", "narrate", "theater", "dream")) {
      tools.history_search = probe(
        HistorySearchInput,
        "Search this branch. Follow nextCursor for more hits.",
        ({ query, ...options }) => ({
          ...history.search(query, { ...options, maxBytes: page }),
          window: history.windowInfo(),
        }),
      )
      tools.history_read = probe(HistoryReadInput, "Read up to eight turns on this branch by node ID.", ({ nodeIds }) =>
        history.read(nodeIds),
      )
    }
  }
  if (notes) {
    if (on("narrate", "theater"))
      tools.notes_list = probe(NotesListInput, "List notes under a key prefix.", ({ prefix }) => notes.list(prefix))
    if (!on("polish"))
      tools.notes_read = probe(
        NotesReadInput,
        "Read notes by key. Request fewer keys if truncated.",
        ({ keys }, ctx) => {
          const result = notes.read(keys, page)
          if (readNotes)
            ctx.onAccepted?.(() => {
              for (const n of result) if (!n.truncated) readNotes.add(n.key)
            })
          return result
        },
      )
  }
  if (state) {
    if (on("record", "narrate", "theater"))
      tools.state_read = probe(StateReadInput, "Read current state or one JSON pointer.", ({ pointer }) => {
        const value = state.current(pointer)
        if (value === undefined) throw new Error("Unknown state pointer")
        return pointer ? value : { state: value, derived: state.derived }
      })
    if (on("lookup", "record", "narrate", "dream"))
      tools.state_diff = probe(
        StateDiffInput,
        "Read changes since a branch node. Omit for the last turn, null for the start.",
        ({ sinceNodeId }) => state.diff(sinceNodeId),
      )
  }
  return tools
}
