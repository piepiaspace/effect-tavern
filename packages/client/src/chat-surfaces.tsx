import type { ReceiptStanding } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import type { PlannedWrite } from "@effect-tavern/runtime/src/catalog/writes.ts"
import type { ChatLiveToolCall } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { Button } from "@ui-sdk/solid/button"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { registry } from "./atom.ts"
import { editCard } from "./pages.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { fetchCards, undoReceipt } from "./wire.ts"
import { readReceipt, readDraft, applyDraft } from "./chat-wire.ts"
import { answer, type Ask } from "./chat-state.ts"
import { shown } from "./chat-view.ts"
import { ask, Drawer } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Caret, Close } from "./icons.tsx"
import { cards, hats, packs, personas, providers, routing } from "./library.ts"

import { notify } from "./toast.ts"

const targetLabel = (kind: PlannedWrite["target"]["kind"]) => {
  switch (kind) {
    case "persona":
      return t("settings.personas")
    case "provider":
      return t("settings.providers")
    case "routing":
      return t("settings.routing")
    case "pack":
      return t("settings.packs")
    case "hat":
      return t("settings.templates")
    case "card":
      return t("settings.cards")
  }
}

export const Write = (props: { plan: PlannedWrite }) => (
  <div class="plan" data-selectable>
    <strong>{props.plan.summary}</strong>
    <dl>
      <For each={props.plan.changes}>
        {(change) => (
          <div>
            <dt>
              {targetLabel(props.plan.target.kind)} {props.plan.target.id}
              {change.path}
            </dt>
            <dd>
              <Show when={change.from !== undefined}>
                <del>{JSON.stringify(change.from)}</del>
              </Show>
              <Show when={change.to !== undefined}>
                <ins>{JSON.stringify(change.to)}</ins>
              </Show>
            </dd>
          </div>
        )}
      </For>
    </dl>
  </div>
)

export const ApprovalCard = (props: { ask: Ask }) => {
  const [sent, setSent] = createSignal(false)
  const [folded, setFolded] = createSignal(false)
  const question = () => props.ask.question
  // The catalog validates the input before asking. Only config.apply carries a PlannedWrite.
  const plan = () => question().op === "config.apply" && (question().input as PlannedWrite)
  const title = () =>
    plan() ? t("chain.approveSettings") : question().op === "receipts.undo" ? t("chat.undo") : question().title
  const reply = (approve: boolean) => {
    if (sent()) return
    setSent(true)
    void answer(props.ask, approve).catch(() => {
      setSent(false)
      notify.error(t("chat.answerFailed"))
    })
  }
  return (
    <div
      class={["chat-ask", { "gate-stub": folded() }]}
      role="group"
      aria-label={title()}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.isComposing && !e.repeat && !folded()) {
          e.preventDefault()
          e.stopPropagation()
          reply(false)
        }
      }}
    >
      <Show
        when={!folded()}
        fallback={
          <Button class="btn ghost sm" onClick={() => setFolded(false)}>
            {t("chain.review")}
          </Button>
        }
      >
        <div class="row">
          <strong>{title()}</strong>
          <Button class="icon sm" aria-label={t("chain.minimize")} onClick={() => setFolded(true)}>
            <Caret />
          </Button>
        </div>
        <p class="why" data-selectable>
          {t(`chat.risk.${question().because}`)}
        </p>
        <Show
          when={plan()}
          fallback={
            <pre class="io" data-selectable>
              {shown(question().input)}
            </pre>
          }
        >
          {(p) => (
            <>
              <Write plan={p()} />
              <details>
                <summary>{t("chat.toolInput")}</summary>
                <pre class="io" data-selectable>
                  {shown(question().input)}
                </pre>
              </details>
            </>
          )}
        </Show>
        <div class="row choices">
          <Button class="btn sm deny" disabled={sent()} onClick={() => reply(false)}>
            {t("chat.deny")}
          </Button>
          <Button class="btn sm primary" disabled={sent()} onClick={() => reply(true)}>
            {t("chat.approve")}
          </Button>
        </div>
      </Show>
    </div>
  )
}

type Artifact = { id: string; call: ChatLiveToolCall }
const targets = { routing, provider: providers, persona: personas, hat: hats, pack: packs, card: cards }

export const ReceiptCard = (props: Artifact) => {
  const [state, setState] = createSignal<ReceiptStanding | "missing" | "failed">()
  const [retry, setRetry] = createSignal(0)
  const [summary, setSummary] = createSignal<string>()
  const undo = async () => {
    const id = props.id
    try {
      await undoReceipt(id)
      if (id === props.id) setState("undone")
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "conflict") reload()
      else report(error)
    }
  }
  const reload = () => setRetry((n) => n + 1)
  // A later tool, an outside client or another tab can move the target. Its library refresh invalidates the standing.
  const target = createMemo(() =>
    props.call.name === "config_apply" ? (props.call.input as PlannedWrite).target.kind : undefined,
  )
  createEffect(
    () => {
      const kind = target()
      if (kind) targets[kind]()
      retry()
      return props.id
    },
    (id) => {
      const ctl = new AbortController()
      void readReceipt(id, ctl.signal).then(
        (view) => {
          if (ctl.signal.aborted) return
          setSummary(view.receipt.summary)
          setState(view.standing)
        },
        (error: unknown) => {
          if (!ctl.signal.aborted)
            setState(error instanceof Error && "code" in error && error.code === "not-found" ? "missing" : "failed")
        },
      )
      return () => ctl.abort()
    },
  )
  return (
    <div class="chat-receipt">
      <span data-selectable>{summary() ?? (props.call.input as Partial<PlannedWrite>).summary}</span>
      <Show when={state() === "undoable"}>
        <Button class="btn sm ghost self-start" pendingAnnouncement={t("common.loading")} onClick={undo}>
          {t("chat.undo")}
        </Button>
      </Show>
      <Show when={state() === "failed"}>
        <Button class="btn sm ghost" onClick={reload}>
          {t("common.retry")}
        </Button>
      </Show>
      <Show when={state() === "conflict"}>
        <span>{t("chain.changed")}</span>
      </Show>
      <Show when={state() === "undone"}>
        <span>{t("chat.undone")}</span>
      </Show>
      <Show when={state() === "missing"}>
        <span>{t("chain.unavailable")}</span>
      </Show>
    </div>
  )
}

export const DraftCard = (props: Artifact) => {
  const [preview, setPreview] = createSignal<string>()
  const load = async () => {
    try {
      const view = await readDraft(props.id)
      setPreview(shown(view.changes?.length ? view.changes : view.card))
    } catch {
      notify.error(t("common.loadFailed"))
    }
  }
  // The draft body can be stored apart, but even then the validated input is on the call.
  const input = () => props.call.input as { summary: string; card: { title?: string; id: string } }
  const title = () => input().card.title || input().card.id || t("chain.draft")
  return (
    <div class="chat-draft">
      <strong data-selectable>{title()}</strong>
      <p data-selectable>{input().summary}</p>
      <div class="row">
        <Button class="btn sm ghost preview" pendingAnnouncement={t("common.loading")} onClick={load}>
          {t("chain.preview")}
        </Button>
        <OpenDraft id={props.id} />
      </div>
      <Drawer open={preview() !== undefined} onClose={() => setPreview(undefined)} label={title()}>
        <div class="drawer-head">
          <h3>{title()}</h3>
          <span class="spacer" />
          <Button class="icon sm" aria-label={t("common.close")} onClick={() => setPreview(undefined)}>
            <Close />
          </Button>
        </div>
        <div class="drawer-body scroller draft-preview">
          <pre data-selectable>{preview()}</pre>
        </div>
      </Drawer>
    </div>
  )
}

const report = (error: unknown) =>
  notify.error(
    t(
      error instanceof Error && "code" in error && error.code === "conflict"
        ? "chat.conflictWrite"
        : "common.actionFailed",
    ),
  )
const openDraft = async (id: string) => {
  const tab = activeOf(registry.get(tabs))
  const current = () => tab.id === registry.get(tabs).active
  const { draft, stale } = await readDraft(id)
  if (!current()) return
  const show = async (card: string, receiptId?: string) => {
    await fetchCards()
    const row = registry.get(cards).find((c) => c.id === card)
    if (!row) return notify.error(t("common.loadFailed"))
    if (current()) await editCard(row.id, "card", receiptId ? { summary: draft.summary, id: receiptId } : undefined)
  }
  if (draft.openedCard) return show(draft.openedCard)
  if (stale) return notify.error(t("chat.conflictWrite"))
  const apply = async () => {
    const { card, receipt } = await applyDraft(id)
    await show(card, receipt?.receipt.id)
  }
  if (!draft.base) return apply()
  ask(t("chat.applyDraft", { card: draft.base.card }), () => void apply().catch(report), "chat.openDraft", "primary")
}

export const OpenDraft = (props: { id: string }) => (
  <Button
    class="btn sm self-start"
    pendingAnnouncement={t("common.loading")}
    onClick={() => openDraft(props.id).catch(report)}
  >
    {t("chat.openDraft")}
  </Button>
)
