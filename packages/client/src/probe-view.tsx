// A probe as settings 模型服务 shows it (probe.ts holds the runs): a connectivity result in a tag's words, a failed one
// in full with its request, and the test key on a model's row.
import type { Probe } from "@effect-tavern/provider/src/providers.ts"
import { createSignal, Show } from "solid-js"
import { copyKey } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Check, Copy } from "./icons.tsx"
import { result, type Slot } from "./probe.ts"
import { Tip } from "./tooltip.tsx"

const took = (ms: number) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`)
export const verdict = (p: Probe): { text: string; tone: "ok" | "bad" | "" } =>
  !p.url
    ? { text: t("providers.cannotProbe"), tone: "bad" }
    : p.status === 0
      ? { text: t("providers.unreachable"), tone: "bad" }
      : p.ok
        ? { text: t("providers.connected", { what: took(p.ms) }), tone: "ok" }
        : p.status === 401 || p.status === 403
          ? { text: t("providers.keyRejected"), tone: "bad" }
          : p.status === 404
            ? { text: t("providers.noListing"), tone: "" }
            : p.status < 300
              ? { text: t("providers.notListing"), tone: "bad" }
              : { text: t("providers.connectedHttp", { status: p.status }), tone: "bad" }
const sent = (p: Probe) =>
  p.url ? `${p.method} ${p.url}${p.status ? t("providers.arrowHttp", { status: p.status }) : ""}` : undefined
const ERR_CAP = 300
export const ProbeError = (props: { probe: Probe }) => {
  const [copied, setCopied] = createSignal(false)
  const error = () => props.probe.error ?? ""
  // the code, unless the message already opens with it (Bun's fetch errors do)
  const code = () => (props.probe.code && !error().startsWith(props.probe.code) ? `${props.probe.code}: ` : "")
  const full = () => [sent(props.probe), `${code()}${error()}`].filter(Boolean).join("\n")
  return (
    <div class="probe-err flex items-start gap-2 py-2 pr-2 pl-3 rounded-base">
      <div class="flex flex-col flex-1 min-w-0 gap-0.5 text-footnote text-danger whitespace-pre-wrap wrap-anywhere">
        <Show when={sent(props.probe)}>{(s) => <span class="mono text-caption text-ink-2">{s()}</span>}</Show>
        <span>
          {code()}
          {error().length > ERR_CAP ? `${error().slice(0, ERR_CAP)}…` : error()}
        </span>
      </div>
      <Tip class="icon sm" label={t("providers.copyError")} onClick={() => void copyKey(full(), setCopied)}>
        <Show when={copied()} fallback={<Copy />}>
          <Check />
        </Show>
      </Tip>
    </div>
  )
}
export const ProbeButton = (props: { slot: Slot<Probe>; label: string; disabled?: boolean; onClick: () => void }) => {
  const res = () => result(props.slot)
  return (
    <button
      type="button"
      class={{ "m-probe": true, ok: !!res()?.ok, bad: res()?.ok === false }}
      aria-label={props.label}
      disabled={props.disabled || props.slot.state === "running"}
      onClick={() => props.onClick()}
    >
      {props.slot.state === "idle"
        ? t("providers.probe")
        : props.slot.state === "running"
          ? "…"
          : res()?.ok
            ? took(res()!.ms)
            : t("providers.failed")}
    </button>
  )
}
