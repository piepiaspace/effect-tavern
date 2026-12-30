// What a story would start by itself and has no model for (active-work.ts), each a key to where that task is set up. It
// holds nothing back: a stage without a model is skipped or refused by the server, and this says which ahead of time.
import { For } from "solid-js"
import { type RoleTask, taskLabel } from "./agents.ts"
import { t } from "./i18n.ts"

export const UnsetWork = (props: { tasks: readonly RoleTask[]; onPick: (task: RoleTask) => void }) => (
  <ul class="m-0 p-0 list-none flex flex-col" aria-label={t("readings.noModel")}>
    <For each={props.tasks} keyed={(task) => `${task.role.definition.id}/${task.work}`}>
      {(task) => (
        <li>
          <button
            type="button"
            class="btn ghost w-full justify-start min-w-0"
            aria-label={`${t("readings.setUp")} · ${taskLabel(task())}`}
            onClick={() => props.onPick(task())}
          >
            <span class="truncate">{taskLabel(task())}</span>
          </button>
        </li>
      )}
    </For>
  </ul>
)
