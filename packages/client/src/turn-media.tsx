// What a turn's media companions made and are making (runtime pipeline/stages/media.ts), apart from the turn: a picture
// stands in the prose (prose.tsx), a sound on a line of its own under it, whoever is at work says so there, with a way to
// call them off, and a run that failed says why, with the way on. A made item can be made again or taken off its turn.
// None of it holds the composer or the turn's other actions, and none waits on a turn in flight.
import type { NodeMedia } from "@effect-tavern/runtime/src/generated-media.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { MediaFailure } from "@effect-tavern/runtime/src/library.ts"
import type { Failure, TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import { createMemo, For, Match, Show, Switch } from "solid-js"
import { mediaLack, roleName, roleOf } from "./agents.ts"
import { registry } from "./atom.ts"
import { read } from "./bridge.ts"
import { ask } from "./controls.tsx"
import { AudioLine } from "./external-media.tsx"
import { failureBrief } from "./failure.ts"
import { t } from "./i18n.ts"
import { Close, Die, Trash, Warning } from "./icons.tsx"
import { agents, making, mediaFailures, stories } from "./library.ts"
import { open } from "./pages.ts"
import { openSettings } from "./settings-navigation.ts"
import { Analyze, Failed } from "./stage-failures.tsx"
import { cancelMedia, makeMedia, removeMedia } from "./story-wire.ts"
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

const joined = (...parts: readonly (string | undefined)[]) => parts.filter(Boolean).join(" · ")
/** One made item as no other on the page is named: its turn, what it is, and its place among the turn's own. */
export const mediaName = (n: number, media: NodeMedia | undefined, itemId: string): string => {
  const at = (list: readonly object[] | undefined) =>
    (list ?? []).filter((m) => "itemId" in m).findIndex((m) => "itemId" in m && m.itemId === itemId)
  const picture = at(media?.illustrations)
  if (picture >= 0) return t("readings.pictureOf", { n, i: picture + 1 })
  return t("readings.soundOf", { n, i: Math.max(at(media?.audio), 0) + 1 })
}

/** What there is to do with a made item: have it made again, or take it off its turn. */
export const MediaActs = (props: { node: Node; n: number; agent: string; item: string; small?: boolean }) => {
  const name = () => mediaName(props.n, props.node.media, props.item)
  const remove = () => {
    const { id } = props.node
    const { item } = props
    ask(t("readings.confirmRemoveMedia", { name: name() }), () =>
      inStory(
        (story) => removeMedia(story, id, item),
        () => t("common.actionFailed"),
      ),
    )
  }
  return (
    <>
      <button
        type="button"
        class={{ icon: true, sm: !!props.small }}
        aria-label={t("readings.makeAgain", { name: name() })}
        disabled={isMaking(props.node.id, props.agent, props.item)}
        onClick={() => make(props.node.id, props.agent, props.item)}
      >
        <Die />
      </button>
      <button
        type="button"
        class={{ icon: true, sm: !!props.small }}
        aria-label={t("readings.removeMedia", { name: name() })}
        onClick={remove}
      >
        <Trash />
      </button>
    </>
  )
}

/** A companion's run that failed: who and why, then the way on, which is the setting it lacks or another go, and the
 *  call itself where one was made. */
const MediaFault = (props: { node: Node; n: number; failure: MediaFailure; newest: boolean }) => {
  const shelf = read(stories)
  const lack = () => {
    const role = roleOf(agents(), props.failure.agent)
    return role && mediaLack(role)
  }
  /** A fault of the harness's own says nothing but where it is logged: which story, and when. */
  const error = (): Failure => {
    const story = shelf()?.current
    return { ...props.failure.failure, at: props.failure.at, ...(story != null && { story }) }
  }
  const item = () =>
    props.failure.item === undefined ? undefined : mediaName(props.n, props.node.media, props.failure.item)
  const who = () => agentName(props.failure.agent)
  const label = (act: string) => joined(act, item() ?? t("readings.turnOf", { n: props.n }), who())
  return (
    <aside class="settlement" role="group" aria-label={label(t("readings.mediaFailed"))}>
      <Warning aria-hidden="true" />
      <div class="body">
        <p>{joined(who(), item())}</p>
        <p class="detail">
          <Switch fallback={<Failed error={error()} task={{ agent: props.failure.agent, work: "media" }} />}>
            <Match when={lack()}>
              {(what) => <>{t(what() === "model" ? "readings.noModel" : "readings.noTool")}</>}
            </Match>
            <Match when={props.failure.failure.code === "upstream"}>
              <span class="failure-brief" data-selectable>
                {failureBrief(props.failure.failure)}
              </span>
            </Match>
          </Switch>
        </p>
      </div>
      <div class="btns">
        <Show when={props.failure.callSeq !== undefined}>
          {/* an analysis is of the node's last failed call; an earlier one is read where all of them are */}
          <Show
            when={props.newest}
            fallback={
              <button
                type="button"
                class="btn sm ghost"
                aria-label={label(t("promptTree.jumpInspector"))}
                onClick={() => open({ inspect: props.node.id })}
              >
                {t("promptTree.jumpInspector")}
              </button>
            }
          >
            <Analyze node={props.node.id} label={label(t("chat.incident"))} />
          </Show>
        </Show>
        <Show
          when={lack()}
          fallback={
            <button
              type="button"
              class="btn sm"
              disabled={isMaking(props.node.id, props.failure.agent, props.failure.item)}
              aria-label={label(t("common.retry"))}
              onClick={() => make(props.node.id, props.failure.agent, props.failure.item)}
            >
              {t("common.retry")}
            </button>
          }
        >
          <button
            type="button"
            class="btn sm"
            aria-label={label(t("readings.setUp"))}
            onClick={() => openSettings("agents", props.failure.agent, "media")}
          >
            {t("readings.setUp")}
          </button>
        </Show>
      </div>
    </aside>
  )
}
/** What failed of a turn's media, whoever draws the turn. */
export const MediaFaults = (props: { node: Node; n: number }) => {
  const all = read(mediaFailures)
  const failures = createMemo(() => all().filter((f) => f.node === props.node.id), { equals: sameValue })
  const newest = () => Math.max(...failures().map((f) => f.callSeq ?? -1))
  return (
    <For each={failures()} keyed={(f) => `${f.agent}/${f.item ?? ""}/${f.at}`}>
      {(f) => <MediaFault node={props.node} n={props.n} failure={f()} newest={f().callSeq === newest()} />}
    </For>
  )
}

export const TurnMedia = (props: { node: Node; n: number }) => {
  const all = read(making)
  const audio = createMemo(() => props.node.media?.audio ?? [], { equals: sameValue })
  const jobs = createMemo(() => all().filter((job) => job.node === props.node.id), { equals: sameValue })
  return (
    <>
      <Show when={audio().length || jobs().length}>
        <div class="turn-media">
          <For each={audio()} keyed={(m) => m.itemId}>
            {(m) => (
              <div class="turn-sound">
                <AudioLine src={m().url} label={joined(mediaName(props.n, props.node.media, m().itemId), m().label)} />
                <MediaActs small node={props.node} n={props.n} agent={m().agent} item={m().itemId} />
              </div>
            )}
          </For>
          <For each={jobs()} keyed={(job) => `${job.agent}/${job.item ?? ""}`}>
            {(job) => {
              const says = () => t("readings.making", { name: agentName(job().agent) })
              const what = () => {
                const { item } = job()
                return item === undefined
                  ? t("readings.turnOf", { n: props.n })
                  : mediaName(props.n, props.node.media, item)
              }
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
                    aria-label={joined(t("common.cancel"), what(), says())}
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
      <MediaFaults node={props.node} n={props.n} />
    </>
  )
}
