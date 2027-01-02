// A provider's API key, the same for LLM and Decision providers: a new vault key and the write that points at it as one
// step, and the detail page's key field (typed, revealed, copied, saved).
import type { SecretView } from "@effect-tavern/provider/src/providers.ts"
import type { SecretId } from "@effect-tavern/runtime/src/ids.ts"
import { type Accessor, createSignal, untrack } from "solid-js"
import { registry } from "./atom.ts"
import { t } from "./i18n.ts"
import { secrets } from "./library.ts"
import { notify } from "./toast.tsx"
import { addSecret, deleteSecret, secretValue, setSecret } from "./wire.ts"

export const saveFail = () => notify.error(t("common.saveFailed"))

/** What both kinds of provider have in common here. */
interface Keyed {
  name: string
  secret?: SecretId
}

/** Adds a vault key and runs the write that points at it; when that write is refused, the key goes with it. */
export const withNewSecret = async (
  entry: Parameters<typeof addSecret>[0],
  attach: (id: SecretId) => Promise<void>,
): Promise<void> => {
  const made = await addSecret(entry)
  try {
    await attach(made.id)
  } catch (e) {
    await deleteSecret(made.id).catch(() => undefined) // the refusal is what the player hears about
    throw e
  }
}

/** For handlers and snapshots (the registry, not a tracked read); JSX reads `vault()` itself. */
const secretOf = (p: Keyed): SecretView | undefined => registry.get(secrets).find((s) => s.id === p.secret)

export const createProviderKey = <P extends Keyed>(opts: {
  provider: Accessor<P | undefined>
  /** Points the provider, as it is by then, at its new key. */
  attach: (provider: P, secret: SecretId) => Promise<void>
  /** The key was replaced in place: the provider's record did not change, what was tested with it did. */
  onRekeyed: () => void
  /** Once every provider write asked for so far has landed or failed. */
  settled: () => Promise<void>
}) => {
  const [typed, setTyped] = createSignal("")
  const [reveal, setReveal] = createSignal(false)
  const [plain, setPlain] = createSignal<{ id: string; value: string } | null>(null)
  const [copied, setCopied] = createSignal(false)

  // the provider and the typed text as they are when a save or a probe starts, a snapshot (a probe also starts from an effect)
  const provider = () => untrack(opts.provider)
  const entered = () => untrack(typed).trim()

  let saving: Promise<void> | undefined
  const saved = () => saving ?? Promise.resolve()
  const write = async (): Promise<void> => {
    const x = provider()
    const value = entered()
    if (!x || !value) return
    const own = secretOf(x)
    setTyped("")
    setPlain(null)
    try {
      if (own && own.name === x.name) {
        await setSecret(own.id, { name: own.name, value })
        opts.onRekeyed()
      } else await withNewSecret({ name: x.name, value }, (id) => opts.attach(x, id))
    } catch {
      setTyped((now) => now || value) // nothing kept it: back in the field, unless another is being typed
      saveFail()
    }
  }
  const store = (): Promise<void> => {
    const run = write().finally(() => saving === run && (saving = undefined))
    return (saving = run)
  }
  const flipReveal = async (): Promise<void> => {
    const on = !reveal() // a write lands on the next microtask: read the new value from here, not the signal
    setReveal(on)
    const x = opts.provider()
    if (!on) setPlain(null)
    else if (x && !typed() && secretOf(x)) setPlain({ id: x.secret!, value: await secretValue(x.secret!) })
  }
  return {
    reveal,
    copied,
    setCopied,
    flipReveal,
    saved,
    /** What the field holds: the typed text, else the stored key while the eye is open on it. */
    shown: (x: P) => typed() || (reveal() && plain()?.id === x.secret ? plain()!.value : ""),
    type: (text: string) => {
      setTyped(text)
      setPlain(null)
    },
    storeTyped: () => {
      if (entered()) void store()
    },
    /** What the copy button takes: the typed text, else the stored key. */
    copy: (x: P) => typed().trim() || (secretOf(x) ? secretValue(x.secret!) : ""),
    /** What a probe waits for: a key still being typed goes up first, and an address just left is saved. */
    ready: async () => {
      if (entered()) void store()
      await saved()
      await opts.settled()
    },
  }
}
export type ProviderKey<P extends Keyed> = ReturnType<typeof createProviderKey<P>>
