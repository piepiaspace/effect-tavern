// The free chat's Run settings as its composer (chat-composer.tsx) and its drawer (chat-run-settings.tsx) both read and
// write them, and what an unset one inherits.
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type {
  ChatModelPair,
  ChatMode as Mode,
  ChatSettings,
  ChatSettingsPatch,
} from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import type { Routing } from "@effect-tavern/runtime/src/session.ts"
import { createSignal } from "solid-js"
import { read } from "./bridge.ts"
import { draftSettings, setDraftSettings } from "./chat-lines.ts"
import { change, held, running } from "./chat-state.ts"
import { t } from "./i18n.ts"
import { providers, routing } from "./library.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"

const NONE: ChatSettings = {}
export const entryOf = (ps: readonly Provider[], pair: ChatModelPair | null | undefined) => {
  if (!pair) return undefined
  const provider = ps.find((p) => p.id === pair.provider)
  const model = provider?.models.find((m) => m.id === pair.model)
  return provider && model ? { provider, model } : undefined
}

/** The main model and its connection's own effort and output cap: what `{}` runs on (the server's ChatInherited). */
const inheritedHere = (route: Routing, ps: readonly Provider[]): ChatInherited => {
  const pair = route.default ?? null
  const m = entryOf(ps, pair)?.model
  return {
    model: pair,
    ...(m?.effort && { effort: m.effort }),
    ...(m?.maxOutputTokens !== undefined &&
      Number.isInteger(m.maxOutputTokens) &&
      m.maxOutputTokens > 0 && {
        maxOutputTokens: m.maxOutputTokens,
      }),
  }
}

/** The active tab's Run settings and the writes to them: a conversation's own (the server's), or a draft's, Home's too,
 *  until the first line opens a conversation on them. */
export const chatSettings = () => {
  const [saving, setSaving] = createSignal(false)
  const strip = read(tabs)
  const h = read(held)
  const going = read(running)
  const drafts = read(draftSettings)
  const ps = read(providers)
  const route = read(routing)
  const tab = () => activeOf(strip())
  const isDraft = () => typeof tab().chat !== "number"
  const settings = (): ChatSettings => (isDraft() ? (drafts()[tab().id] ?? NONE) : (h()?.settings ?? NONE))
  const inherited = (): ChatInherited => (isDraft() ? undefined : h()?.inherited) ?? inheritedHere(route(), ps())
  const save = async (p: ChatSettingsPatch) => {
    const on = h()
    if (isDraft()) {
      if (!going()) setDraftSettings(tab().id, p)
    } else if (on && tab().chat === on.id) {
      setSaving(true)
      try {
        await change(on.id, { settings: p })
      } finally {
        setSaving(false)
      }
    }
  }
  const patch = (p: ChatSettingsPatch) => void save(p).catch(() => notify.error(t("chat.changeFailed")))
  const draftBusy = () => tab().chat === "draft" && going()
  const locked = () => !isDraft() || draftBusy()
  const pickMode = (mode: Mode) => {
    if (!locked()) setDraftSettings(tab().id, { mode })
  }
  return { settings, inherited, save, patch, saving, draftBusy, locked, pickMode }
}
