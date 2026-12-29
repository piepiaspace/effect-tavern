// What a role is told before anything of the story or the chat: its built-in instructions, the template it wears, its
// skills and what the player adds. The text is the server's own assembly (`GET /agents/:id/instructions`), read again
// whenever the role changes; the page shows what each part costs, by the provider's own estimate, and the words are read
// and written in dialogs. What the player types counts as it is typed and is written when they leave it.
import { tokens } from "@effect-tavern/provider/src/tokens.ts"
import {
  type InstructionProjection,
  type ResolvedAgent,
  userAdditions,
} from "@effect-tavern/runtime/src/agents/index.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { DrillCard, Held, MutedCard, Quiet } from "./agent-cards.tsx"
import { Told, type Weight, Weights } from "./agent-told.tsx"
import { fetchInstructions, putAgent, saveRole } from "./agent-wire.ts"
import {
  facesOf,
  KNOWLEDGE,
  type KnowledgeMode,
  roleConflicts,
  withAdditions,
  withHat,
  withKnowledge,
  WORKS,
  worksOf,
} from "./agents.ts"
import { read } from "./bridge.ts"
import { conflictText, hatOptions, staleHatOption } from "./connections.ts"
import { dialogHandle, Manuscript, Menu, Modal, Segment } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"
import { Read, Template } from "./icons.tsx"
import { hats, providers } from "./library.ts"
import { moveTo } from "./settings-navigation.ts"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"

const MODES: readonly (readonly [KnowledgeMode, Key, Key])[] = [
  ["always", "agents.mode.always", "agents.modeTip.always"],
  ["on-demand", "agents.mode.onDemand", "agents.modeTip.onDemand"],
  ["off", "agents.mode.off", "agents.modeTip.off"],
]
const PARTS = ["builtin", "hat", "knowledge", "additions"] as const
const known = (table: Record<string, Key>, id: string) => (Object.hasOwn(table, id) ? t(table[id]) : id)

/** The skills a role carries, those it always reads first. */
const carried = (r: ResolvedAgent) =>
  (["always", "on-demand"] as const).flatMap((mode) =>
    r.definition.knowledge
      .filter((k) => r.knowledge[k.id] === mode)
      .map((k) => ({ id: k.id, name: known(KNOWLEDGE, k.id) })),
  )

/** Mounted for one role (agent-settings.tsx keys its page by it): an answer held here is always that role's. */
export const AgentPrompt = (props: { role: ResolvedAgent }) => {
  const id = () => props.role.definition.id
  const works = () => worksOf(props.role)
  const [picked, setPicked] = createSignal<string>()
  const work = () => works().find((w) => w === picked()) ?? works()[0]
  const [answer, setAnswer] = createSignal<{ work: string; told: InstructionProjection | null } | null>(null)
  /** This task's own answer: undefined on its way, null when it failed. */
  const told = () => {
    const a = answer()
    return a?.work === work() ? a.told : undefined
  }
  createEffect(
    () => [id(), work(), props.role.revision] as const,
    ([role, at]) => {
      const ctl = new AbortController()
      const land = (next: InstructionProjection | null) => {
        if (!ctl.signal.aborted) setAnswer({ work: at, told: next })
      }
      void fetchInstructions(role, at, ctl.signal).then(land, () => land(null))
      return () => ctl.abort()
    },
  )
  const yours = createTyped({
    record: id,
    saved: () => props.role.delta.userAdditions ?? "",
    write: (text) => putAgent(id(), withAdditions(text)),
    failed: () => notify.error(t("common.saveFailed")),
  })
  const added = createMemo(() => tokens(userAdditions(yours.text())))
  const given = createMemo(() => (answer()?.told?.parts ?? []).map(({ of, text }) => ({ of, n: tokens(text) })))
  const weights = (): Weight[] => {
    const a = answer()
    if (!a?.told) return []
    const adds = props.role.definition.works[a.work]?.prompt.parts.some((p) => p.kind === "additions")
    const cost = (of: Weight["of"]) =>
      of === "additions" ? (adds ? added() : 0) : given().reduce((n, p) => (p.of === of ? n + p.n : n), 0)
    return PARTS.map((of) => ({ of, n: cost(of) })).filter((w) => w.n > 0)
  }
  const text = dialogHandle()
  const skills = dialogHandle()
  const editor = dialogHandle()
  const Task = () => (
    <Show when={works().length > 1}>
      <Menu
        small
        label={t("agents.work")}
        value={work()}
        options={works().map((w) => ({ value: w, label: known(WORKS, w) }))}
        onPick={setPicked}
      />
    </Show>
  )
  const state = () => (answer()?.told ? "known" : answer() ? "failed" : "waiting")
  const Shares = () => <Weights list={weights()} state={state()} busy={answer()?.work !== work()} />
  return (
    <>
      <div class="general-group" role="group" aria-label={t("agents.prompt")}>
        <div class="general-pref-row agent-shares">
          <div class="agent-line">
            <span class="agent-name">{t("agents.prompt")}</span>
            <Task />
            <span class="spacer" />
            <Tip
              class="icon sm"
              label={t("agents.readAll")}
              disabled={!told()?.parts.length}
              onClick={() => void text.open()}
            >
              <Read />
            </Tip>
          </div>
          <Shares />
        </div>
        <Show
          when={facesOf(props.role).hat}
          fallback={
            <div class="general-pref-row" data-muted>
              <div class="agent-line">
                <span class="agent-name">{t("agents.hat")}</span>
                <span class="spacer" />
                <Quiet>{t("agents.unavailable")}</Quiet>
              </div>
            </div>
          }
        >
          <Worn role={props.role} />
        </Show>
      </div>
      <div class="agent-pair">
        <Show when={props.role.definition.knowledge.length} fallback={<MutedCard label={t("agents.part.knowledge")} />}>
          <DrillCard
            label={t("agents.part.knowledge")}
            aside={carried(props.role).length || undefined}
            onOpen={() => void skills.open()}
          >
            <Held list={carried(props.role)} none={t("agents.noneOn")} />
          </DrillCard>
        </Show>
        <Show when={facesOf(props.role).additions} fallback={<MutedCard label={t("agents.part.additions")} />}>
          <DrillCard
            label={t("agents.part.additions")}
            aside={<Show when={added() > 0}>{t("agents.tokens", { n: added().toLocaleString() })}</Show>}
            onOpen={() => void editor.open()}
          >
            <Show when={added() > 0} fallback={<Quiet>{t("agents.unwritten")}</Quiet>}>
              <span class="agent-excerpt">{yours.text()}</span>
            </Show>
          </DrillCard>
        </Show>
      </div>
      <Modal full title={t("agents.prompt")} controller={text}>
        <Told told={told()} menu={<Task />} weights={<Shares />} />
      </Modal>
      <Modal title={t("agents.part.knowledge")} controller={skills}>
        <Skills role={props.role} />
      </Modal>
      <Modal full title={t("agents.part.additions")} controller={editor} onClose={yours.onBlur}>
        <Manuscript
          aria-label={t("agents.part.additions")}
          value={yours.text()}
          onInput={yours.onInput}
          onChange={yours.onChange}
        />
      </Modal>
    </>
  )
}

/** The template the role wears, and what of it the model it runs on refuses. */
const Worn = (props: { role: ResolvedAgent }) => {
  const list = read(providers)
  const all = read(hats)
  return (
    <div class="general-pref-row agent-hat">
      <div class="agent-line">
        <span class="agent-name">{t("agents.hat")}</span>
        <Menu
          label={t("agents.hat")}
          value={props.role.hat ?? ""}
          options={[{ value: "", label: t("settings.noHat") }, ...hatOptions(all())]}
          stale={staleHatOption(all(), props.role.hat)}
          onPick={(v) => void saveRole(props.role.definition.id, withHat(v || undefined))}
        />
        <Show when={all().find((h) => h.id === props.role.hat)}>
          {(h) => (
            <Tip class="icon boxed" label={t("agents.openHat")} onClick={() => moveTo("templates", h().id)}>
              <Template />
            </Tip>
          )}
        </Show>
      </div>
      <For each={roleConflicts(list(), all(), props.role)}>{(c) => <p class="warn">{conflictText(c)}</p>}</For>
    </div>
  )
}

const Skills = (props: { role: ResolvedAgent }) => (
  <div class="modal-body agent-dialog">
    <div class="general-group">
      <For each={props.role.definition.knowledge} keyed={(k) => k.id}>
        {(page) => (
          <div class="general-pref-row">
            <div class="general-pref-line">
              <span class="agent-name">{known(KNOWLEDGE, page().id)}</span>
              <Segment
                small
                label={known(KNOWLEDGE, page().id)}
                value={props.role.knowledge[page().id]}
                options={MODES.map(([value, label, tip]) => ({ value, label: t(label), tip: t(tip) }))}
                onPick={(mode) => void saveRole(props.role.definition.id, withKnowledge(props.role, page().id, mode))}
              />
            </div>
          </div>
        )}
      </For>
    </div>
  </div>
)
