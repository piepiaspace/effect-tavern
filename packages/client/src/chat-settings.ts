// The free chat's Run settings as its composer (chat-composer.tsx) and its drawer (chat-run-settings.tsx) both read and
// write them, what an unset one inherits (chat-connection.ts), and where a missing model is picked.
import type { Provider } from "@effect-tavern/provider/src/providers.ts"
import type { ChatMode as Mode, ChatSettings, ChatSettingsPatch } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatInherited } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { createSignal, onCleanup } from "solid-js"
import { AUTHOR } from "./agents.ts"
import { registry } from "./atom.ts"
import { read } from "./bridge.ts"
import { inheritedHere } from "./chat-connection.ts"
import { draftSettings, setDraftSettings } from "./chat-lines.ts"
import { change, held, running } from "./chat-state.ts"
import { t } from "./i18n.ts"
import { agents, providers } from "./library.ts"
import { openSettings } from "./settings-navigation.ts"
import { activeOf, conversationOf, draftKeyOf, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"

const NONE: ChatSettings = {}

/** The Run settings on the stage as they stand now, for a press to read. */
const settingsHere = (): ChatSettings => {
  const tab = activeOf(registry.get(tabs))
  return typeof conversationOf(tab) === "number"
    ? (registry.get(held)?.settings ?? NONE)
    : (registry.get(draftSettings)[draftKeyOf(tab)] ?? NONE)
}

// the model menu of the composer on the page: one per mount, so a composer that left takes only its own away
let menu: (() => void) | undefined
export const offerModels = (open: () => void) => {
  menu = open
  onCleanup(() => {
    if (menu === open) menu = undefined
  })
}
/** Whether a provider in use lists a model to pick. */
export const anyModel = (list: readonly Provider[]) => list.some((p) => p.enabled && p.models.length > 0)
/** To where the model this conversation lacks is picked: an Agent's with none of its own is the author's, every other
 *  is the conversation's, on its composer; with none to pick from, to the providers. */
export const chooseModel = () => {
  const { mode, model } = settingsHere()
  if (!anyModel(registry.get(providers))) openSettings("providers")
  else if (mode === "agent" && !model) openSettings("agents", AUTHOR, "chat")
  else menu?.()
}

/** The Run settings of the conversation on the stage and the writes to them: its own (the server's), or a draft's,
 *  Home's too, until the first line opens a conversation on them. */
export const chatSettings = () => {
  const [saving, setSaving] = createSignal(false)
  const strip = read(tabs)
  const h = read(held)
  const going = read(running)
  const drafts = read(draftSettings)
  const ps = read(providers)
  const roles = read(agents)
  const tab = () => activeOf(strip())
  const on = () => conversationOf(tab())
  const key = () => draftKeyOf(tab())
  const isDraft = () => typeof on() !== "number"
  const settings = (): ChatSettings => (isDraft() ? (drafts()[key()] ?? NONE) : (h()?.settings ?? NONE))
  const inherited = (): ChatInherited =>
    (isDraft() ? undefined : h()?.inherited) ?? inheritedHere(settings(), roles(), ps())
  const save = async (p: ChatSettingsPatch) => {
    const open = h()
    if (isDraft()) {
      if (!going()) setDraftSettings(key(), p)
    } else if (open && on() === open.id) {
      setSaving(true)
      try {
        await change(open.id, { settings: p })
      } finally {
        setSaving(false)
      }
    }
  }
  const patch = (p: ChatSettingsPatch) => void save(p).catch(() => notify.error(t("chat.changeFailed")))
  const draftBusy = () => on() === "draft" && going()
  // Agent's place beside the workshop is Agent's
  const locked = () => !isDraft() || draftBusy() || key() !== tab().id
  const pickMode = (mode: Mode) => {
    if (!locked()) setDraftSettings(key(), { mode })
  }
  return { settings, inherited, save, patch, saving, draftBusy, locked, pickMode }
}
