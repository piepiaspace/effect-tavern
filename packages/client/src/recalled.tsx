// What lookup brought to a turn's prose beside its lore: notes of the branch, earlier turns word for word, and results
// from outside.
import type { TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "@ui-sdk/solid/accordion"
import { For, Show } from "solid-js"
import { t } from "./i18n.ts"
import { Caret, Plugs, QuoteMark, Read } from "./icons.tsx"
import { Part, PTEXT } from "./inspect-part.tsx"
import { CARET, RecalledNoteList, TurnRefs } from "./notes.tsx"
import { Marked } from "./request-view.tsx"

/** Earlier turns as the narrator read them again: each opens on its words, and its pill on the turn itself. */
const Passages = (props: { turns: NonNullable<TurnDetail["recalledHistory"]>; q: string }) => (
  <Accordion multiple class="flex flex-col gap-1.5">
    <For each={props.turns} keyed={(turn) => turn.nodeId}>
      {(turn) => (
        <AccordionItem value={String(turn().nodeId)} class="rounded-base bg-alpha-1 overflow-hidden">
          <div class="flex items-center gap-2 pr-2.5">
            <AccordionHeader class="m-0 flex-1 min-w-0">
              <AccordionTrigger class="w-full flex items-center gap-3 px-3 py-2 text-start">
                <span class="flex-1 min-w-0 line-clamp-2 text-footnote font-normal text-ink-2">
                  <Marked text={turn().input || turn().prose || (turn().told ?? []).join(" ")} q={props.q} />
                </span>
                <Caret class={CARET} aria-hidden="true" />
              </AccordionTrigger>
            </AccordionHeader>
            <span class="shrink-0">
              <TurnRefs noteKey={t("inspector.recalledHistory")} turnRefs={[turn().nodeId]} />
            </span>
          </div>
          <AccordionPanel>
            <div class="grid gap-2 pt-1 pb-3 px-3">
              <For each={[turn().input, ...(turn().told ?? [])].filter((line) => line.trim())} keyed={false}>
                {(line) => (
                  <p class={`${PTEXT} text-ink-2`}>
                    <Marked text={line()} q={props.q} />
                  </p>
                )}
              </For>
              <Show when={turn().prose}>
                <p class={PTEXT}>
                  <Marked text={turn().prose} q={props.q} />
                </p>
              </Show>
            </div>
          </AccordionPanel>
        </AccordionItem>
      )}
    </For>
  </Accordion>
)

export const Recalled = (props: {
  node: Pick<TurnDetail, "id" | "recalledNotes" | "recalledHistory" | "externalEvidence">
  q: string
}) => (
  <>
    <Show when={props.node.recalledNotes?.length}>
      <Part icon={Read} title={t("inspector.recalledNotes")}>
        <RecalledNoteList id={props.node.id} notes={props.node.recalledNotes ?? []} q={props.q} />
      </Part>
    </Show>
    <Show when={props.node.recalledHistory?.length}>
      <Part icon={QuoteMark} title={t("inspector.recalledHistory")}>
        <Passages turns={props.node.recalledHistory ?? []} q={props.q} />
      </Part>
    </Show>
    <Show when={props.node.externalEvidence?.length}>
      <Part icon={Plugs} title={t("inspector.externalEvidence")}>
        <For each={props.node.externalEvidence} keyed={false}>
          {(e) => (
            <div class="flex flex-col gap-0.5">
              <span class="text-caption text-ink-3">{`${e().serverId} · ${e().tool}`}</span>
              <p class={`${PTEXT} wrap-anywhere`}>
                <Marked text={e().text} q={props.q} />
              </p>
            </div>
          )}
        </For>
      </Part>
    </Show>
  </>
)
