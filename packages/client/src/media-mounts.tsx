// The companions that make a story's pictures and sounds by themselves after each turn (#378): a card's stories begin with
// the card's own choice (`Local.mediaAgents`), and a story may set its own over it, none included. One line of keys: the
// Writing page shows it for the story it stands on, or the card where there is none; the play sheet for the story read.
import type { CardId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { CardView, StoryRow } from "@effect-tavern/runtime/src/library.ts"
import { Button } from "@ui-sdk/solid/button"
import { Toggle, ToggleGroup } from "@ui-sdk/solid/toggle"
import { For, Show } from "solid-js"
import { mediaLack, mediaRoles, roleName } from "./agents.ts"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { agents } from "./library.ts"
import { pendingTable } from "./pending.ts"
import { openSettings } from "./settings-navigation.ts"
import { req } from "./route.ts"
import { patchStory, stage, writeLocal } from "./wire.ts"

const pending = pendingTable<readonly string[] | null>()
/** The companions a story has of its own (null: its card's), as last asked. */
const ownMounts = (story: StoryRow) => pending.shown(`story/${story.id}`, story.mediaAgents)
const cardMounts = (view: CardView) => pending.shown(`card/${view.id}`, view.local.mediaAgents ?? []) ?? []
/** The companions at work in a story, its own or its card's; without one, those the card's stories begin with. */
export const mountsOf = (view: CardView, story: StoryRow | undefined): readonly string[] =>
  (story && ownMounts(story)) ?? cardMounts(view)

const saveStory = (id: StoryId, mediaAgents: readonly string[] | null) =>
  pending.ask(`story/${id}`, mediaAgents, () => stage.wrote(patchStory(id, { mediaAgents })))
/** The route writes the card's row whole, so its tags and persona go along. */
const saveCard = (id: CardId, mediaAgents: readonly string[]) =>
  pending.ask(`card/${id}`, mediaAgents, () =>
    writeLocal(id, ({ persona, tags }) =>
      req("PUT /cards/:id/local", { params: { id }, payload: { persona, tags, mediaAgents } }),
    ),
  )

/** Whether there is anyone to mount in a card's stories. */
export const hasMounts = (cardId: string | undefined): boolean => mediaRoles(agents(), cardId).length > 0

export const MediaMounts = (props: {
  view: CardView
  story: StoryRow | undefined
  onFailed: () => void
  /** Leaves for a companion's page; the page itself opens it where none is given. */
  onSetUp?: (agent: string) => void
}) => {
  const roles = read(agents)
  const offered = () => mediaRoles(roles(), props.view.id)
  const mounted = () => mountsOf(props.view, props.story)
  const label = () => t("readings.media")
  const own = () => !!props.story && ownMounts(props.story) !== null
  const save = async (next: readonly string[] | null) => {
    const saved = props.story ? saveStory(props.story.id, next) : saveCard(props.view.id, next ?? [])
    if (!(await saved)) props.onFailed()
  }
  const lacking = () => offered().filter((role) => mounted().includes(role.definition.id) && mediaLack(role))
  const setUp = (agent: string) => (props.onSetUp ? props.onSetUp(agent) : openSettings("agents", agent, "media"))
  return (
    <div class="media-mounts flex flex-wrap items-center justify-end gap-1 min-w-0">
      <Show when={own()}>
        <Button class="btn sm ghost" aria-label={`${label()} · ${t("policy.reset")}`} onClick={() => void save(null)}>
          {t("policy.reset")}
        </Button>
      </Show>
      <For each={lacking()} keyed={(role) => role.definition.id}>
        {(role) => {
          const says = () =>
            `${roleName(role())} · ${t(mediaLack(role()) === "model" ? "readings.noModel" : "readings.noTool")}`
          return (
            <Button
              class="policy-notice max-w-full truncate"
              data-tone="warn"
              aria-label={`${label()} · ${says()}`}
              onClick={() => setUp(role().definition.id)}
            >
              {says()}
            </Button>
          )
        }}
      </For>
      <ToggleGroup
        class="sw-rail flex-wrap max-w-full"
        aria-label={label()}
        multiple
        value={offered()
          .map((role) => role.definition.id)
          .filter((id) => mounted().includes(id))}
        onValueChange={(next) =>
          void save(
            offered()
              .map((r) => r.definition.id)
              .filter((id) => next.includes(id)),
          )
        }
      >
        <For each={offered()} keyed={(role) => role.definition.id}>
          {(role) => (
            <Toggle
              class="sw-rail-item mount relative max-w-full truncate"
              value={role().definition.id}
              aria-label={`${label()} · ${roleName(role())}`}
            >
              {roleName(role())}
            </Toggle>
          )}
        </For>
      </ToggleGroup>
    </div>
  )
}
