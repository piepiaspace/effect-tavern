// Shared provider helpers and API key persistence lifecycle for LLM & Decision providers.
import { identify } from "@effect-tavern/provider/src/names.ts"
import type { SecretView } from "@effect-tavern/provider/src/providers.ts"
import type { SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { type Accessor, createSignal } from "solid-js"
import { registry } from "./atom.ts"
import { read } from "./bridge.ts"
import { t } from "./i18n.ts"
import { nameTable, secrets } from "./library.ts"
import { notify } from "./toast.tsx"
import { addSecret, secretValue, setSecret } from "./wire.ts"

export type ProxyMode = "inherit" | "system" | "direct" | "custom"

export const saveFail = () => notify.error(t("common.saveFailed"))
export const deleteFail = () => notify.error(t("common.deleteFailed"))

/** For handlers and snapshots (the registry, not a tracked read); JSX reads `vault()` itself. */
const secretOf = (p: { secret?: SecretId }): SecretView | undefined =>
  registry.get(secrets).find((s) => s.id === p.secret)

/** A model id matches a search by itself or by its resolved display name. */
export const hit = (id: string, q: string) =>
  `${id} ${identify(read(nameTable)().names, id).displayName}`.toLowerCase().includes(q.toLowerCase())

/** A button inside a group's summary: it acts, the summary does not fold. */
export const quiet = (run: () => void) => (e: MouseEvent) => (e.preventDefault(), e.stopPropagation(), run())

export const withoutKey = <T extends object, K extends keyof T>(obj: T, k: K): Omit<T, K> => {
  const { [k]: _, ...rest } = obj
  return rest
}

export const createProviderKey = <T extends { name: string; secret?: SecretId }>(opts: {
  provider: Accessor<T | undefined>
  attachSecret: (provider: T, secretId: SecretId) => Promise<unknown>
  onRekeyed: () => void
  settled: () => Promise<unknown>
}) => {
  const [typed, setTyped] = createSignal("")
  const [reveal, setReveal] = createSignal(false)
  const [plain, setPlain] = createSignal<{ id: string; value: string } | null>(null)
  const [copied, setCopied] = createSignal(false)

  let savingKey: Promise<void> | undefined
  const keySaved = () => savingKey ?? Promise.resolve()
  const writeKey = async (): Promise<"rekeyed" | "added" | undefined> => {
    const x = opts.provider()
    const value = typed().trim()
    if (!x || !value) return
    const own = secretOf(x)
    setTyped("")
    setPlain(null)
    if (own && own.name === x.name) {
      await setSecret(own.id, { name: own.name, value })
      return "rekeyed"
    }
    const s = await addSecret({ name: x.name, value })
    await opts.attachSecret(x, s.id)
    return "added"
  }
  const storeKey = (): Promise<void> => {
    const run = writeKey()
      .then((how) => {
        if (how === "rekeyed") opts.onRekeyed()
      }, saveFail)
      .finally(() => savingKey === run && (savingKey = undefined))
    return (savingKey = run)
  }
  /** What the field holds: the typed text, else the stored key while the eye is open on it. */
  const shownKey = (x: T) => typed() || (reveal() && plain()?.id === x.secret ? plain()!.value : "")
  const flipReveal = async (): Promise<void> => {
    const on = !reveal() // a write lands on the next microtask: read the new value from here, not the signal
    setReveal(on)
    const x = opts.provider()
    if (!on) {
      setPlain(null)
      return
    }
    if (x && !typed() && secretOf(x)) setPlain({ id: x.secret!, value: await secretValue(x.secret!) })
  }
  const stored = (x: T) => (secretOf(x) ? secretValue(x.secret!) : "")
  /** What a probe waits for: a key still being typed goes up first, and an address just left is saved. */
  const ready = async () => {
    if (typed().trim()) void storeKey()
    await keySaved()
    await opts.settled()
  }

  return {
    typed,
    setTyped,
    reveal,
    plain,
    setPlain,
    copied,
    setCopied,
    keySaved,
    storeKey,
    shownKey,
    flipReveal,
    stored,
    ready,
  }
}

export type ProviderKeyState<T extends { name: string; secret?: SecretId }> = ReturnType<typeof createProviderKey<T>>
