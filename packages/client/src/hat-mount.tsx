// Which tasks wear a template, set from the template's own page (settings.tsx): a tick each, under the role that does
// them. A card's role does one task and is named itself, under its card.
import type { Hat } from "@effect-tavern/runtime/src/fragment.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createMemo, For, Show } from "solid-js"
import { putAgent } from "./agent-wire.ts"
import {
  cardOf,
  hatTasks,
  NARRATOR,
  notesOn,
  roleName,
  type RoleTask,
  settingsOf,
  taskLabel,
  wearing,
  withHat,
  workName,
  worksOf,
} from "./agents.ts"
import { read } from "./bridge.ts"
import { type HatNote, noteText } from "./connections.ts"
import { Tick } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Caret } from "./icons.tsx"
import { agents, providers } from "./library.ts"
import { notify } from "./toast.tsx"

const several = ({ role }: RoleTask) => worksOf(role).length > 1
/** A task where its role is said beside it, or known: a role of one task is the task. */
const taskName = (task: RoleTask): string => (several(task) ? workName(task.work) : roleName(task.role))
const keyOf = ({ role, work }: RoleTask) => JSON.stringify([role.definition.id, work])

/** The tasks wearing a template, in words. */
export const wearers = (hatId: string): string[] => wearing(agents(), hatId).map(taskName)
export const toastNotes = (notes: readonly HatNote[]) => {
  for (const n of notes) notify.hint(`hat-note:${n}`, noteText(n))
}

export const HatMount = (props: { hat: Hat }) => {
  const roles = read(agents)
  const list = read(providers)
  const worn = createMemo(() => wearers(props.hat.id), { equals: sameValue })
  const groups = createMemo(() => {
    const by = new Map<string, RoleTask[]>()
    for (const task of hatTasks(roles())) {
      const head = (several(task) ? undefined : cardOf(task.role)) ?? roleName(task.role)
      by.set(head, [...(by.get(head) ?? []), task])
    }
    return [...by].map(([head, tasks]) => ({ head, tasks }))
  })
  const wears = ({ role, work }: RoleTask) => settingsOf(role, work).hat === props.hat.id
  const flip = (task: RoleTask) => {
    const on = !wears(task)
    const agent = task.role.definition.id
    const noted = on && agent === NARRATOR && task.work === "narrate" ? notesOn(list(), roles(), props.hat) : []
    void putAgent(agent, withHat(task.work, on ? props.hat.id : undefined)).then(
      () => toastNotes(noted),
      () => notify.error(t("common.saveFailed")),
    )
  }
  return (
    <Popover>
      <PopoverTrigger class={{ btn: true, sm: true, "hat-mount-btn": true, mounted: worn().length > 0 }}>
        <Show when={worn().length > 0}>
          <span class="flex-none size-1.5 rounded-pill bg-ok" aria-hidden="true" />
        </Show>
        <span class="max-w-28 overflow-hidden text-ellipsis">{worn()[0] ?? t("settings.mountHat")}</span>
        <Show when={worn().length > 1}>
          <span class="tabular-nums">+{worn().length - 1}</span>
        </Show>
        <Caret class="caret" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent class="popup-list hat-mount-pop" sideOffset={4} align="end">
        <PopoverTitle class="sr-only">{t("settings.mountHat")}</PopoverTitle>
        <For each={groups()} keyed={(g) => g.head}>
          {(group) => (
            <div role="group" aria-label={group().head}>
              <h4 aria-hidden="true">{group().head}</h4>
              <For each={group().tasks} keyed={keyOf}>
                {(task) => (
                  <Tick
                    class="item hat-mount-item"
                    label={taskLabel(task())}
                    on={wears(task())}
                    onFlip={() => flip(task())}
                  >
                    <span>{taskName(task())}</span>
                  </Tick>
                )}
              </For>
            </div>
          )}
        </For>
      </PopoverContent>
    </Popover>
  )
}
