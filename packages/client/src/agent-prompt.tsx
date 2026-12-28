// What a role is told before anything of the story or the chat: its built-in instructions, the handbook pages it always
// carries, and what the player adds, in the order the server puts them. The text is the server's own assembly
// (`GET /agents/:id/instructions`), read again whenever the role changes. The bar shows what each part costs, by the
// provider's own estimate; what the player types counts as it is typed and is written when they leave the box.
import { tokens } from "@effect-tavern/provider/src/tokens.ts"
import type { InstructionProjection, ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { facesOf, KNOWLEDGE, type KnowledgeMode, withAdditions, withKnowledge, WORKS, worksOf } from "./agents.ts"
import { autosize } from "./autosize.ts"
import { dialogHandle, Menu, Modal } from "./controls.tsx"
import { type Key, t } from "./i18n.ts"
import { Expand, Read } from "./icons.tsx"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"
import { fetchInstructions, putAgent } from "./agent-wire.ts"

const MODES: readonly (readonly [KnowledgeMode, Key])[] = [
  ["always", "agents.mode.always"],
  ["on-demand", "agents.mode.onDemand"],
  ["off", "agents.mode.off"],
]
const PARTS = ["builtin", "hat", "knowledge", "additions"] as const
type Part = (typeof PARTS)[number]
const known = (table: Record<string, Key>, id: string) => (Object.hasOwn(table, id) ? t(table[id]) : id)

export const AgentPrompt = (props: { role: ResolvedAgent }) => {
  const id = () => props.role.definition.id
  const works = () => worksOf(props.role)
  const [picked, setPicked] = createSignal<string>()
  const work = () => works().find((w) => w === picked()) ?? works()[0]
  // an answer is of the role and work it was asked for: another's is never shown, while its own is on the way or fails
  const [answer, setAnswer] = createSignal<{ role: string; work: string; told: InstructionProjection | null } | null>(
    null,
  )
  const mine = () => {
    const a = answer()
    return a?.role === id() && a.work === work() ? a : null
  }
  const told = () => mine()?.told ?? null
  const failed = () => mine()?.told === null
  createEffect(
    () => [id(), work(), props.role.revision] as const,
    ([role, at]) => {
      const ctl = new AbortController()
      void fetchInstructions(role, at, ctl.signal).then(
        (next) => {
          if (!ctl.signal.aborted) setAnswer({ role, work: at, told: next })
        },
        () => {
          if (!ctl.signal.aborted) setAnswer({ role, work: at, told: null })
        },
      )
      return () => ctl.abort()
    },
  )
  const saveFail = () => notify.error(t("common.saveFailed"))
  const yours = createTyped({
    record: id,
    saved: () => props.role.delta.userAdditions ?? "",
    write: (text) => putAgent(id(), withAdditions(text)),
    failed: saveFail,
  })
  const typing = () => yours.text() !== (props.role.delta.userAdditions ?? "")
  const ownCost = createMemo(() => tokens(told()?.builtin ?? ""))
  const hatCost = createMemo(() => tokens(told()?.hat ?? ""))
  const pagesCost = createMemo(() => tokens(told()?.knowledge ?? ""))
  const addedCost = createMemo(() => tokens(typing() ? yours.text().trim() : (told()?.additions ?? "")))
  const cost: Record<Part, () => number> = {
    builtin: ownCost,
    hat: hatCost,
    knowledge: pagesCost,
    additions: addedCost,
  }
  const total = () => PARTS.reduce((n, p) => n + cost[p](), 0)
  const costly = () => PARTS.filter((p) => cost[p]() > 0)
  const [reading, setReading] = createSignal<"builtin" | "system">("system")
  const text = dialogHandle()
  const editor = dialogHandle()
  const read = (what: "builtin" | "system") => (setReading(what), void text.open())
  return (
    <div class="agent-column" role="group" aria-label={t("agents.prompt")}>
      <section class="agent-part">
        <div class="agent-part-head">
          <h3>{t("agents.prompt")}</h3>
          <Show when={works().length > 1}>
            <Menu
              small
              label={t("agents.work")}
              value={work()}
              options={works().map((w) => ({ value: w, label: known(WORKS, w) }))}
              onPick={setPicked}
            />
          </Show>
          <span class="spacer" />
          <Tip class="icon sm" label={t("agents.readAll")} disabled={!told()?.system} onClick={() => read("system")}>
            <Read />
          </Tip>
        </div>
        <Show when={!failed()} fallback={<p class="warn">{t("common.loadFailed")}</p>}>
          <Show when={total() > 0}>
            <div class="agent-tokens">
              <div class="token-bar" aria-hidden="true">
                <For each={costly()} keyed={(p) => p}>
                  {(p) => <span data-part={p()} style={{ "flex-grow": String(cost[p()]()) }} />}
                </For>
              </div>
              <ul>
                <For each={costly()} keyed={(p) => p}>
                  {(p) => (
                    <li data-part={p()}>
                      {t(`agents.part.${p()}`)}
                      <span class="tabular-nums">{cost[p()]().toLocaleString()}</span>
                    </li>
                  )}
                </For>
                <li class="total tabular-nums">{t("agents.tokens", { n: total().toLocaleString() })}</li>
              </ul>
            </div>
          </Show>
        </Show>
      </section>
      <Show when={told()?.builtin}>
        {(builtin) => (
          <section class="agent-part">
            <h4>{t("agents.part.builtin")}</h4>
            <button
              type="button"
              class="agent-builtin"
              aria-label={t("agents.readBuiltin")}
              onClick={() => read("builtin")}
            >
              <span>{builtin()}</span>
            </button>
          </section>
        )}
      </Show>
      <Show when={props.role.definition.knowledge.length}>
        <section class="agent-part">
          <h4>{t("agents.part.knowledge")}</h4>
          <div class="general-group">
            <For each={props.role.definition.knowledge} keyed={(k) => k.id}>
              {(page) => (
                <div class="general-pref-row">
                  <div class="general-pref-line agent-page">
                    <span class="text-body">{known(KNOWLEDGE, page().id)}</span>
                    <Menu
                      small
                      label={known(KNOWLEDGE, page().id)}
                      value={props.role.knowledge[page().id]}
                      options={MODES.map(([value, label]) => ({ value, label: t(label) }))}
                      onPick={(mode) => void putAgent(id(), withKnowledge(props.role, page().id, mode)).catch(saveFail)}
                    />
                  </div>
                </div>
              )}
            </For>
          </div>
        </section>
      </Show>
      <Show when={facesOf(props.role).additions}>
        <section class="agent-part">
          <div class="agent-part-head">
            <h4>{t("agents.part.additions")}</h4>
            <span class="spacer" />
            <Tip class="icon sm" label={t("agents.enlarge")} onClick={() => void editor.open()}>
              <Expand />
            </Tip>
          </div>
          <textarea
            class="field agent-yours"
            rows={4}
            aria-label={t("agents.part.additions")}
            value={yours.text()}
            ref={autosize(yours.text)}
            onInput={yours.onInput}
            onChange={yours.onChange}
            onBlur={yours.onBlur}
          />
        </section>
      </Show>
      <Modal full title={t("agents.editAdditions")} controller={editor} onClose={yours.onBlur}>
        <textarea
          class="well-full"
          aria-label={t("agents.editAdditions")}
          value={yours.text()}
          onInput={yours.onInput}
          onChange={yours.onChange}
        />
      </Modal>
      <Modal full title={t(reading() === "system" ? "agents.readAll" : "agents.readBuiltin")} controller={text}>
        <div class="agent-text scroller" data-selectable>
          {told()?.[reading()]}
        </div>
      </Modal>
    </div>
  )
}
