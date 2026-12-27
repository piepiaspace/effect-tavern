import type { ReceiptStanding, ReceiptView } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import type { PlannedWrite } from "@effect-tavern/runtime/src/catalog/writes.ts"
import type {
  ApprovalQuestion,
  ChatLiveToolCall,
  ChoiceAnswer,
  ChoiceQuestion,
} from "@effect-tavern/runtime/src/chat-protocol.ts"
import { Button } from "@ui-sdk/solid/button"
import { Input } from "@ui-sdk/solid/input"
import { useContext, createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js"
import { registry } from "./atom.ts"
import { manuscriptTab } from "./manuscript.ts"
import { flushDesk, withDeskLock } from "./workshop-desk.ts"
import { editCard } from "./pages.ts"
import { openSettings } from "./settings-navigation.ts"
import { edit } from "./tabs.ts"
import { activeOf, tabs } from "./tab-state.ts"
import { fetchCards, undoReceipt } from "./wire.ts"
import { readReceipt, readDraft, applyDraft } from "./chat-wire.ts"
import { answer, type Ask } from "./chat-state.ts"
import { describe } from "./chat-activity.ts"
import { Changes, changesOf, Write, type Change } from "./chat-diff.tsx"
import { ChatHistory, named, ToolIcon, useNames } from "./chat-trace.tsx"
import { Code } from "./code.tsx"
import { outline } from "./outline.ts"
import { ask, Drawer } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Caret, Close } from "./icons.tsx"
import { roleOf } from "./agents.ts"
import { agents, cards, cardTitle, hats, packs, personas, providers } from "./library.ts"

import { notify } from "./toast.ts"

type ApprovalAsk = Ask & { readonly question: ApprovalQuestion }
export const isApproval = (a: Ask): a is ApprovalAsk => a.question.kind === "approval"

/** What the player answered to a call that waited on them, one quiet line where it was asked, for as long as the turn
 *  is there: the call's own record says it (its wait, what came of it), so it is the same after a reload. */
const verdict = (call: ChatLiveToolCall): string | undefined => {
  if (call.name === "ask_user") {
    const reply = call.output?.storage === "inline" ? (call.output.value as ChoiceAnswer | null) : undefined
    if (!reply) return undefined
    if (reply.dismissed) return t("chat.choice.dismissed")
    const { items } = call.input as Pick<ChoiceQuestion, "items">
    return items
      .flatMap(({ id, options }) => {
        if (!Object.hasOwn(reply.answers, id)) return []
        const { selected, freeText } = reply.answers[id]
        const labels = selected.map((s) => options.find((o) => o.id === s)?.label ?? s)
        const said = [...labels, ...(freeText ? [freeText] : [])].join(t("trace.sep"))
        return said ? [said] : []
      })
      .join(t("chat.sum.sep"))
  }
  return call.waitMs === undefined ? undefined : t(call.status === "denied" ? "chat.denied" : "chat.approved")
}
export const Decided = (props: { calls: readonly ChatLiveToolCall[]; alone: boolean }) => {
  const names = useNames()
  // a refused call that is a row of its own has said so already
  const calls = () => props.calls.filter((c) => verdict(c) && !(props.alone && c.status === "denied"))
  return (
    <For each={calls()} keyed={(c) => c.toolCallId}>
      {(call) => (
        <p class="chat-decided" data-selectable>
          <ToolIcon name={call().name} />
          <span>
            {[call().name !== "ask_user" && t(describe(call(), names).verb), verdict(call())]
              .filter(Boolean)
              .join(t("chat.sum.sep"))}
          </span>
        </p>
      )}
    </For>
  )
}

/** A call held for the player's word. It says the call as its row in the trace does, why the conversation asks, and
 *  what would change; set aside, it is one key that brings it back. Escape on the card declines. */
export const ApprovalCard = (props: { ask: ApprovalAsk; call?: ChatLiveToolCall }) => {
  const [sent, setSent] = createSignal(false)
  const [folded, setFolded] = createSignal(false)
  const [feedback, setFeedback] = createSignal("")
  const names = useNames()
  const question = () => props.ask.question
  /** The call's wire name; without the call, the one its operation stands for (`catalog.external.<wire>`). */
  const toolName = () =>
    props.call?.name ??
    question()
      .op.replace(/^catalog\.external\./, "")
      .replace(".", "_")
  // The catalog validates the input before asking. Only config.apply carries a PlannedWrite.
  const plan = () => question().op === "config.apply" && (question().input as PlannedWrite)
  const line = createMemo(() => describe({ name: toolName(), input: question().input }, names))
  const known = () => line().verb !== "trace.tool"
  const title = () => (known() ? t(line().verb) : question().title)
  // An undo names only a receipt: what it would take back is read off the receipt, as its own card reads it.
  const [undone, setUndone] = createSignal<ReceiptView>()
  createEffect(
    () => (question().op === "receipts.undo" ? (question().input as { id?: unknown } | null)?.id : undefined),
    (id) => {
      if (typeof id !== "string") return
      const ctl = new AbortController()
      void readReceipt(id, ctl.signal).then(setUndone, () => {})
      return () => ctl.abort()
    },
  )
  const back = createMemo(() => {
    const view = undone()
    if (!view) return undefined
    const { targetKind: kind, targetId: id, summary } = view.receipt
    return {
      what: named(describe({ name: "config_apply", input: { target: { kind, id } } }, names)),
      summary,
      // an undo is the same write backwards
      changes: changesOf(view.changes.map((c) => ({ path: c.path, before: c.after, after: c.before }))),
    }
  })
  const reply = (approve: boolean, enableAutoApply?: true) => {
    if (sent()) return
    setSent(true)
    const note = feedback().trim()
    void answer(props.ask, {
      kind: "approval",
      approve,
      ...(!approve && note && { feedback: note }),
      ...(enableAutoApply && { enableAutoApply }),
    }).catch(() => {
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
        <div class="row title">
          <span class="glyph">
            <ToolIcon name={toolName()} />
          </span>
          <strong>{title()}</strong>
          <Show when={known() && (back()?.what ?? named(line()))}>{(what) => <span class="what">{what()}</span>}</Show>
          <span class="spacer" />
          <Button class="icon sm" aria-label={t("chain.minimize")} onClick={() => setFolded(true)}>
            <Caret />
          </Button>
        </div>
        <p class="why" data-selectable>
          {t(`chat.risk.${question().because}`)}
        </p>
        <Switch
          fallback={
            <Show when={!undone() && question().input !== null && Object.keys(question().input as object).length}>
              <Code class="io" chrome={false} lang="yaml" text={outline(question().input)} />
            </Show>
          }
        >
          <Match when={plan()}>{(p) => <Write plan={p()} />}</Match>
          <Match when={back()}>
            {(b) => (
              <div class="plan">
                <p data-selectable>{b().summary}</p>
                <Changes changes={b().changes} />
              </div>
            )}
          </Match>
        </Switch>
        <Input
          class="deny-feedback"
          aria-label={`${title()} — ${t("chat.denyFeedback")} (${question().toolCallId})`}
          value={feedback()}
          disabled={sent()}
          onValueChange={setFeedback}
        />
        <div class="row choices">
          <Button class="btn sm deny" disabled={sent()} onClick={() => reply(false)}>
            {t("chat.deny")}
          </Button>
          <Show when={question().op === "config.apply"}>
            <Button class="btn sm ghost" disabled={sent()} onClick={() => reply(true, true)}>
              {t("chat.approveAll")}
            </Button>
          </Show>
          <Button class="btn sm primary" disabled={sent()} onClick={() => reply(true)}>
            {t("chat.approve")}
          </Button>
        </div>
      </Show>
    </div>
  )
}

type Artifact = { id: string; call: ChatLiveToolCall }
const targets = {
  agent: agents,
  routing: agents,
  provider: providers,
  persona: personas,
  hat: hats,
  pack: packs,
  card: cards,
}
const sections = { provider: "providers", persona: "personas", hat: "templates", pack: "packs" } as const
/** The way to what a receipt changed: its settings, or the card in the workshop. None once it is gone. */
const wayTo = (at: { kind: keyof typeof targets; id: string } | undefined): (() => void) | undefined => {
  if (!at) return undefined
  const { kind, id } = at
  // a line written before the roles took over from the routing row
  if (kind === "routing") return () => openSettings("agents")
  if (kind === "agent") return roleOf(agents(), id) && (() => openSettings("agents", id))
  if (kind === "card") {
    const card = cards().find((c) => c.id === id)
    return card && (() => void editCard(card.id))
  }
  return targets[kind]().some((x) => x.id === id) ? () => openSettings(sections[kind], id) : undefined
}

export const ReceiptCard = (props: Artifact) => {
  const history = useContext(ChatHistory)
  const [state, setState] = createSignal<ReceiptStanding | "missing" | "failed">()
  const [retry, setRetry] = createSignal(0)
  const [loaded, setLoaded] = createSignal<ReceiptView>()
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
  const plan = () => props.call.input as Partial<PlannedWrite>
  // A later tool, an outside client or another tab can move the target. Its library refresh invalidates the standing.
  const target = createMemo(
    () => {
      const view = loaded()
      if (view) return { kind: view.receipt.targetKind, id: view.receipt.targetId }
      if (props.call.name === "config_apply" && plan().target) return plan().target
      return history().receipts.get(props.id)
    },
    { equals: (a, b) => a?.kind === b?.kind && a?.id === b?.id },
  )
  createEffect(
    () => {
      const kind = target()?.kind
      if (kind) targets[kind]()
      retry()
      return props.id
    },
    (id) => {
      const ctl = new AbortController()
      void readReceipt(id, ctl.signal).then(
        (view) => {
          if (ctl.signal.aborted) return
          setLoaded(view)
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
  const names = useNames()
  const line = createMemo(() => {
    const t = target()
    return describe({ name: "config_apply", input: t ? { target: { kind: t.kind, id: t.id } } : {} }, names)
  })
  const written = createMemo(() => plan().changes ?? loaded()?.changes)
  const changes = createMemo(() => changesOf(written()))
  return (
    <div class="chat-receipt" data-standing={state()}>
      <div class="row title">
        <span class="glyph">
          <ToolIcon name="config_apply" />
        </span>
        <Show when={wayTo(target())} fallback={<strong data-selectable>{named(line()) ?? t(line().verb)}</strong>}>
          {(go) => (
            <button type="button" class="target" onClick={() => go()()}>
              {named(line()) ?? t(line().verb)}
            </button>
          )}
        </Show>
        <span class="spacer" />
        <Switch>
          <Match when={state() === "undoable"}>
            <Button class="btn sm ghost" pendingAnnouncement={t("common.loading")} onClick={undo}>
              {t("chat.undo")}
            </Button>
          </Match>
          <Match when={state() === "failed"}>
            <Button class="btn sm ghost" onClick={reload}>
              {t("common.retry")}
            </Button>
          </Match>
          <Match when={state() === "conflict"}>
            <span class="state">{t("chain.changed")}</span>
          </Match>
          <Match when={state() === "undone"}>
            <span class="state">{t("chat.undone")}</span>
          </Match>
          <Match when={state() === "missing"}>
            <span class="state">{t("chain.unavailable")}</span>
          </Match>
        </Switch>
      </div>
      <p data-selectable>{loaded()?.receipt.summary ?? plan().summary}</p>
      <Changes changes={changes()} />
    </div>
  )
}

type Preview = { changes: readonly Change[]; card: unknown }
export const DraftCard = (props: Artifact) => {
  const history = useContext(ChatHistory)
  const [missing, setMissing] = createSignal(false)
  const retired = () => history().retired.get(props.id) ?? (missing() ? "withdrawn" : undefined)
  const gone = (error: unknown) => {
    if (!(error instanceof Error && "code" in error && error.code === "not-found")) return false
    setMissing(true)
    return true
  }
  const [preview, setPreview] = createSignal<Preview>()
  const load = async () => {
    try {
      const view = await readDraft(props.id)
      setPreview({ changes: changesOf(view.changes), card: view.card })
    } catch (error) {
      if (!gone(error)) notify.error(t("common.loadFailed"))
    }
  }
  // The draft body can be stored apart, but even then the validated input is on the call.
  const names = useNames()
  const input = () => props.call.input as { summary: string; edit?: unknown }
  const title = () => describe(props.call, names).object ?? t("chain.draft")
  return (
    <div class="chat-draft">
      <div class="row title">
        <span class="glyph">
          <ToolIcon name="cards_draft" />
        </span>
        <strong data-selectable>{title()}</strong>
        <span class="state">
          {retired() === "replaced"
            ? t("chain.replaced")
            : retired() === "withdrawn"
              ? t("chain.withdrawn")
              : t(input().edit ? "trace.editCard" : "trace.newCard")}
        </span>
      </div>
      <Show when={!retired()}>
        <p data-selectable>{input().summary}</p>
        <div class="row choices">
          <Button class="btn sm ghost preview" pendingAnnouncement={t("common.loading")} onClick={load}>
            {t("chain.preview")}
          </Button>
          <OpenDraft id={props.id} gone={gone} />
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
            <Show when={preview()}>
              {(p) => (
                <Show when={p().changes.length} fallback={<Code chrome={false} lang="yaml" text={outline(p().card)} />}>
                  <Changes changes={p().changes} />
                </Show>
              )}
            </Show>
          </div>
        </Drawer>
      </Show>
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
const openDraft = async (id: string, failed: (error: unknown) => void) => {
  const tab = activeOf(registry.get(tabs))
  const current = () => tab.id === registry.get(tabs).active
  // the card on the desk may be the one the draft goes into: its unsaved words are on the shelf first, or nothing opens
  if ((await flushDesk()) === false) return
  const { draft, stale, changes } = await readDraft(id)
  if (!current()) return
  const show = async (card: string, receiptId?: string) => {
    await fetchCards()
    const row = registry.get(cards).find((c) => c.id === card)
    if (!row) return notify.error(t("common.loadFailed"))
    if (!current()) return
    if (tab.page === "chat" && tab.beside !== undefined) edit({ beside: undefined }) // this conversation goes along
    await editCard(
      row.id,
      manuscriptTab(changesOf(changes).map((change) => change.path)),
      receiptId ? { draft: { summary: draft.summary, id: receiptId } } : undefined,
    )
  }
  if (draft.openedCard) {
    await withDeskLock(() => show(draft.openedCard!))
    return
  }
  if (stale) return notify.error(t("chat.conflictWrite"))
  const apply = () =>
    withDeskLock(async () => {
      const { card, receipt } = await applyDraft(id)
      await show(card, receipt?.receipt.id)
    })
  if (!draft.base) return apply()
  const baseCard = registry.get(cards).find((c) => c.id === draft.base!.card)
  const label = (baseCard && cardTitle(baseCard)) || draft.title || draft.base.card
  ask(t("chat.applyDraft", { card: label }), () => void apply().catch(failed), "chat.openDraft", "primary")
}

export const OpenDraft = (props: { id: string; gone?: (error: unknown) => boolean }) => {
  const failed = (error: unknown) => {
    if (!props.gone?.(error)) report(error)
  }
  return (
    <Button
      class="btn sm self-start"
      pendingAnnouncement={t("common.loading")}
      onClick={() => openDraft(props.id, failed).catch(failed)}
    >
      {t("chat.openDraft")}
    </Button>
  )
}
