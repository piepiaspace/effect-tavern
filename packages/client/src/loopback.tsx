// The desktop app's loopback for outside agents (the app's loopback.go): turned on here, the agent given a ready
// configuration to paste, the token renewed when it went where it should not. The token never shows on screen; the
// copy carries it, marked as a secret for the clipboard. Only the app's host has it, and only a desktop's says so.
import { NumberInput, NumberInputControl, NumberInputGroup } from "@ui-sdk/solid/number-input"
import { createSignal, onSettled, Show } from "solid-js"
import { Segment, Switch as ToggleSwitch } from "./controls.tsx"
import { listenerChanged } from "./host-facts.ts"
import { copyText, host, type LoopbackState } from "./host.ts"
import { t } from "./i18n.ts"
import { Check, Copy, Refresh } from "./icons.tsx"
import { notify } from "./toast.tsx"
import { Tip } from "./tooltip.tsx"

type ClientFormat = "json" | "claude" | "codex"
const NAME = "effect-tavern"
const HIDDEN = "•".repeat(12)

/** What an agent is given, ready to paste: an `mcpServers` entry (Claude Code's .mcp.json and the clients that share
 *  its shape), Claude Code's command, or Codex's config.toml table. */
const clientConfig = (format: ClientFormat, url: string, token: string): string => {
  const bearer = `Bearer ${token}`
  if (format === "claude")
    return ["claude", "mcp", "add", "--transport", "http", NAME, url, "--header", `"Authorization: ${bearer}"`].join(
      " ",
    )
  if (format === "codex")
    return `[mcp_servers.${NAME}]\nurl = "${url}"\nhttp_headers = { "Authorization" = "${bearer}" }`
  return JSON.stringify({ mcpServers: { [NAME]: { type: "http", url, headers: { Authorization: bearer } } } }, null, 2)
}

export const LoopbackPrefs = () => {
  const loopback = host()?.loopback
  const [state, setState] = createSignal<LoopbackState | null>(null)
  const [format, setFormat] = createSignal<ClientFormat>("json")
  const [busy, setBusy] = createSignal(false)
  const [copied, setCopied] = createSignal(false)
  // the port as typed, till Enter or leaving the field moves the listener there
  const [typed, setTyped] = createSignal<number | null | undefined>(undefined)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  onSettled(() => {
    void loopback?.state().then(setState, () => {})
    return () => clearTimeout(copyTimer)
  })
  const apply = (change: Promise<LoopbackState>, done?: () => void) => {
    setBusy(true)
    void change
      .then(
        (next) => {
          listenerChanged(next)
          setState(next)
          done?.()
        },
        () => notify.error(t("loopback.failed"), "loopback"),
      )
      .finally(() => setBusy(false))
  }
  const movePort = (s: LoopbackState, port: number | null) => {
    setTyped(undefined)
    if (port !== null && port !== s.port) apply(loopback!.setPort(port))
  }
  const copy = (s: LoopbackState) => {
    if (!s.url || !s.token) return
    void copyText(clientConfig(format(), s.url, s.token), { concealed: true }).then((ok) => {
      if (!ok) return notify.error(t("common.actionFailed"), "loopback")
      setCopied(true)
      clearTimeout(copyTimer)
      copyTimer = setTimeout(() => setCopied(false), 1600)
    })
  }
  return (
    <Show when={loopback && state()?.available ? state() : undefined}>
      {(s) => (
        <div class="general-pref-row">
          <div class="general-pref-line">
            <span class="text-body font-medium text-ink">{t("loopback.title")}</span>
            <ToggleSwitch
              label={t("loopback.title")}
              on={s().enabled}
              disabled={busy()}
              onFlip={() => apply(loopback!.setEnabled(!s().enabled))}
            />
          </div>
          <Show when={s().enabled}>
            <div class="loopback-body">
              <Show when={s().problem}>
                {(problem) => (
                  <p class="text-caption text-danger" role="alert">
                    {t(problem() === "port-busy" ? "loopback.portBusy" : "loopback.listenFailed", {
                      port: String(s().port ?? ""),
                    })}
                  </p>
                )}
              </Show>
              <div class="general-pref-line">
                <span class="text-caption text-ink-2">{t("loopback.port")}</span>
                <NumberInput
                  class="loopback-port"
                  min={1024}
                  max={65535}
                  step={1}
                  format={{ useGrouping: false, maximumFractionDigits: 0 }}
                  value={typed() === undefined ? (s().port ?? null) : (typed() ?? null)}
                  disabled={busy()}
                  // a value set whole (an agent's, a script's) moves at once; typing moves once it is done
                  onValueChange={(port, { reason }) => (reason === "imperative" ? movePort(s(), port) : setTyped(port))}
                  onValueCommit={(port) => movePort(s(), port)}
                >
                  <NumberInputGroup class="input-box">
                    <NumberInputControl aria-label={t("loopback.port")} enterkeyhint="done" class="tabular-nums" />
                  </NumberInputGroup>
                </NumberInput>
              </div>
              <Show when={s().url}>
                {(url) => (
                  <>
                    <div class="general-pref-line">
                      <Segment<ClientFormat>
                        small
                        label={t("loopback.format")}
                        value={format()}
                        options={[
                          { value: "json", label: t("loopback.formatJson") },
                          { value: "claude", label: t("loopback.formatClaude") },
                          { value: "codex", label: t("loopback.formatCodex") },
                        ]}
                        onPick={setFormat}
                      />
                      <div class="flex items-center gap-1">
                        <Tip class="icon sm" label={t("loopback.copy")} onClick={() => copy(s())}>
                          <Show when={copied()} fallback={<Copy aria-hidden="true" />}>
                            <Check class="text-ok" aria-hidden="true" />
                          </Show>
                        </Tip>
                        <Tip
                          class="icon sm"
                          label={t("loopback.renew")}
                          disabled={busy()}
                          onClick={() =>
                            apply(loopback!.renewToken(), () => notify.info(t("loopback.renewed"), "loopback"))
                          }
                        >
                          <Refresh aria-hidden="true" />
                        </Tip>
                      </div>
                    </div>
                    <pre data-selectable class="loopback-config scroller">
                      <code>{clientConfig(format(), url(), HIDDEN)}</code>
                    </pre>
                  </>
                )}
              </Show>
            </div>
          </Show>
        </div>
      )}
    </Show>
  )
}
