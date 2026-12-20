// The install's keys (side.tsx): settings, theme and language, on the canvas's top strip and the drawer's foot.
import { latest, Match, Show, Switch } from "solid-js"
import { read } from "./bridge.ts"
import { Moon, Settings, Shade, Sun } from "./icons.tsx"
import { openSettings } from "./settings-navigation.ts"
import { page } from "./tab-state.ts"
import { cycle, pick } from "./theme.ts"
import { hasAvailableUpdate } from "./updater.ts"
import { Tip } from "./tooltip.tsx"
import { t } from "./i18n.ts"

/** What the theme key is called on each pick: its name says the state it is in, as the language key's does. */
const THEME_NAME = { system: "side.themeSystem", light: "side.themeLight", dark: "side.themeDark" } as const
/** The install's keys: settings (a door, not a toggle: the open settings are the page, its tab and the strip's Back;
 *  the key there does nothing, so it never resets the section the player is on), the theme (one key round three picks, the system's side, light, dark: theme.ts) and
 *  the interface's language (a flip). `onLeave` is the drawer's, closed before settings opens. */
export const InstallKeys = (props: { onLeave?: () => void; leaveFor?: (go: () => unknown) => Promise<void> }) => {
  const pg = read(page)
  const toSettings = () =>
    latest(pg) === "settings"
      ? props.onLeave?.()
      : props.leaveFor
        ? void props.leaveFor(() => openSettings())
        : (props.onLeave?.(), openSettings())
  return (
    <>
      <Tip label={t("common.settings")} shortcut="mod+," class="icon sm settings-entry-btn" onClick={toSettings}>
        <Settings />
        <Show when={hasAvailableUpdate()}>
          <span class="update-dot" aria-hidden="true" />
        </Show>
      </Tip>
      <Tip label={t(THEME_NAME[pick()])} class="icon sm" onClick={cycle}>
        <Switch fallback={<Shade />}>
          <Match when={pick() === "light"}>
            <Sun />
          </Match>
          <Match when={pick() === "dark"}>
            <Moon />
          </Match>
        </Switch>
      </Tip>
    </>
  )
}
