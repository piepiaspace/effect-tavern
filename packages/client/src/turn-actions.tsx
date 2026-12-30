// What a turn's row offers beside its Record pill: the sibling actions (Swipe, Reword, Edit, Copy) and the mark of a
// version's kind, the stage menu and the settle key, and 小剧场's demand menu with the reason a demand failed.
import type { TimelineNode as Node } from "@effect-tavern/runtime/src/projection.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import { type JSX } from "@solidjs/web"
import {
  createMenuController,
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuTrigger,
} from "@ui-sdk/solid/menu"
import { createMemo, createSignal, For, Match, onSettled, Show, Switch } from "solid-js"
import { mediaMakers, roleName } from "./agents.ts"
import { registry } from "./atom.ts"
import { read } from "./bridge.ts"
import { storyCard } from "./card-view.ts"
import { compiledOf } from "./card-state.ts"
import { copyText } from "./host.ts"
import { type Key, t } from "./i18n.ts"
import { Aside, Check, Copy, Edit, More, Reword, Swipe } from "./icons.tsx"
import { agents } from "./library.ts"
import { dismiss } from "./story-events.ts"
import { isUnsettledHead } from "./reading-line.ts"
import { demandable } from "./record.ts"
import { Failed, narratesAgain } from "./stage-failures.tsx"
import { isMaking, make } from "./turn-media.tsx"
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

const ArmedMenu = (props: {
  label: string
  tip: string
  align: "start" | "end"
  disabled?: boolean
  icon: JSX.Element
  autoOpen?: boolean
  onAction: (id: string) => void
  children: JSX.Element
}) => {
  const ctrl = createMenuController()
  onSettled(() => {
    if (props.autoOpen) void ctrl.open()
  })
  return (
    <Menu controller={ctrl} presentation="auto" onAction={props.onAction}>
      <MenuTrigger class="icon" disabled={props.disabled} aria-label={props.label} data-tip={props.tip}>
        {props.icon}
      </MenuTrigger>
      <MenuContent class="popup-list" side="top" align={props.align} sideOffset={4}>
        {props.children}
      </MenuContent>
    </Menu>
  )
}

const LazyMenu = (props: {
  lazy?: boolean
  label: string
  tip: string
  align: "start" | "end"
  disabled?: boolean
  icon: () => JSX.Element
  onAction: (id: string) => void
  children: JSX.Element
}) => {
  const [armed, setArmed] = createSignal(false)
  return (
    <Show
      when={!props.lazy || armed()}
      fallback={
        <button
          type="button"
          class="icon"
          disabled={props.disabled}
          aria-label={props.label}
          data-tip={props.tip}
          aria-haspopup="menu"
          aria-expanded="false"
          onClick={() => setArmed(true)}
        >
          {props.icon()}
        </button>
      }
    >
      <ArmedMenu
        label={props.label}
        tip={props.tip}
        align={props.align}
        disabled={props.disabled}
        icon={props.icon()}
        autoOpen={armed()}
        onAction={props.onAction}
      >
        {props.children}
      </ArmedMenu>
    </Show>
  )
}

export const SettleTurn = (props: { node: Node }) => {
  const busy = read(working)
  return (
    <Show when={!busy() && isUnsettledHead(props.node.id)}>
      <button type="button" class="btn ghost sm" onClick={() => turn.runStage(props.node.id, "record")}>
        {t("readings.settleTurn")}
      </button>
    </Show>
  )
}

export const StageMenu = (props: { node: Node; n: number; lazy?: boolean; menuOnly?: boolean }) => {
  const busy = read(working)
  const polish = () =>
    !!props.node.take ||
    !!props.node.stages?.polish ||
    !!storyCard.current?.layer.lexicon?.some((e) => e.enabled !== false)
  const record = () => !!props.node.stages?.record || !compiledOf(storyCard.current?.state).isEmpty
  const stages = () => !!props.node.plan && (polish() || record())
  return (
    <Show when={!busy() && stages()}>
      <Show when={!props.menuOnly}>
        <SettleTurn node={props.node} />
      </Show>
      <LazyMenu
        lazy={props.lazy}
        label={t("readings.stagesOf", { n: props.n })}
        tip=""
        align="end"
        icon={() => <More />}
        onAction={(id) => {
          if (id === "polish" || id === "record") turn.runStage(props.node.id, id)
        }}
      >
        <MenuItem class="item" value="polish" disabled={!polish()}>
          {t("readings.repolish")}
        </MenuItem>
        <MenuItem class="item" value="record" disabled={!record()}>
          {t("readings.recalculate")}
        </MenuItem>
      </LazyMenu>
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

const MEDIA = "media/" // a companion's row in the menu, apart from a product that bears the same id
/** What a turn can still be asked for, in its row beside the Record pill, in two kinds: 小剧场, the theater products (the
 *  `demand` action: one record call over the node's scene, the answer kept on the node, no turn), named by the card; and
 *  its pictures and sounds, by who makes them (turn-media.tsx). A demand waits for the turn in flight, media does not;
 *  nothing to ask for, no button. Not a sibling action (neither runs a narrate). A failed demand has no draft to
 *  carry its ghost: the reason shows after the menu in the row of the node that asked (turn-state.ts `demanded`, set by the
 *  menu and by a theater block's dice alike), until the next action clears it. */
export const Demand = (props: {
  node: Node
  n: number
  head: boolean
  consumedIds?: ReadonlySet<string>
  lazy?: boolean
}) => {
  const view = () => storyCard.current
  const busy = read(working)
  const failed = read(error)
  const demands = () =>
    demandable(
      view()?.layer ?? { theaters: [] },
      props.node,
      view()?.media,
      view()?.catalogs,
      props.consumedIds,
      props.head,
    )
  const roles = read(agents)
  const makers = createMemo(
    () => (props.node.prose && props.node.proseStatus !== "pending" ? mediaMakers(roles(), storyCard.current?.id) : []),
    { equals: sameValue },
  )
  return (
    <>
      <Show when={demands().length || makers().length}>
        <LazyMenu
          lazy={props.lazy}
          disabled={busy() && !makers().length}
          label={t("readings.asideOf", { n: props.n })}
          tip={t("readings.aside")}
          align="start"
          icon={() => <Aside aria-hidden="true" />}
          onAction={(value) => {
            const maker = makers().find((role) => MEDIA + role.definition.id === value)
            if (maker) return make(props.node.id, maker.definition.id)
            const chosen = demands().find((product) => product.value === value)
            if (!chosen) return
            dismiss()
            turn.demand(props.node.id, chosen.value)
          }}
        >
          <Show when={demands().length}>
            <MenuGroup>
              <Show when={makers().length}>
                <MenuGroupLabel>{t("writing.kindTheater")}</MenuGroupLabel>
              </Show>
              <For each={demands()} keyed={(o) => o.value}>
                {(o) => (
                  <MenuItem value={o().value} class="item" disabled={busy()}>
                    <span class="name">
                      <span class="text">{o().label}</span>
                    </span>
                  </MenuItem>
                )}
              </For>
            </MenuGroup>
          </Show>
          <Show when={makers().length}>
            <MenuGroup>
              <MenuGroupLabel>{t("readings.media")}</MenuGroupLabel>
              <For each={makers()} keyed={(r) => r.definition.id}>
                {(role) => (
                  <MenuItem
                    value={MEDIA + role().definition.id}
                    class="item"
                    disabled={isMaking(props.node.id, role().definition.id)}
                  >
                    <span class="name">
                      <span class="text">{t("readings.make", { name: roleName(role()) })}</span>
                    </span>
                  </MenuItem>
                )}
              </For>
            </MenuGroup>
          </Show>
        </LazyMenu>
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
