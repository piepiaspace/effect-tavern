import * as L from "@effect-tavern/runtime/src/log.ts"
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import type { JSX } from "@solidjs/web"
import { createPopoverController, Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { Next, Prev } from "./icons.tsx"
import { plain } from "./prose.tsx"
import { SiblingKind } from "./turn-actions.tsx"
import { apart, lineOf } from "./record.ts"
import { log } from "./turn-state.ts"
import { prose } from "./reading-line.ts"
import { gutter } from "./viewport.ts"

const VersionsPopover = (props: {
  node: Node
  siblings: readonly Node[]
  index: number
  varied: boolean
  busy: boolean
  onGo: (i: number) => void
}) => {
  const all = read(log)
  const told = createMemo(() => apart(props.siblings.map((s) => plain(prose(s)))), { lazy: true })
  const versionsPop = createPopoverController()
  onSettled(() => void versionsPop.open())
  return (
    <Popover controller={versionsPop}>
      <PopoverTrigger class="count" disabled={props.busy}>
        {props.index + 1}/{props.siblings.length}
      </PopoverTrigger>
      <PopoverContent
        id={`versions-${props.node.id}`}
        class="versions"
        aria-label={t("common.view")}
        side="top"
        align="center"
        sideOffset={8}
        collisionPadding={gutter()}
      >
        <For each={props.siblings} keyed={(s) => s.id}>
          {(s, i) => (
            <button
              type="button"
              class="version"
              disabled={props.busy}
              aria-current={s().id === props.node.id ? "true" : undefined}
              onClick={() => {
                versionsPop.close()
                props.onGo(i())
              }}
            >
              <SiblingKind of={s().sibling} class="kind" fallback={<span class="kind" />} />
              <span class="first">{props.varied ? `${lineOf(s())} · ${told()[i()]}` : told()[i()]}</span>
              <Show when={L.below(all(), s().id)}>{(n) => <span class="below">{n()}</span>}</Show>
            </button>
          )}
        </For>
      </PopoverContent>
    </Popover>
  )
}

export const VersionsPicker = (props: {
  node: Node
  siblings: readonly Node[]
  index: number
  varied: boolean
  busy: boolean
  onGo: (i: number) => void
}) => {
  const [armed, setArmed] = createSignal(false)
  const step = (delta: number, label: string, off: boolean, icon: JSX.Element) => (
    <button
      type="button"
      class="icon"
      aria-label={label}
      data-tip=""
      disabled={off}
      onClick={() => props.onGo(props.index + delta)}
    >
      {icon}
    </button>
  )
  return (
    <span class="siblings">
      {step(-1, t("app.prevVersion"), props.busy || props.index === 0, <Prev />)}
      {/* the counter opens the list: which action made each version, its opening, how many nodes follow it */}
      <Show
        when={armed()}
        fallback={
          <button
            type="button"
            class="count"
            disabled={props.busy}
            aria-haspopup="dialog"
            aria-expanded="false"
            onClick={() => setArmed(true)}
          >
            {props.index + 1}/{props.siblings.length}
          </button>
        }
      >
        <VersionsPopover
          node={props.node}
          siblings={props.siblings}
          index={props.index}
          varied={props.varied}
          busy={props.busy}
          onGo={props.onGo}
        />
      </Show>
      {step(1, t("app.nextVersion"), props.busy || props.index === props.siblings.length - 1, <Next />)}
    </span>
  )
}
