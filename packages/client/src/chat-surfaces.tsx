import type { ReceiptStanding, ReceiptView } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import type { PlannedWrite } from "@effect-tavern/runtime/src/catalog/writes.ts"
import type { ChatLiveToolCall, ChoiceAnswer, ChoiceQuestion } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { sameValue } from "@effect-tavern/runtime/src/same.ts"
import { Button } from "@ui-sdk/solid/button"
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
import { saidTo } from "./chat-choice-card.tsx"
import { describe } from "./chat-activity.ts"
import { Changes, changesOf, type Change } from "./chat-diff.tsx"
import { ChatHistory, named, ToolIcon, useNames } from "./chat-trace.tsx"
import { Code } from "./code.tsx"
import { outline } from "./outline.ts"
import { ask, Drawer } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Close, Restore } from "./icons.tsx"
import { roleOf } from "./agents.ts"
import { agents, cards, cardTitle, hats, packs, personas, providers } from "./library.ts"
import { notify } from "./toast.tsx"

/** What the player answered to a question (`ask_user`), one quiet line where it was asked, for as long as the turn is
 *  there: the call's own record says it, so it is the same after a reload. */
const verdict = (call: ChatLiveToolCall): string | undefined => {
  if (call.name !== "ask_user") return undefined
  const reply = call.output?.storage === "inline" ? (call.output.value as ChoiceAnswer | null) : undefined
  if (!reply) return undefined
  if (!Object.keys(reply.answers).length) return t("chat.choice.dismissed")
  const { items } = call.input as Pick<ChoiceQuestion, "items">
  return items
    .map((item) => {
      const said = saidTo(item, reply)
      return said ? [said.labels, said.own].filter(Boolean).join(t("trace.sep")) : t("chat.choice.skipped")
    })
    .join(t("chat.sum.sep"))
}
export const Decided = (props: { calls: readonly ChatLiveToolCall[] }) => {
  const calls = () => props.calls.filter((c) => verdict(c))
  return (
    <For each={calls()} keyed={(c) => c.toolCallId}>
      {(call) => (
        <p class="chat-decided" data-selectable>
          <ToolIcon name={call().name} />
          <span>{verdict(call())}</span>
        </p>
      )}
    </For>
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
  const changes = createMemo(() => changesOf(written()), { equals: sameValue })
  const kind = () => line().kinds?.[0]
  const object = () => line().object
  const title = () => named(line()) ?? t(line().verb)
  const summary = () => loaded()?.receipt.summary ?? plan().summary
  return (
    <div class="chat-receipt" data-standing={state()}>
      <div class="row title">
        <div class="lead">
          <span class="glyph">
            <ToolIcon name="config_apply" />
          </span>
          <Show
            when={wayTo(target())}
            fallback={
              <span class="heading" data-selectable>
                <Show when={kind() && object()}>
                  <span class="flex-none text-caption font-normal text-ink-3">{t(kind()!)}</span>
                </Show>
                <strong>{object() ?? title()}</strong>
              </span>
            }
          >
            {(go) => (
              <button type="button" class="target" onClick={() => go()()}>
                <Show when={kind() && object()}>
                  <span class="flex-none text-caption font-normal text-ink-3">{t(kind()!)}</span>
                </Show>
                <span class="name">{object() ?? title()}</span>
              </button>
            )}
          </Show>
        </div>
        <Switch>
          <Match when={state() === "undoable"}>
            <Button class="btn sm" pendingAnnouncement={t("common.loading")} onClick={undo}>
              <Restore aria-hidden="true" />
              <span>{t("chat.undo")}</span>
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
      <Show when={summary()}>
        {(text) => (
          <p class="summary" data-selectable>
            {text()}
          </p>
        )}
      </Show>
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
