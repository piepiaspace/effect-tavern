// What a task of a role is told before anything of the story or the chat: its built-in instructions, the template it
// wears, the role's skills and what the player adds. The text is the server's own assembly
// (`GET /agents/:id/instructions`), read again whenever the role changes; the page shows what each part costs, by the
// provider's own estimate, and the words are read and written in dialogs. A task with no place for a template or for
// additions has no line for it. What the player types counts as it is typed and is written when they leave it.
import { tokens } from "@effect-tavern/provider/src/tokens.ts"
import {
  type InstructionProjection,
  type ResolvedAgent,
  userAdditions,
} from "@effect-tavern/runtime/src/agents/index.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { Told, type Weight, Weights } from "./agent-told.tsx"
import { fetchInstructions, putAgent, saveRole } from "./agent-wire.ts"
import { facesOf, settingsOf, taskConflicts, withAdditions, withHat, workName, worksOf } from "./agents.ts"
import { read } from "./bridge.ts"
import { conflictText, hatOptions, staleHatOption } from "./connections.ts"
import { dialogHandle, Manuscript, Menu, Modal } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Next, Read, Template } from "./icons.tsx"
import { hats, providers } from "./library.ts"
import { moveTo, pickTask } from "./settings-navigation.ts"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"

const PARTS = ["builtin", "hat", "knowledge", "additions"] as const

/** Mounted for one role (agent-settings.tsx keys its page by it): an answer held here is always that role's. */
export const AgentPrompt = (props: { role: ResolvedAgent; work: string }) => {
  const id = () => props.role.definition.id
  const work = () => props.work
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
  // one task's words are never shown over another's, or written to it
  const yours = createTyped({
    record: () => JSON.stringify([id(), work()]),
    saved: () => settingsOf(props.role, work()).userAdditions ?? "",
    write: (text) => putAgent(id(), withAdditions(work(), text)),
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
  const editor = dialogHandle()
  const state = () => (answer()?.told ? "known" : answer() ? "failed" : "waiting")
  const Shares = () => <Weights list={weights()} state={state()} busy={answer()?.work !== work()} />
  return (
    <>
      <div class="general-group" role="group" aria-label={t("agents.prompt")}>
        <div class="general-pref-row agent-shares">
          <div class="agent-line">
            <span class="agent-name">{t("agents.prompt")}</span>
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
        <Show when={facesOf(props).hat}>
          <Worn role={props.role} work={work()} />
        </Show>
        <Show when={facesOf(props).additions}>
          <button type="button" class="general-pref-row agent-adds" onClick={() => void editor.open()}>
            <span class="agent-line">
              <span class="agent-name">{t("agents.part.additions")}</span>
              <span class="agent-value">{yours.text().trim() || t("agents.unwritten")}</span>
              <Next aria-hidden="true" />
            </span>
          </button>
        </Show>
      </div>
      <Modal full title={t("agents.prompt")} controller={text}>
        <Told
          told={told()}
          menu={
            <Show when={worksOf(props.role).length > 1}>
              <Menu
                small
                label={t("agents.work")}
                value={work()}
                options={worksOf(props.role).map((w) => ({ value: w, label: workName(w) }))}
                onPick={(w) => pickTask(id(), w)}
              />
            </Show>
          }
          weights={<Shares />}
        />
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

/** The template the task wears, and what of it the task's model refuses. */
const Worn = (props: { role: ResolvedAgent; work: string }) => {
  const list = read(providers)
  const all = read(hats)
  const worn = () => settingsOf(props.role, props.work).hat
  return (
    <div class="general-pref-row agent-hat">
      <div class="agent-line">
        <span class="agent-name">{t("agents.hat")}</span>
        <Menu
          label={t("agents.hat")}
          value={worn() ?? ""}
          options={[{ value: "", label: t("settings.noHat") }, ...hatOptions(all())]}
          stale={staleHatOption(all(), worn())}
          onPick={(v) => void saveRole(props.role.definition.id, withHat(props.work, v || undefined))}
        />
        <Show when={all().find((h) => h.id === worn())}>
          {(h) => (
            <Tip class="icon boxed" label={t("agents.openHat")} onClick={() => moveTo("templates", h().id)}>
              <Template />
            </Tip>
          )}
        </Show>
      </div>
      <For each={taskConflicts(list(), all(), props)}>{(c) => <p class="warn">{conflictText(c)}</p>}</For>
    </div>
  )
}
