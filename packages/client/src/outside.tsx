import type { PlannedWrite } from "@effect-tavern/runtime/src/catalog/writes.ts"
import { Write } from "./chat-diff.tsx"
import type {
  LiveFrame,
  OutsideAnswer,
  OutsideAsk,
  OutsideSettings,
  UiFocus,
} from "@effect-tavern/runtime/src/outside.ts"
import { readTurnEvents } from "@effect-tavern/runtime/src/sse-stream.ts"
import { AlertDialog, AlertDialogContent, AlertDialogTitle } from "@ui-sdk/solid/alert-dialog"
import { createSignal, onSettled, Show } from "solid-js"
import { registry } from "./atom.ts"
import { Segment } from "./controls.tsx"
import { t } from "./i18n.ts"
import { req } from "./route.ts"
import { kindOf } from "./stage-sync.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { notify } from "./toast.ts"
import { refreshChange } from "./wire.ts"

export const OutsidePrefs = () => {
  const [settings, setSettings] = createSignal<OutsideSettings>()
  const [saving, setSaving] = createSignal(false)
  onSettled(() => {
    void req("GET /outside").then(setSettings, () => notify.error(t("common.loadFailed")))
  })
  const save = (scope: OutsideSettings["scope"]) => {
    if (saving() || scope === settings()?.scope) return
    setSaving(true)
    void req("PUT /outside", { payload: { scope } })
      .then(setSettings, () => notify.error(t("common.saveFailed")))
      .finally(() => setSaving(false))
  }
  return (
    <Show when={settings()?.scope}>
      {(scope) => (
        <div class="general-pref-row">
          <div class="general-pref-line">
            <span class="text-body font-medium text-ink">{t("outside.scopeLabel")}</span>
            <div inert={saving()}>
              <Segment
                small
                label={t("outside.scopeLabel")}
                value={scope()}
                options={[
                  { value: "readonly", label: t("outside.scope.readonly") },
                  { value: "workspace", label: t("outside.scope.workspace") },
                  { value: "admin", label: t("outside.scope.admin") },
                ]}
                onPick={save}
              />
            </div>
          </div>
          <p class="mt-1 text-footnote text-ink-2" aria-live="polite">
            {t(`outside.access.${scope()}`)}
          </p>
        </div>
      )}
    </Show>
  )
}

const connect = (receive: (frame: LiveFrame) => void, reset: () => void) => {
  const ac = new AbortController()
  const signal = ac.signal
  let retry: ReturnType<typeof setTimeout> | undefined
  let sending = Promise.resolve()
  let last = ""
  const publish = () => {
    const { page, card, story, chat } = activeOf(registry.get(tabs))
    const body = JSON.stringify({
      page: kindOf(page),
      ...(typeof chat === "number" && { chat }),
      ...(card !== null && { card }),
      ...(story !== null && { story }),
    } satisfies UiFocus)
    if (body === last) return
    last = body
    sending = sending
      .then(async () => {
        if (body !== last || signal.aborted) return
        await fetch("/api/live/focus", { method: "PUT", headers: { "content-type": "application/json" }, body, signal })
      })
      .catch(() => {})
  }
  let off: (() => void) | undefined
  let delay = 1000
  const listen = async () => {
    try {
      const response = await fetch("/api/live", { signal })
      if (signal.aborted) return
      if (response.status >= 500) throw new Error()
      if (!response.ok || !response.body || !response.headers.get("content-type")?.startsWith("text/event-stream"))
        return
      delay = 1000
      last = ""
      publish()
      off = registry.subscribe(tabs, publish)
      await readTurnEvents<LiveFrame>(response.body, receive, signal)
    } catch {
      // A disconnected host replays unanswered requests when the listener returns.
    } finally {
      off?.()
    }
    if (!signal.aborted) {
      reset()
      retry = setTimeout(() => void listen(), delay)
      delay = Math.min(30000, delay * 2)
    }
  }
  void listen()
  return () => {
    ac.abort()
    clearTimeout(retry)
  }
}

const Approval = (props: { ask: OutsideAsk; dismiss: () => void }) => {
  const plan = () => props.ask.op === "config.apply" && (props.ask.input as PlannedWrite)
  const [busy, setBusy] = createSignal(false)
  const answer = async (approved: boolean) => {
    if (busy()) return
    setBusy(true)
    try {
      const response = await fetch("/api/live/answers", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: props.ask.id, approved } satisfies OutsideAnswer),
      })
      if (!response.ok && response.status !== 410) throw new Error()
      props.dismiss()
    } catch {
      setBusy(false)
      notify.error(t("chat.answerFailed"))
    }
  }
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) void answer(false)
      }}
    >
      <AlertDialogContent class="confirm">
        <AlertDialogTitle render={(part) => <p {...part} />}>{t("outside.request")}</AlertDialogTitle>
        <Show when={props.ask.client}>
          {(client) => <p class="break-all">{t("outside.client", { name: client() })}</p>}
        </Show>
        <p>
          {props.ask.op} · {t(`outside.risk.${props.ask.because}`)}
        </p>
        <div class="max-h-[40dvh] overflow-auto">
          <Show
            when={plan()}
            fallback={
              <pre data-selectable class="whitespace-pre-wrap break-all">
                {JSON.stringify(props.ask.input, null, 2)}
              </pre>
            }
          >
            {(p) => <Write plan={p()} />}
          </Show>
        </div>
        <div class="row">
          <button type="button" class="btn" disabled={busy()} onClick={() => void answer(false)}>
            {t("outside.deny")}
          </button>
          <button type="button" class="btn primary" disabled={busy()} onClick={() => void answer(true)}>
            {t("outside.approve")}
          </button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export const OutsideLive = () => {
  const [pending, setPending] = createSignal<readonly OutsideAsk[]>([])
  const dismiss = (id: string) => setPending((list) => list.filter((q) => q.id !== id))
  let updates = Promise.resolve()
  onSettled(() =>
    connect(
      (frame) => {
        switch (frame.kind) {
          case "ask":
            setPending((list) => [...list, frame.ask])
            break
          case "settled":
            dismiss(frame.id)
            break
          case "changed":
            updates = updates.then(async () => {
              for (const change of frame.changes)
                await refreshChange(change).catch(() => notify.error(t("common.loadFailed")))
            })
        }
      },
      () => setPending([]),
    ),
  )
  return (
    <Show when={pending()[0]} keyed>
      {(q) => <Approval ask={q} dismiss={() => dismiss(q.id)} />}
    </Show>
  )
}
