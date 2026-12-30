// The settings page's Agent section (#380): the roles in a list, and beside it either the built-in ones as posters or the
// one picked, on a page every role shares. A role does several tasks, and the page shows one of them, picked at its top:
// what it runs on and what it is told (agent-runs.tsx, agent-prompt.tsx) are that task's; what the role may read and use
// (agent-tools.tsx) stands under them, the same whichever is shown. A line shows the value in force and writes the
// role's own changes (agents.ts, agent-wire.ts); what takes a list or a text to set opens in a dialog. A phone goes from
// the list to a role and back, where the role's print opens its page and what is pressed stands under it, by the thumb.
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { createMemo, For, Show } from "solid-js"
import { AgentCrest } from "./agent-crests.tsx"
import { RoleModels } from "./agent-models.tsx"
import { AgentOverview } from "./agent-overview.tsx"
import { AgentPrompt } from "./agent-prompt.tsx"
import { AgentRuns } from "./agent-runs.tsx"
import { AgentTools } from "./agent-tools.tsx"
import { saveRole } from "./agent-wire.ts"
import {
  cardOf,
  isBuiltin,
  isChanged,
  isCompanion,
  isFaulty,
  isWorkChanged,
  resetRole,
  resetWork,
  roleAbout,
  roleName,
  roleOf,
  settingsOf,
  workName,
  worksOf,
} from "./agents.ts"
import { read } from "./bridge.ts"
import { ask, blurField, dialogHandle, Menu, type Pane, Segment, ToList } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Model, Restore, Stack, Warning } from "./icons.tsx"
import { agents, hats, providers } from "./library.ts"
import { pickTask, taskAtom } from "./settings-navigation.ts"
import { Tip } from "./tooltip.tsx"

export const Agents = (props: Pane) => {
  const roles = read(agents)
  const builtin = createMemo(() => roles().filter(isBuiltin))
  const companions = createMemo(() => roles().filter(isCompanion))
  /** The roles the cards brought, under the card each came with. */
  const carded = createMemo(() => {
    const cards = new Map<string, ResolvedAgent[]>()
    for (const r of roles())
      if (!isBuiltin(r) && !isCompanion(r)) cards.set(cardKey(r), [...(cards.get(cardKey(r)) ?? []), r])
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
          <Show when={companions().length}>
            <h4 class="agent-group">{t("agents.companions")}</h4>
            <Roster roles={companions()} picked={current()?.definition.id} onPick={pick} />
          </Show>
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
        const faulty = () => worksOf(role()).some((work) => isFaulty(list(), hatList(), { role: role(), work }))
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
  const works = () => worksOf(props.role)
  const shown = read(taskAtom)
  const work = () => works().find((w) => w === shown()[id()]) ?? works()[0]
  const batch = dialogHandle()
  const restore = () => {
    const at = id()
    ask(
      t("agents.confirmResetRole", { name: roleName(props.role) }),
      () => void saveRole(at, resetRole),
      "agents.resetRole",
    )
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
          <Tip class="icon sm" label={t("agents.resetRole")} onClick={restore}>
            <Restore />
          </Tip>
        </Show>
        <Show when={works().length > 1}>
          <Tip class="icon sm" label={t("agents.models")} onClick={() => void batch.open()}>
            <Model />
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
          <Show when={works().length > 1}>
            <Task role={props.role} work={work()} />
          </Show>
          <AgentRuns role={props.role} work={work()} />
          <AgentPrompt role={props.role} work={work()} />
          <AgentTools role={props.role} />
        </div>
      </div>
      <RoleModels roles={[props.role]} controller={batch} />
    </>
  )
}

/** Which task the page shows: two stand side by side, more are in a menu. One that cannot run as it is set is marked. */
const Task = (props: { role: ResolvedAgent; work: string }) => {
  const list = read(providers)
  const hatList = read(hats)
  const id = () => props.role.definition.id
  const options = createMemo(() =>
    worksOf(props.role).map((work) => {
      const state = !settingsOf(props.role, work).model
        ? t("settings.unset")
        : isFaulty(list(), hatList(), { role: props.role, work })
          ? t("agents.faulty")
          : undefined
      return { value: work, label: workName(work), state }
    }),
  )
  const pick = (work: string) => (blurField(), pickTask(id(), work))
  const restore = () => {
    const [at, work] = [id(), props.work]
    ask(
      t("agents.confirmResetTask", { name: roleName(props.role), work: workName(work) }),
      () => void saveRole(at, resetWork(work)),
      "agents.resetTask",
    )
  }
  return (
    <div class="agent-task">
      <Show
        when={options().length > 2}
        fallback={
          <Segment
            label={t("agents.work")}
            value={props.work}
            options={options().map(({ state, ...o }) => ({ ...o, dot: !!state, ...(state && { tip: state }) }))}
            onPick={pick}
          />
        }
      >
        <Menu
          label={t("agents.work")}
          value={props.work}
          options={options().map(({ state, ...o }) => ({
            ...o,
            ...(state && o.value !== props.work && { detail: state }),
          }))}
          onPick={pick}
        />
      </Show>
      <Show when={isWorkChanged(props)}>
        <Tip class="icon sm" label={t("agents.resetTask")} onClick={restore}>
          <Restore />
        </Tip>
      </Show>
    </div>
  )
}
