// The key vault's drawer (the settings page's 模型服务 section, providers.tsx): every secret, named, typed, revealed or
// copied one click at a time, and a new one added. Secrets are their own table (/secrets); the drawer opens from the
// list with no provider in hand, or from a provider's detail, which then has a 使用 on every card.
import type { SecretView } from "@effect-tavern/provider/src/providers.ts"
import { createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { ask, copyKey, Menu, SecretInput, TextInput } from "./controls.tsx"
import { Check, Close, Copy, Eye, EyeOff, Trash } from "./icons.tsx"
import { decision, providers, secrets } from "./library.ts"
import { patchDecisionProvider } from "./decision-wire.ts"
import { addSecret, deleteSecret, putProvider, secretValue, setSecret } from "./wire.ts"
import { notify } from "./toast.tsx"
import { t } from "./i18n.ts"
import { Tip } from "./tooltip.tsx"
import { createTyped } from "./typed.ts"

const AUTH: { value: SecretView["type"]; label: string }[] = [
  { value: "api_key", label: "API Key Header" },
  { value: "auth_token", label: "Bearer Token" },
]

export const VaultDrawer = (props: { for: string | undefined; kind?: "llm" | "decision"; onClose: () => void }) => {
  const vault = read(secrets)
  const list = read(providers)
  const dec = read(decision)
  const target = () => {
    if (!props.for) return undefined
    if (props.kind === "decision") {
      const p = dec().providers.find((x) => x.id === props.for)
      return p && { id: p.id, name: p.name, secret: p.secret, kind: "decision" as const }
    }
    const p = list().find((x) => x.id === props.for)
    return p && { id: p.id, name: p.name, secret: p.secret, kind: "llm" as const, provider: p }
  }
  const [draft, setDraft] = createSignal<{ name: string; type: SecretView["type"]; value: string }>({
    name: "",
    type: "api_key",
    value: "",
  })
  const [adding, setAdding] = createSignal(false)
  const add = async () => {
    if (adding()) return
    const d = draft()
    if (!d.name.trim() || !d.value.trim()) return
    setAdding(true)
    try {
      await addSecret({ name: d.name.trim(), type: d.type, value: d.value.trim() })
      setDraft({ ...d, name: "", value: "" })
    } catch {
      notify.error(t("common.saveFailed"))
    } finally {
      setAdding(false)
    }
  }
  return (
    <>
      <div class="drawer-head">
        <h3>{t("common.vault")}</h3>
        <Show when={target()}>{(p) => <span class="text-footnote text-ink-3 truncate">{p().name}</span>}</Show>
        <span class="spacer" />
        <Tip class="icon sm" label={t("common.close")} onClick={() => props.onClose()}>
          <Close />
        </Tip>
      </div>
      <div class="drawer-body scroller">
        <div class="field-group">
          <span class="label">{t("vault.addKey")}</span>
          <div class="row">
            <div class="input-box sm grow">
              <TextInput
                bare
                placeholder={t("vault.keyName")}
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="next"
                aria-label={t("vault.keyName")}
                value={draft().name}
                onInput={(e) => {
                  const name = e.currentTarget.value
                  setDraft((d) => ({ ...d, name }))
                }}
              />
            </div>
            <Menu
              small
              label={t("vault.auth")}
              value={draft().type}
              options={AUTH}
              onPick={(type) => setDraft((d) => ({ ...d, type }))}
            />
          </div>
          <div class="row">
            <div class="input-box sm grow">
              <SecretInput
                class="mono"
                enterkeyhint="done"
                placeholder={t("vault.key")}
                aria-label={t("vault.key")}
                value={draft().value}
                onInput={(e) => {
                  const value = e.currentTarget.value
                  setDraft((d) => ({ ...d, value }))
                }}
                onKeyDown={(e) => e.key === "Enter" && void add()}
              />
            </div>
            <button
              type="button"
              class="btn sm"
              disabled={adding() || !draft().name.trim() || !draft().value.trim()}
              onClick={() => void add()}
            >
              {t("common.add")}
            </button>
          </div>
        </div>
        <For each={vault()} keyed={(s) => s.id} fallback={<p class="none">{t("vault.empty")}</p>}>
          {(s) => {
            const [plain, setPlain] = createSignal<string | null>(null) // read on the eye's click, dropped on the next
            const [copied, setCopied] = createSignal(false)
            const name = createTyped({
              record: () => s().id,
              saved: () => s().name,
              write: async (text) => {
                const typed = text.trim()
                if (typed) await setSecret(s().id, { name: typed, type: s().type })
              },
              failed: () => notify.error(t("common.saveFailed")),
            })
            const flip = async () => {
              if (plain() !== null) return setPlain(null)
              try {
                setPlain(await secretValue(s().id))
              } catch {
                notify.error(t("common.actionFailed"))
              }
            }
            return (
              <div class="setting-card gap-2 p-3">
                <div class="row">
                  <div class="input-box sm grow">
                    <TextInput
                      bare
                      enterkeyhint="done"
                      value={name.text()}
                      aria-label={t("vault.keyName")}
                      onInput={name.onInput}
                      onChange={name.onChange}
                      onBlur={name.onBlur}
                    />
                  </div>
                  <Menu
                    small
                    label={t("vault.auth")}
                    value={s().type}
                    options={AUTH}
                    onPick={(type) =>
                      void setSecret(s().id, { name: s().name, type }).catch(() => notify.error(t("common.saveFailed")))
                    }
                  />
                  <Tip
                    class="icon sm"
                    label={t("vault.deleteKey")}
                    onClick={() => {
                      const { id, name: called } = s()
                      ask(
                        t("vault.confirmDelete", { name: called }),
                        () => void deleteSecret(id).catch(() => notify.error(t("common.deleteFailed"))),
                      )
                    }}
                  >
                    <Trash />
                  </Tip>
                </div>
                <div class="row">
                  <span class="mono grow px-1 text-footnote text-ink-3 wrap-anywhere">{plain() ?? s().hint}</span>
                  <Tip
                    class="icon sm"
                    label={plain() === null ? t("common.showKey") : t("common.hideKey")}
                    onClick={() => void flip()}
                  >
                    <Show when={plain() !== null} fallback={<Eye />}>
                      <EyeOff />
                    </Show>
                  </Tip>
                  <Tip
                    class="icon sm"
                    label={t("common.copyKey")}
                    onClick={() => void copyKey(secretValue(s().id), setCopied)}
                  >
                    <Show when={copied()} fallback={<Copy />}>
                      <Check />
                    </Show>
                  </Tip>
                  <Show when={target()}>
                    {(tg) => (
                      <Show
                        when={tg().secret === s().id}
                        fallback={
                          <button
                            type="button"
                            class="btn sm"
                            onClick={() => {
                              const current = tg()
                              const write =
                                current.kind === "decision"
                                  ? patchDecisionProvider(current.id, (cur) => ({ ...cur, secret: s().id }))
                                  : putProvider({ ...current.provider, secret: s().id })
                              void write.catch(() => notify.error(t("common.saveFailed")))
                            }}
                          >
                            {t("vault.use")}
                          </button>
                        }
                      >
                        <span class="tag ok">{t("vault.inUse")}</span>
                      </Show>
                    )}
                  </Show>
                </div>
              </div>
            )
          }}
        </For>
      </div>
    </>
  )
}
