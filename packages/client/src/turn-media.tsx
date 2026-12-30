// What a turn's media companions made and are making (runtime pipeline/stages/media.ts), apart from the turn: a picture
// stands in the prose (prose.tsx), a sound on a line of its own under it, and whoever is at work says so there, with a way
// to call them off. None of it holds the composer or the turn's other actions.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import { createMemo, For, Show } from "solid-js"
import { roleName, roleOf } from "./agents.ts"
import { registry } from "./atom.ts"
import { read } from "./bridge.ts"
import { AudioLine } from "./external-media.tsx"
import { t } from "./i18n.ts"
import { Close, Die } from "./icons.tsx"
import { agents, making, stories } from "./library.ts"
import { cancelMedia, makeMedia } from "./story-wire.ts"
import { notify } from "./toast.ts"
import type { Id } from "./turn-state.ts"
import { Orb } from "./turn-status.tsx"

/** A companion by its name; one whose card is gone by its id. */
export const agentName = (id: string): string => {
  const role = roleOf(agents(), id)
  return role ? roleName(role) : id
}
/** Whether a companion is at work on `item` of a turn, or, with none named, on anything of it. */
export const isMaking = (node: Id, agent: string, item?: string): boolean =>
  making().some(
    (job) =>
      job.node === node && job.agent === agent && (job.item === undefined || item === undefined || job.item === item),
  )

const inStory = (run: (story: StoryId) => Promise<void>, failed: () => string): void => {
  const story = registry.get(stories)?.current
  if (story != null) run(story).catch(() => notify.error(failed()))
}
export const make = (node: Id, agent: string, item?: string): void =>
  inStory(
    (story) => makeMedia(story, node, agent, item),
    () => t("readings.makeFailed"),
  )

export const MakeAgain = (props: { node: Id; agent: string; item: string; small?: boolean }) => (
  <button
    type="button"
    class={{ icon: true, sm: !!props.small }}
    aria-label={t("readings.makeAgain", { name: agentName(props.agent) })}
    disabled={isMaking(props.node, props.agent, props.item)}
    onClick={() => make(props.node, props.agent, props.item)}
  >
    <Die />
  </button>
)

export const TurnMedia = (props: { node: Node }) => {
  const all = read(making)
  const audio = createMemo(() => props.node.media?.audio ?? [], { equals: sameValue })
  const jobs = createMemo(() => all().filter((job) => job.node === props.node.id), { equals: sameValue })
  return (
    <Show when={audio().length || jobs().length}>
      <div class="turn-media">
        <For each={audio()} keyed={(m) => m.itemId}>
          {(m) => (
            <div class="turn-sound">
              <AudioLine src={m().url} label={m().label || agentName(m().agent)} />
              <MakeAgain small node={props.node.id} agent={m().agent} item={m().itemId} />
            </div>
          )}
        </For>
        <For each={jobs()} keyed={(job) => `${job.agent}/${job.item ?? ""}`}>
          {(job) => {
            const says = () => t("readings.making", { name: agentName(job().agent) })
            return (
              <div class="turn-making">
                <span class="turn-status" role="status">
                  <Orb state="shaping" />
                  <span class="turn-status-text">{says()}</span>
                  <Show when={job().label}>{(label) => <span class="truncate">{label()}</span>}</Show>
                </span>
                <button
                  type="button"
                  class="icon sm"
                  aria-label={`${t("common.cancel")} · ${says()}`}
                  onClick={() =>
                    inStory(
                      (story) => cancelMedia(story, job()),
                      () => t("common.actionFailed"),
                    )
                  }
                >
                  <Close />
                </button>
              </div>
            )
          }}
        </For>
      </div>
    </Show>
  )
}
