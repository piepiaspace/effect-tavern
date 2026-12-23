// A stage owns the reader, and the player is always one key from the reader beneath it and one key back, once the story
// has begun: on its first frame there is nothing beneath to read, and a line sent from there would start the story past
// the opening the stage gives it. Under default chrome that key sits with the reader's own keys (the strip under 72rem,
// the stage card's corner above it); under minimal chrome the window is the stage's but for one capsule in its corner
// that holds all the player's ways about (`StageCapsule`), while no page covers the reader (shell.tsx `bare`). Leaving is
// the player's, per story and on this client alone: neither the card nor the story keeps it.
import { effectiveChrome } from "@effect-tavern/runtime/src/frontend/schema.ts"
import type { JSX } from "@solidjs/web"
import { createEffect, createMemo, createSignal, Show } from "solid-js"
import { inRoot } from "../atom.ts"
import { read } from "../bridge.ts"
import { t } from "../i18n.ts"
import { Chat, Stage, Stop } from "../icons.tsx"
import { StageFailures } from "../reader-foot.tsx"
import { path } from "../reading-line.ts"
import { page } from "../tab-state.ts"
import { Tip } from "../tooltip.tsx"
import { leadKind, settleKind, TurnStatus } from "../turn-status.tsx"
import { turn } from "../turn.ts"
import { draft, draftText, settling, stage, working } from "../turn-state.ts"
import { wide } from "../viewport.ts"
import { readerHead, readerStage } from "./head-views.tsx"

const [left, setLeft] = createSignal<ReadonlySet<string>>(new Set())
const line = read(path)
const running = read(working)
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

/** The stage opens the story and no run has begun it: no turn on the line and none on its way. */
const opening = (): boolean => line().length === 0 && !running()

/** The player left this story's stage for the reader beneath it. */
const leftStage = (story: string): boolean => !opening() && left().has(story)

/** The stage's chrome while the reader's story shows its stage, else none: the player left it, or it has none. */
export const stageShown = () => {
  const s = staged()
  return s && !leftStage(s.story) ? s.chrome : undefined
}

const setAway = (story: string, away: boolean) =>
  setLeft((was) => {
    if (was.has(story) === away) return was
    const next = new Set(was)
    if (away) next.add(story)
    else next.delete(story)
    return next
  })
// back on its first frame (a checkout of the empty line), the story is the stage's again and stays so as it begins anew
inRoot(() =>
  createEffect(
    () => (opening() ? staged()?.story : undefined),
    (story) => {
      if (story !== undefined) setAway(story, false)
    },
  ),
)

/** The window is the stage's but for its capsule: a minimal stage shows, and no page covers the reader. */
export const bare = (): boolean => stageShown() === "minimal" && shown() === "reader"

/** The way between the stage and the reader beneath it, with the reader's keys while the story has a stage. */
export const StageKey = (props: { readonly small?: boolean }) => (
  <Show when={!opening() && staged()}>
    {(s) => (
      <Tip
        label={leftStage(s().story) ? t("side.returnToStage") : t("side.leaveStage")}
        class={{ icon: true, sm: props.small ?? wide() }}
        onClick={() => setAway(s().story, !leftStage(s().story))}
      >
        <Show when={leftStage(s().story)} fallback={<Chat />}>
          <Stage />
        </Show>
      </Tip>
    )}
  </Show>
)

/** A minimal stage's one piece of host chrome, in its corner: the run in flight (what it is at, until its prose comes and
 *  the stage shows that itself) with its Stop, then the shell's keys as it hands them in, then the way to the reader. A
 *  run that failed or was cut off, and a turn that landed with a failed stage, are said under it. */
export const StageCapsule = (props: { readonly children: JSX.Element }) => {
  const phase = read(stage)
  const ghost = read(draft)
  const prose = read(draftText)
  const status = () => {
    if (settling(phase())) return settleKind(phase())
    if (prose()) return undefined
    const d = ghost()
    const looking = phase() === "lookup" || phase() === "direct" // said by its phase, a draft up or not
    return d || looking ? leadKind(phase(), d ?? {}) : undefined
  }
  return (
    <div class="stage-corner">
      <div class="stage-capsule" role="group" aria-label={t("side.stageControls")}>
        <Show when={running()}>
          <Show when={status()} fallback={<i class="busy-dot" role="status" aria-label={t("side.storyBusy")} />}>
            {(kind) => <TurnStatus kind={kind()} variant="pill" />}
          </Show>
          <Tip label={t("composer.stop")} class="icon sm" onClick={() => void turn.stop()}>
            <Stop />
          </Tip>
        </Show>
        {props.children}
        <StageKey small />
      </div>
      <StageFailures />
    </div>
  )
}
