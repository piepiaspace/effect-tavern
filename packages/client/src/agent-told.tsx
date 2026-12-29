// What a role is told, by weight and by word: the bar and its legend, which the role's page shows for the task picked, and
// the whole text in a dialog, part by part in the order the server puts them.
import { tokens } from "@effect-tavern/provider/src/tokens.ts"
import type {
  InstructionPart,
  InstructionPartKind,
  InstructionProjection,
} from "@effect-tavern/runtime/src/agents/index.ts"
import type { JSX } from "@solidjs/web"
import { For, Show } from "solid-js"
import { t } from "./i18n.ts"

export interface Weight {
  readonly of: InstructionPartKind
  readonly n: number
}

const PartName = (props: { of: InstructionPartKind; n: number }) => (
  <>
    <span class="part-mark" data-part={props.of} aria-hidden="true" />
    <span>{t(`agents.part.${props.of}`)}</span>
    <span class="tabular-nums">{props.n.toLocaleString()}</span>
  </>
)

/** A gauge of one height whatever it reads, nothing and a failure too: what stands under it never moves (agents.css).
 *  `busy`: the weights are another task's until this one's come. They stand for a blink, so that the bar moves from the
 *  one to the other, and are gone when the answer takes longer. */
export const Weights = (props: { list: readonly Weight[]; state: "waiting" | "known" | "failed"; busy: boolean }) => (
  <div class="agent-tokens" aria-busy={props.busy ? "true" : "false"}>
    <div class="token-bar" aria-hidden="true">
      <For each={props.list} keyed={(w) => w.of}>
        {(w) => <span class="part-mark" data-part={w().of} style={{ "flex-grow": String(w().n) }} />}
      </For>
    </div>
    <div class="agent-legend">
      <ul>
        <For each={props.list} keyed={(w) => w.of}>
          {(w) => (
            <li data-part={w().of}>
              <PartName of={w().of} n={w().n} />
            </li>
          )}
        </For>
      </ul>
      <Show when={props.state === "known"}>
        <span class="total">
          {props.list.length
            ? t("agents.tokens", { n: props.list.reduce((n, w) => n + w.n, 0).toLocaleString() })
            : t("agents.noTokens")}
        </span>
      </Show>
      <Show when={props.state === "failed"}>
        <span class="warn">{t("common.loadFailed")}</span>
      </Show>
    </div>
  </div>
)

/** The dialog's body. `told` is this task's own answer: undefined on its way, null when it failed. */
export const Told = (props: {
  told: InstructionProjection | null | undefined
  menu: JSX.Element
  weights: JSX.Element
}) => (
  <div class="modal-body agent-dialog agent-told">
    {props.menu}
    {props.weights}
    <ol>
      <For each={props.told?.parts ?? []} keyed={false}>
        {(part) => <Part part={part()} />}
      </For>
    </ol>
  </div>
)
const Part = (props: { part: InstructionPart }) => (
  <li data-part={props.part.of}>
    <h4>
      <PartName of={props.part.of} n={tokens(props.part.text)} />
    </h4>
    <div class="agent-text" data-selectable>
      {props.part.text}
    </div>
  </li>
)
