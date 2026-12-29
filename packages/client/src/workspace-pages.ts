// The pages the sidebar's workspace opens (side.tsx): its tiles' (side-tools.tsx), and the card's own, where 新建故事 goes.
// They are peers there. One takes another's place in the tab's stack, so Back from any of them is one step to what the
// first was opened over, and a tile's page picked again is left. A page opened from inside another (Writing's own
// preview) is no pick of the sidebar's: it still returns to the one it covers.
import { registry } from "./atom.ts"
import { close } from "./pages.ts"
import { activeOf, type Tab, tabs } from "./tab-state.ts"
import { edit } from "./tabs.ts"

const tab = () => activeOf(registry.get(tabs))
const isTool = (p: Tab["under"][number]): boolean =>
  p === "writing" || p === "manuscript" || p === "prompt-tree" || (typeof p === "object" && "story" in p)

export const pickPage = async (
  page: "card" | "writing" | "prompt-tree" | "manuscript",
  go: () => unknown,
): Promise<void> => {
  const from = tab()
  if (page !== "card" && from.page === page) return close()
  const clear = () => {
    const { under } = tab()
    const rest = under.filter((p) => !isTool(p) && p !== page)
    if (rest.length !== under.length) edit({ under: rest })
  }
  clear() // before too: the prompt tree keeps each trial by the previews under it (prompt-tree-state.ts)
  await go()
  if (tab().id === from.id && tab().page === page) clear()
}
