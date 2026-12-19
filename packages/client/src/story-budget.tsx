// A story's own window ceiling on its writing page, beside its stage policy: left alone it takes the install's. What
// holds is the story's view's (`CardView.window`), read again with its plan.
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { WindowSetting } from "@effect-tavern/runtime/src/budget.ts"
import { Show } from "solid-js"
import { BudgetField } from "./budget-fields.tsx"
import { t } from "./i18n.ts"
import { pendingTable } from "./pending.ts"
import { stories } from "./library.ts"
import { storyCard } from "./card-view.ts"
import { notify } from "./toast.tsx"
import { setStoryBudget } from "./wire.ts"

export const StoryBudget = (props: { story: StoryId | undefined }) => {
  const pending = pendingTable<WindowSetting | null>()
  const shown = (sid: StoryId) =>
    pending.shown(String(sid), stories()?.stories.find((row) => row.id === sid)?.budget ?? null)
  const pick = async (sid: StoryId, next: WindowSetting | null) => {
    if (!(await pending.ask(String(sid), next, () => setStoryBudget(sid, next)))) notify.error(t("common.saveFailed"))
  }
  return (
    <Show when={props.story}>
      {(sid) => (
        <section class="flex flex-col flex-none gap-2" aria-labelledby="writing-budget">
          <h3 id="writing-budget">{t("budget.title")}</h3>
          <div class="py-3 px-4 rounded-card bg-surface-2 shadow-1">
            <BudgetField
              label={t("budget.story")}
              follow={t("budget.install")}
              setting={shown(sid())}
              view={storyCard.current?.window}
              onPick={(b) => void pick(sid(), b ?? null)}
            />
          </div>
        </section>
      )}
    </Show>
  )
}
