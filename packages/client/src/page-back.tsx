// The key at the head of every page over a bottom (the reader, a conversation, home): one step out, named for where it
// leads (pages.ts `backOf`). A field being written is finished first, and a page with something to save is asked
// (`leaveWithGuard`). The settings alone have a key of their own, on the strip above the canvas (shell.tsx).
import { read } from "./bridge.ts"
import { blurField } from "./controls.tsx"
import { Back } from "./icons.tsx"
import { t } from "./i18n.ts"
import { backOf, close, leaveWithGuard } from "./pages.ts"
import { activeOf, tabs } from "./tab-state.ts"

const LABEL: Record<ReturnType<typeof backOf>, () => string> = {
  page: () => t("common.back"),
  story: () => t("common.backToStory"),
  chat: () => t("common.backToChat"),
  home: () => t("common.backToHome"),
}

export const PageBack = () => {
  const strip = read(tabs)
  return (
    <button
      type="button"
      class="icon"
      aria-label={LABEL[backOf(activeOf(strip()))]()}
      onClick={() => {
        blurField()
        leaveWithGuard(close)
      }}
    >
      <Back />
    </button>
  )
}
