// What lookup brought to a turn's prose beside its lore: notes of the branch, and results from outside.
import type { TurnDetail } from "@effect-tavern/runtime/src/projection.ts"
import { For, Show } from "solid-js"
import { t } from "./i18n.ts"
import { Plugs, Read } from "./icons.tsx"
import { Part, PTEXT } from "./inspect-part.tsx"
import { RecalledNoteList } from "./notes.tsx"
import { Marked } from "./request-view.tsx"

export const Recalled = (props: { node: Pick<TurnDetail, "id" | "recalledNotes" | "externalEvidence">; q: string }) => (
  <>
    <Show when={props.node.recalledNotes?.length}>
      <Part icon={Read} title={t("inspector.recalledNotes")}>
        <RecalledNoteList id={props.node.id} notes={props.node.recalledNotes ?? []} q={props.q} />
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
