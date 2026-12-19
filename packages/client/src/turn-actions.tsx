// What a turn's row offers beside its Record pill: the sibling actions (Swipe, Reword, Edit, Copy) and the mark of a
// version's kind, the stage menu and the settle key, and 小剧场's demand menu with the reason a demand failed.
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { type JSX } from "@solidjs/web"
import { createMenuController, Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu"
import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js"
import { registry } from "./atom.ts"
import { read } from "./bridge.ts"
import { storyCard } from "./card-view.ts"
import { compiledOf } from "./card-state.ts"
import { copyText } from "./host.ts"
import { type Key, t } from "./i18n.ts"
import { Aside, Check, Copy, Edit, More, Reword, Swipe } from "./icons.tsx"
import { dismiss } from "./story-events.ts"
import { isUnsettledHead } from "./reading-line.ts"
import { demandable, type Declared } from "./record.ts"
import { Failed, narratesAgain } from "./stage-failures.tsx"
import { turn } from "./turn.ts"
import { editing, error, type Id, isDemanded, isErrorNode, stageNames, working } from "./turn-state.ts"

/** The version action shown in the reader and timeline. */
export const SiblingKind = (props: { of: Node["sibling"]; class?: string; fallback?: JSX.Element }) => (
  <Switch fallback={props.fallback}>
    <Match when={props.of === "swipe"}>
      <Swipe class={props.class} aria-label={t("common.swipe")} />
    </Match>
    <Match when={props.of === "reword"}>
      <Reword class={props.class} aria-label={t("common.reword")} />
    </Match>
    <Match when={props.of === "edit"}>
      <Edit class={props.class} aria-label={t("common.edit")} />
    </Match>
  </Switch>
)

const StageMenuPopup = (props: { node: Node; n: number; polish: boolean; record: boolean; autoOpen?: boolean }) => {
  const ctrl = createMenuController()
  onSettled(() => {
    if (props.autoOpen) void ctrl.open()
  })
  return (
    <Menu
      controller={ctrl}
      presentation="auto"
      onAction={(id) => {
        if (id === "restore") turn.skipStage(props.node.id, "polish")
        if (id === "polish" || id === "record") turn.runStage(props.node.id, id)
      }}
    >
      <MenuTrigger class="icon" aria-label={t("readings.stagesOf", { n: props.n })} data-tip="">
        <More />
      </MenuTrigger>
      <MenuContent class="popup-list" side="top" align="end" sideOffset={4}>
        <MenuItem class="item" value="polish" disabled={!props.polish}>
          {t("readings.repolish")}
        </MenuItem>
        <MenuItem class="item" value="restore" disabled={!props.node.canUnpolish}>
          {t("readings.restoreProse")}
        </MenuItem>
        <MenuItem class="item" value="record" disabled={!props.record}>
          {t("readings.recalculate")}
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}

export const SettleTurn = (props: { node: Node }) => {
  const busy = read(working)
  const record = () => !!props.node.stages?.record || !compiledOf(storyCard.current?.state).isEmpty
  return (
    <Show
      when={
        !busy() &&
        (props.node.input.text || props.node.input.note || props.node.input.invoke?.length) &&
        record() &&
        isUnsettledHead(props.node.id)
      }
    >
      <button type="button" class="btn ghost sm" onClick={() => turn.runStage(props.node.id, "record")}>
        {t("readings.settleTurn")}
      </button>
    </Show>
  )
}

export const StageMenu = (props: { node: Node; n: number; lazy?: boolean; menuOnly?: boolean }) => {
  const busy = read(working)
  const [armed, setArmed] = createSignal(false)
  const polish = () =>
    props.node.canUnpolish ||
    !!props.node.stages?.polish ||
    !!storyCard.current?.layer.lexicon?.some((e) => e.enabled !== false)
  const record = () => !!props.node.stages?.record || !compiledOf(storyCard.current?.state).isEmpty
  return (
    <Show
      when={
        !busy() &&
        (props.node.input.text || props.node.input.note || props.node.input.invoke?.length) &&
        (polish() || record())
      }
    >
      <Show when={!props.menuOnly && isUnsettledHead(props.node.id)}>
        <button type="button" class="btn ghost sm" onClick={() => turn.runStage(props.node.id, "record")}>
          {t("readings.settleTurn")}
        </button>
      </Show>
      <Show
        when={!props.lazy || armed()}
        fallback={
          <button
            type="button"
            class="icon"
            aria-label={t("readings.stagesOf", { n: props.n })}
            data-tip=""
            aria-haspopup="menu"
            aria-expanded="false"
            onClick={() => setArmed(true)}
          >
            <More />
          </button>
        }
      >
        <StageMenuPopup node={props.node} n={props.n} polish={polish()} record={record()} autoOpen={armed()} />
      </Show>
    </Show>
  )
}

/** The sibling actions on a node: Swipe (the turn again), Reword (the same turn from narrate, keeping
 *  this turn's deliveries and direction), Edit (the prose editable in place, App.tsx `Editor`), and Copy (the prose
 *  onto the clipboard). Shown at the end of the row under each turn's prose (App.tsx `Section`'s footer, after the
 *  Record pill and the version count), the way the line's bubble shows its own (reader.css). 小剧场 is not one of them
 *  (`Demand`). */
export const Rewrite = (props: {
  rerun: boolean // the turn has an input to run the narrator from again; an opening has not, only Edit & Copy show
  node: Id
  text: string
  extra?: JSX.Element
}) => {
  const busy = read(working)
  const [copied, setCopied] = createSignal(false)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  const copy = () =>
    void copyText(props.text).then((ok) => {
      if (!ok) return
      setCopied(true)
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => setCopied(false), 1200)
    })
  const act = (label: Key, run: () => void, icon: JSX.Element) => (
    <button type="button" class="icon" aria-label={t(label)} data-tip="" onClick={run}>
      {icon}
    </button>
  )
  return (
    <Show when={!busy()}>
      <span class="spacer" />
      <span class="acts" role="toolbar" aria-label={t("readings.turnActions")}>
        <Show when={props.rerun}>
          {act("common.swipe", () => turn.swipe(props.node), <Swipe />)}
          {act("common.reword", () => turn.reword(props.node), <Reword />)}
        </Show>
        {act(
          "common.edit",
          () => registry.set(editing, registry.get(editing) === props.node ? null : props.node),
          <Edit />,
        )}
        <button
          type="button"
          class="icon"
          aria-label={t("common.copy")}
          data-tip=""
          disabled={!props.text}
          onClick={copy}
        >
          <Show when={copied()} fallback={<Copy />}>
            <Check />
          </Show>
        </button>
        {props.extra}
      </span>
    </Show>
  )
}

/** 小剧场 in a turn's row, beside the Record pill: a menu of the theater products the node can still be asked for (the
 *  `demand` action: one record call over the node's scene, the answer kept on the node, no turn), named by the card;
 *  nothing to ask for, no button. Not a sibling action (the demand runs no narrate). A failed demand has no draft to
 *  carry its ghost: the reason shows after the menu in the row of the node that asked (turn-state.ts `demanded`, set by the
 *  menu and by a theater block's dice alike), until the next action clears it. */
const DemandMenu = (props: {
  node: Node
  n: number
  demands: readonly { value: Declared["id"]; label: string }[]
  busy: boolean
  autoOpen?: boolean
}) => {
  const ctrl = createMenuController()
  onSettled(() => {
    if (props.autoOpen) void ctrl.open()
  })
  return (
    <Menu
      controller={ctrl}
      presentation="auto"
      onAction={(id) => {
        dismiss()
        const chosen = props.demands.find((product) => product.value === id)
        if (chosen) turn.demand(props.node.id, chosen.value)
      }}
    >
      <MenuTrigger
        class="icon"
        disabled={props.busy}
        aria-label={t("readings.asideOf", { n: props.n })}
        data-tip={t("readings.aside")}
      >
        <Aside aria-hidden="true" />
      </MenuTrigger>
      <MenuContent class="popup-list" side="top" align="start" sideOffset={4}>
        <For each={props.demands} keyed={(o) => o.value}>
          {(o) => (
            <MenuItem value={o().value} class="item">
              <span class="name">
                <span class="text">{o().label}</span>
              </span>
            </MenuItem>
          )}
        </For>
      </MenuContent>
    </Menu>
  )
}

export const Demand = (props: { node: Node; n: number; consumedIds?: ReadonlySet<string>; lazy?: boolean }) => {
  const view = () => storyCard.current
  const busy = read(working)
  const failed = read(error)
  const [armed, setArmed] = createSignal(false)
  const demands = () =>
    demandable(view()?.layer?.theaters ?? [], props.node, view()?.media, view()?.catalogs, props.consumedIds)
  return (
    <>
      <Show when={demands().length}>
        <Show
          when={!props.lazy || armed()}
          fallback={
            <button
              type="button"
              class="icon"
              disabled={busy()}
              aria-label={t("readings.asideOf", { n: props.n })}
              data-tip={t("readings.aside")}
              aria-haspopup="menu"
              aria-expanded="false"
              onClick={() => setArmed(true)}
            >
              <Aside aria-hidden="true" />
            </button>
          }
        >
          <DemandMenu node={props.node} n={props.n} demands={demands()} busy={busy()} autoOpen={armed()} />
        </Show>
      </Show>
      <Show
        when={(isDemanded(props.node.id) || (isErrorNode(props.node.id) && !narratesAgain(props.node))) && failed()}
      >
        {(f) => (
          <span class="failed">
            <Show when={f().phase}>{(p) => <span class="phase">{t(stageNames[p()])}</span>}</Show>
            <Failed error={f()} />
          </span>
        )}
      </Show>
    </>
  )
}
