// A stage owns the reader, and the player is always one key from the reader beneath it and one key back. Under default
// chrome that key sits with the reader's own keys (the strip under 72rem, the stage card's corner above it); under
// minimal chrome the window is the stage's but for one small capsule holding it, the run in flight and its Stop, and the
// Inspector, while no page covers the reader (shell.tsx `bare`). Leaving is the player's, per story and on this client
// alone: neither the card nor the story keeps it.
import { effectiveChrome } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { NodeId } from "@effect-tavern/runtime/src/ids.ts"
import { createMemo, createSignal, Show } from "solid-js"
import { inRoot } from "../atom.ts"
import { read } from "../bridge.ts"
import { t } from "../i18n.ts"
import { Chat, Probe, Stage, Stop } from "../icons.tsx"
import { open } from "../pages.ts"
import { page } from "../tab-state.ts"
import { Tip } from "../tooltip.tsx"
import { turn } from "../turn.ts"
import { working } from "../turn-state.ts"
import { wide } from "../viewport.ts"
import { readerHead, readerStage } from "./head-views.tsx"

const [left, setLeft] = createSignal<ReadonlySet<string>>(new Set())
const shown = read(page)
/** The reader's story while it has a stage to show, and that stage's chrome. */
const staged = inRoot(() =>
  createMemo(
    () => {
      const views = readerStage()
      if (!views.length) return null
      return {
        story: readerHead.storyId(),
        chrome: views.some((v) => effectiveChrome(v) === "minimal") ? ("minimal" as const) : ("default" as const),
      }
    },
    { equals: (a, b) => a?.story === b?.story && a?.chrome === b?.chrome },
  ),
)

/** The stage's chrome while the reader's story shows its stage, else none: the player left it, or it has none. */
export const stageShown = () => {
  const s = staged()
  return s && !left().has(s.story) ? s.chrome : undefined
}

/** The player left this story's stage for the reader beneath it. */
const leftStage = (story: string): boolean => left().has(story)

const toggle = () => {
  const s = staged()
  if (!s) return
  setLeft((was) => {
    const next = new Set(was)
    if (!next.delete(s.story)) next.add(s.story)
    return next
  })
}

/** The window is the stage's but for its capsule: a minimal stage shows, and no page covers the reader. */
export const bare = (): boolean => stageShown() === "minimal" && shown() === "reader"

/** The way between the stage and the reader beneath it, with the reader's keys while the story has a stage. */
export const StageKey = () => (
  <Show when={staged()}>
    {(s) => (
      <Tip
        label={leftStage(s().story) ? t("side.returnToStage") : t("side.leaveStage")}
        class={{ icon: true, sm: wide() }}
        onClick={toggle}
      >
        <Show when={leftStage(s().story)} fallback={<Chat />}>
          <Stage />
        </Show>
      </Tip>
    )}
  </Show>
)

/** A minimal stage's one piece of host chrome, in its corner: the run in flight and its Stop while there is one, the
 *  Inspector on the node the stage stands on (none on an empty story), and the way to the reader. */
export const StageCapsule = (props: { readonly node: NodeId | undefined }) => {
  const busy = read(working)
  return (
    <div class="stage-capsule" role="group" aria-label={t("side.stageControls")}>
      <Show when={busy()}>
        <i class="busy-dot" role="status" aria-label={t("side.storyBusy")} />
        <Tip label={t("composer.stop")} class="icon sm" onClick={() => void turn.stop()}>
          <Stop />
        </Tip>
      </Show>
      <Show when={props.node !== undefined}>
        <Tip label={t("side.inspector")} class="icon sm" onClick={() => open({ inspect: props.node! })}>
          <Probe />
        </Tip>
      </Show>
      <Tip label={t("side.leaveStage")} class="icon sm" onClick={toggle}>
        <Chat />
      </Tip>
    </div>
  )
}
