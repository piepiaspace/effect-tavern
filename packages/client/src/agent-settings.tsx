// The settings page's Agent section (#380): the roles in a list, and beside it either the built-in ones as posters or the
// one picked, on a page every role shares: what it runs on, its tools, and what it is told. A line shows the value in
// force and writes the role's own changes (agents.ts, agent-wire.ts); what takes a list or a text to set opens in a
// dialog from one of a pair of cards, and what a role has no use for stays, muted. A phone goes from the list to a role
// and back, where the role's print opens its page and what is pressed stands under it, by the thumb.
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { createMemo, For, Show } from "solid-js"
import { AgentCrest } from "./agent-crests.tsx"
import { AgentOverview } from "./agent-overview.tsx"
import { AgentPrompt } from "./agent-prompt.tsx"
import { AgentRuns } from "./agent-runs.tsx"
import { AgentTools } from "./agent-tools.tsx"
import { saveRole } from "./agent-wire.ts"
import { cardOf, demandsOf, isBuiltin, isChanged, reset, roleAbout, roleConflicts, roleName, roleOf } from "./agents.ts"
import { read } from "./bridge.ts"
import { ask, blurField, type Pane, ToList } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Restore, Stack, Warning } from "./icons.tsx"
import { agents, hats, providers } from "./library.ts"
import { stalePair } from "./pairs.ts"
import { Tip } from "./tooltip.tsx"

export const Agents = (props: Pane) => {
  const roles = read(agents)
  const builtin = createMemo(() => roles().filter(isBuiltin))
  /** The roles the cards brought, under the card each came with. */
  const carded = createMemo(() => {
    const cards = new Map<string, ResolvedAgent[]>()
    for (const r of roles()) if (!isBuiltin(r)) cards.set(cardKey(r), [...(cards.get(cardKey(r)) ?? []), r])
    return [...cards]
  })
  const current = () => roleOf(roles(), props.picked)
  const pick = (id: string) => (blurField(), props.onPick(id))
  return (
    <>
      <aside class="master-card" aria-label={t("settings.agents")}>
        <div class="master-list scroller top">
          <button
            type="button"
            class="p-row agent-all"
            aria-selected={current() ? "false" : "true"}
            onClick={() => pick("")}
          >
            <Stack aria-hidden="true" />
            <span class="p-name">{t("agents.all")}</span>
          </button>
          <Roster roles={builtin()} picked={current()?.definition.id} onPick={pick} />
          <For each={carded()} keyed={([card]) => card}>
            {(group) => (
              <>
                <h4 class="agent-group truncate">{cardOf(group()[1][0])}</h4>
                <Roster roles={group()[1]} picked={current()?.definition.id} onPick={pick} />
              </>
            )}
          </For>
        </div>
      </aside>
      <section class="detail-card" aria-label={t(current() ? "agents.detail" : "agents.all")}>
        {/* keyed by id: another role is a fresh detail, a save is not */}
        <Show when={current()?.definition.id} keyed fallback={<AgentOverview onBack={props.onBack} onPick={pick} />}>
          {(id) => <Show when={roleOf(roles(), id)}>{(role) => <Detail role={role()} onBack={props.onBack} />}</Show>}
        </Show>
      </section>
    </>
  )
}

/** A card's roles share all of their id but their own name in it. */
const cardKey = (r: ResolvedAgent) => r.definition.id.slice(0, r.definition.id.lastIndexOf(":"))

const Roster = (props: {
  roles: readonly ResolvedAgent[]
  picked: string | undefined
  onPick: (id: string) => void
}) => {
  const list = read(providers)
  const hatList = read(hats)
  return (
    <For each={props.roles} keyed={(r) => r.definition.id}>
      {(role) => {
        const id = () => role().definition.id
        const faulty = () =>
          !!stalePair(list(), role().model) ||
          demandsOf(list(), role()).some((d) => d.needed && d.met === false) ||
          roleConflicts(list(), hatList(), role()).length > 0
        return (
          <button
            type="button"
            class="p-row"
            aria-selected={id() === props.picked ? "true" : "false"}
            onClick={() => props.onPick(id())}
          >
            <span class="agent-tile">
              <AgentCrest id={id()} square />
            </span>
            <span class="p-name">{roleName(role())}</span>
            <Show when={faulty()}>
              <Warning class="p-mark text-warn" aria-label={t("agents.faulty")} />
            </Show>
          </button>
        )
      }}
    </For>
  )
}

const Detail = (props: { role: ResolvedAgent; onBack: () => void }) => {
  const id = () => props.role.definition.id
  const restore = () => {
    const at = id()
    ask(t("agents.confirmReset", { name: roleName(props.role) }), () => void saveRole(at, reset), "agents.reset")
  }
  return (
    <>
      <header class="detail-header">
        <ToList onBack={props.onBack} />
        <div class="flex flex-col min-w-0 leading-tight">
          <h2 class="truncate">{roleName(props.role)}</h2>
          <span class="text-footnote text-ink-3 truncate">{roleAbout(props.role)}</span>
        </div>
        <span class="spacer" />
        <Show when={isChanged(props.role)}>
          <Tip class="icon sm" label={t("agents.reset")} onClick={restore}>
            <Restore />
          </Tip>
        </Show>
        {/* the role's print closes the head: the title alone stands on the page's line (test/reach.ts) */}
        <span class="agent-tile lg">
          <AgentCrest id={id()} square />
        </span>
      </header>
      <div class="detail-scroll scroller agent-scroll">
        <div class="agent-stack">
          <span class="agent-print agent-plate">
            <AgentCrest id={id()} />
          </span>
          <AgentRuns role={props.role} />
          <AgentTools role={props.role} />
          <AgentPrompt role={props.role} />
        </div>
      </div>
    </>
  )
}
