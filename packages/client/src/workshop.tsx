// The manuscript and prompt tabs share one desk so leaving either tab flushes edits at the card's revision.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { threeWayMerge } from "@effect-tavern/runtime/src/catalog/merge.ts"
import type { CardId } from "@effect-tavern/runtime/src/ids.ts"
import { normalizedAsset } from "@effect-tavern/runtime/src/storage.ts"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs"
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { read } from "./bridge.ts"
import { askRemoveCard, openImportCard } from "./cards.tsx"
import { askAssistant } from "./chat-pages.ts"
import { CheckpointControl, type CheckpointSession } from "./checkpoint-control.tsx"
import { ask, blurField, dialogHandle, Modal } from "./controls.tsx"
import { PersonaFields, WorkshopRow } from "./workshop-fields.tsx"
import { StorybookFields } from "./storybook-fields.tsx"
import { PolicyRows } from "./policy-fields.tsx"
import { host } from "./host.ts"
import { Back, Export, Import, Stack, Trash } from "./icons.tsx"
import { type Key, t } from "./i18n.ts"
import {
  added,
  cardHoles,
  cardOf,
  manuscriptOf,
  renameCardName,
  same,
  withCardName,
  type Manuscript,
  type Opening,
} from "./manuscript.ts"
import {
  close,
  editCard,
  guardClose,
  newCard,
  showCard,
  takeWorkshopTarget,
  toReader,
  WORKSHOP_TABS,
  type WorkshopTab,
} from "./pages.ts"
import { openPromptTree } from "./prompt-tree-state.ts"
import { handOverLine } from "./prompt-parts.tsx"
import { PromptsTab } from "./prompts-tab.tsx"
import { cardDiagnostics } from "./response.ts"
import { activeOf, focusCard, tabs } from "./tab-state.ts"
import { cards } from "./library.ts"
import { registry } from "./atom.ts"
import { notify } from "./toast.ts"
import { Tip } from "./tooltip.tsx"
import { cardFile, reloadAsset, onDownload, saveCard, saveUrl, undoReceipt, wholeCard } from "./wire.ts"
import { NOTICE, WorkshopDiagnosticsModal, type UnsavedStanding } from "./workshop-diagnostics.tsx"
import { WorkshopAliases } from "./workshop-names.tsx"
import { OpeningEditor, WorkshopOpenings } from "./workshop-openings.tsx"
import { WorkshopSource } from "./workshop-source.tsx"

export const DELAY = 800
/** What the page has to say of its saves: nothing, unless one did not go through. */
type Standing = { is: "clean" } | UnsavedStanding
const unsaved = (s: Standing): s is UnsavedStanding => s.is in NOTICE
const standingOf = (e: unknown): Standing => {
  const code = e instanceof Error && "code" in e ? e.code : undefined
  if (code === "card-invalid") return { is: "refused", diagnostics: cardDiagnostics(e) }
  return code === "card-changed" ? { is: "changed", diagnostics: cardDiagnostics(e) } : { is: "failed" }
}

/** One card on the desk. `read` is the card as this page read it, never moved: every save is that card with the
 *  manuscript written into it, so what the page does not show cannot drift however many saves there are. `shelf` is
 *  the card as the shelf holds it by this page's last save and `rev` its revision, which the next save is written
 *  from. A write waits `DELAY` for the next one; saves go one after another, each of the manuscript as it is by then.
 *  A save that would change nothing is not sent, so a page nothing was typed on never saves. `wrote` hears each write
 *  the shelf took, the one moment its checkpoint standing can move. */
const desk = (read: Card, at: string, say: (s: Standing) => void, wrote: () => void) => {
  let [manuscript, shelf, rev] = [manuscriptOf(read), read, at]
  // Keep the local manuscript baseline separate from the last acknowledged server value.
  // Subsequent keystrokes must not undo changes incorporated while the previous PUT was in flight.
  let acknowledged = read
  /** `incoming` over `current`, the shelf's; a conflict is told by its place and what the shelf holds there. */
  const reconcile = (base: Card, current: Card, incoming: Card) => {
    const merged = threeWayMerge(
      normalizedAsset("card", base),
      normalizedAsset("card", current),
      normalizedAsset("card", incoming),
    )
    if (!merged.ok)
      throw Object.assign(new Error("card-changed"), {
        code: "card-changed",
        diagnostics: merged.conflicts.map(({ kind, path, ours }) => ({
          rule: kind,
          path,
          message: typeof ours === "string" ? ours : (JSON.stringify(ours) ?? ""),
        })),
      })
    return merged.value as unknown as Card
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let queue: Promise<boolean> = Promise.resolve(true)
  let [failed, letGone, running] = [false, false, 0]
  /** Now, not after the delay; true when the shelf holds what the page shows. `last`: on the way out of the window. */
  const save = (last = false): Promise<boolean> => {
    clearTimeout(timer)
    timer = undefined
    if (letGone) return Promise.resolve(true)
    running++
    return (queue = queue
      .then(async () => {
        if (letGone) return true
        const next = cardOf(read, manuscript)
        if (same(next, shelf)) {
          if (failed) say({ is: "clean" }) // text put back as the shelf holds it takes the notice with it
          failed = false
          return true
        }
        try {
          let candidate = shelf === acknowledged ? next : reconcile(shelf, acknowledged, next)
          try {
            rev = await saveCard(candidate, rev, last)
          } catch (e) {
            if (standingOf(e).is !== "changed") throw e
            const fresh = await wholeCard(next.id)
            candidate = reconcile(acknowledged, fresh.card, candidate)
            rev = await saveCard(candidate, fresh.rev, last)
          }
          acknowledged = candidate
          shelf = next
          if (failed) say({ is: "clean" })
          failed = false
          wrote()
        } catch (e) {
          failed = true
          say(standingOf(e))
        }
        return !failed
      })
      .finally(() => running--))
  }
  return {
    read,
    manuscript: () => manuscript,
    write: (next: Manuscript) => {
      manuscript = next
      clearTimeout(timer)
      timer = setTimeout(() => void save(), DELAY)
    },
    save,
    async flush() {
      let edited: Manuscript
      do {
        edited = manuscript
        if (!(await save())) return false
      } while (edited !== manuscript)
      return true
    },
    settle: async () => {
      await queue
    },
    clean: () => timer === undefined && running === 0 && !failed && same(cardOf(read, manuscript), shelf),
    pause: () => (clearTimeout(timer), (timer = undefined)),
    /** The page's text given up: what is on the shelf stands, and a save still waiting writes nothing. */
    letGo: () => ((letGone = true), clearTimeout(timer), (timer = undefined)),
  }
}
type Desk = ReturnType<typeof desk>

const TAB_LABEL: Record<WorkshopTab, Key> = {
  card: "workshop.tabCard",
  prompts: "prompts.tab",
  source: "workshop.tabSource",
}

const NewCard = (props: { primary?: boolean }) => (
  <button
    type="button"
    class={["btn", { primary: props.primary === true }]}
    onClick={() => void newCard(t("workshop.untitled"))}
  >
    {t("workshop.new")}
  </button>
)

export const Workshop = () => {
  const shelf = read(cards)
  return (
    <div class="status-page workshop-page">
      <header class="justify-start gap-2">
        <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
          <Back />
        </button>
        <h1 class="flex-none whitespace-nowrap">{t("side.workshop")}</h1>
        <span class="workshop-end flex items-center ml-auto gap-2 min-w-0">
          <Show when={shelf().length}>
            <button type="button" class="btn" onClick={() => openImportCard()}>
              <Import aria-hidden="true" />
              <span>{t("cards.importFile")}</span>
            </button>
            <NewCard />
          </Show>
        </span>
      </header>
      <div class="workshop-body flex-1 min-h-0 overflow-y-auto overscroll-contain">
        <Show
          when={shelf().length}
          fallback={
            <div class="workshop-none flex flex-col items-center justify-center min-h-[60%] gap-3 text-ink-3">
              <p class="m-0">{t("workshop.none")}</p>
              <div class="flex flex-wrap justify-center gap-2">
                <NewCard primary />
                <button type="button" class="btn" onClick={() => openImportCard()}>
                  <Import aria-hidden="true" />
                  <span>{t("cards.importFile")}</span>
                </button>
              </div>
            </div>
          }
        >
          <ul class="flex flex-col list-none mx-auto my-0 p-0 gap-2">
            <For each={shelf()} keyed={(c) => c.id}>
              {(c) => (
                <li class="tile workshop-item flex items-center p-0 pr-2">
                  <button type="button" class="workshop-card" onClick={() => void editCard(c().id)}>
                    <span class="title font-semibold wrap-anywhere">{c().title}</span>
                    <Show when={c().summary}>{(s) => <span class="summary">{s()}</span>}</Show>
                  </button>
                  <span class="workshop-item-actions inline-flex items-center flex-none gap-0.5 text-ink-3">
                    <a
                      class="icon sm"
                      href={cardFile(c().id)}
                      download
                      aria-label={t("cards.exportCard")}
                      data-tip={t("cards.exportCard")}
                      onClick={(e) => void onDownload(e)?.catch(() => {})}
                    >
                      <Export />
                    </a>
                    <Tip label={t("cards.removeCard")} class="icon sm" onClick={() => askRemoveCard(c())}>
                      <Trash />
                    </Tip>
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </div>
  )
}

const leaveSingleLine = (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => {
  if (e.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return
  e.preventDefault()
  e.currentTarget.blur()
}

const EMPTY: Manuscript = {
  title: "",
  summary: "",
  personaName: "",
  personaText: "",
  names: {},
  openings: [],
  prompts: [],
}

export const ManuscriptPage = () => {
  const at = read(focusCard)
  const strip = read(tabs)
  const activeId = createMemo(() => strip().active)
  const [tab, setTab] = createSignal<WorkshopTab>("card")
  const [installs, setInstalls] = createSignal(0) // the card read again: its text is new to every tab
  // the card on the desk, once read: `desk` is none when the shelf has no such card to read
  const [opened, setOpened] = createSignal<{ id: CardId; desk: Desk | null; card: Card | null } | null>(null)
  const [manuscript, setManuscript] = createSignal<Manuscript>(EMPTY)
  const [standing, setStanding] = createSignal<Standing>({ is: "clean" })
  const errorDialog = dialogHandle()
  // a save that went through says nothing; one that did not says so over the page, never in its layout, and stays said
  // until it goes through or the author puts it away
  const UNSAVED = "workshop:unsaved"
  const sayUnsaved = (s: UnsavedStanding) =>
    notify.error(t(NOTICE[s.is]), {
      id: UNSAVED,
      duration: Infinity,
      action: { label: t("inspector.detail"), onAction: () => void errorDialog.open() },
    })
  let said: Standing = { is: "clean" } // as last reported: the signal's read is one flush behind it
  const reportStanding = (next: Standing) => {
    said = next
    setStanding(next)
    if (unsaved(next)) return sayUnsaved(next)
    notify.dismiss(UNSAVED)
    errorDialog.close()
  }
  // the checkpoint standing is read again after a write the shelf took, never on a save that sent nothing (#317)
  const [checkpointTick, setCheckpointTick] = createSignal(0)
  const [undoing, setUndoing] = createSignal(false)
  let draftNotice: string | undefined
  const dismissDraft = () => {
    if (draftNotice) notify.dismiss(draftNotice)
    draftNotice = undefined
  }
  type PageDesk = { id: CardId; desk?: Desk }
  let active: PageDesk | undefined
  const install = (owner: PageDesk, { card, rev }: Awaited<ReturnType<typeof wholeCard>>) => {
    if (active !== owner) return
    const again = owner.desk !== undefined // read again (reread, a revert): the shelf moved under the page
    owner.desk = desk(
      card,
      rev,
      (state) => active === owner && reportStanding(state),
      () => active === owner && setCheckpointTick((n) => n + 1),
    )
    setManuscript(owner.desk.manuscript())
    setInstalls((n) => n + 1)
    reportStanding({ is: "clean" })
    if (again) setCheckpointTick((n) => n + 1)
    setOpened({ id: owner.id, desk: owner.desk, card })
  }
  const undoDraft = async (owner: PageDesk, d: Desk, id: string) => {
    if (active !== owner || owner.desk !== d || !d.clean()) return
    setUndoing(true)
    try {
      await undoReceipt(id)
      const restored = await wholeCard(owner.id)
      if (owner.desk === d && d.clean()) install(owner, restored)
      notify.success(t("chat.undone"))
    } catch (e) {
      notify.error(
        t(e instanceof Error && "code" in e && e.code === "conflict" ? "chat.conflictWrite" : "common.actionFailed"),
      )
    } finally {
      if (active === owner) setUndoing(false)
    }
  }
  // the page is on a card (the tab's): read it whole; leaving it, for another card or another page, saves what is left
  createEffect(
    () => [at(), activeId()] as const,
    ([id]) => {
      if (id === null) return
      const owner: PageDesk = { id }
      active = owner
      const { tab, draft } = takeWorkshopTarget(id)
      setTab(tab)
      setUndoing(false)
      void wholeCard(id).then(
        (whole) => {
          install(owner, whole)
          const d = owner.desk
          if (!d || !draft) return
          draftNotice = draft.id
          notify.success(draft.summary, {
            id: draft.id,
            action: { label: t("chat.undo"), onAction: () => undoDraft(owner, d, draft.id) },
          })
        },
        () => {
          if (active === owner) setOpened({ id, desk: null, card: null })
        },
      )
      return () => {
        active = undefined
        said = { is: "clean" }
        // the toaster flushes, which an effect may not do
        queueMicrotask(() => {
          dismissDraft()
          notify.dismiss(UNSAVED)
        })
        void owner.desk?.save().then((ok) => ok || notify.error(t("common.saveFailed")))
      }
    },
  )
  /** The desk of the card the page is on; none while it is being read. */
  const here = () => {
    const o = opened()
    return o && o.id === at() ? o : null
  }
  // a window hidden or closed may never come back: write now, in a request that outlives the page;
  // Escape over the manuscript flushes through `leave(close)` just like Back, keeping conflict notices visible
  onSettled(() => {
    const hide = () => void (document.hidden && here()?.desk?.save(true))
    document.addEventListener("visibilitychange", hide)
    const offEscape = guardClose("manuscript", (next = close) => void leave(() => next()))
    return () => {
      document.removeEventListener("visibilitychange", hide)
      offEscape()
    }
  })
  /** An edit: the manuscript moved on from the desk's own (the signal's read is one flush behind its write). */
  const write = (f: (m: Manuscript, card: Card) => Manuscript) => {
    const d = here()?.desk
    if (!d || undoing()) return
    dismissDraft()
    const next = f(d.manuscript(), d.read)
    d.write(next)
    setManuscript(next)
  }
  const setOpening = (key: number, field: "title" | "text" | "note", value: string) =>
    write((m) => ({ ...m, openings: m.openings.map((x) => (x.key === key ? { ...x, [field]: value } : x)) }))
  /** An opening off the page; one that says something asks first, for there is no way back. */
  const dropOpening = ({ key, title, text, note }: Opening) => {
    const run = () => write((m) => ({ ...m, openings: m.openings.filter((x) => x.key !== key) }))
    if ([title, text, note].some((s) => s?.trim())) ask(t("workshop.confirmRemove"), run)
    else run()
  }
  const summaryEditor = dialogHandle()
  const editor = dialogHandle()
  const [editingKey, setEditingKey] = createSignal<number | null>(null)
  let deskEl: HTMLElement | undefined
  const openOpening = (key: number) => {
    setEditingKey(key)
    void editor.open()
  }
  const addOpening = () => {
    write((m) => added.opening(m))
    const last = here()?.desk?.manuscript().openings.at(-1)
    if (last) openOpening(last.key)
  }
  const editingOpening = () => {
    const k = editingKey()
    return k !== null ? manuscript().openings.find((x) => x.key === k) : undefined
  }
  /** Off the page by one of its own keys, once the shelf holds what it shows: a save that does not go through keeps
   *  the page, with the notice saying why. */
  const leave = async (to: (id: CardId) => void) => {
    const o = here()
    if (!o) return close()
    const origin = activeOf(registry.get(tabs))
    if ((!o.desk || (await o.desk.flush())) && here() === o && activeOf(registry.get(tabs)) === origin) to(o.id)
  }
  const handOver = () => {
    const d = here()?.desk
    if (!d) return
    void leave((id) => {
      const m = d.manuscript()
      void askAssistant(handOverLine(m.prompts, m.title.trim() || t("workshop.untitled"), id))
    })
  }
  /** The notice's way out: the page's text let go, the card read again as the shelf holds it. */
  const reread = () => {
    const owner = active
    if (!owner) return
    const hadDesk = owner.desk !== undefined
    owner.desk?.letGo()
    if (!hadDesk) setOpened(null)
    void wholeCard(owner.id).then(
      (whole) => install(owner, whole),
      (error) => {
        if (active !== owner) return
        if (hadDesk) reportStanding(standingOf(error))
        else setOpened({ id: owner.id, desk: null, card: null })
      },
    )
  }
  const cardSession = (owner: PageDesk, d: Desk): CheckpointSession => ({
    async flush() {
      blurField()
      if (standing().is === "changed") return { state: "stale" }
      if (await d.flush()) return { state: "clean" }
      return { state: standing().is === "changed" ? "stale" : "invalid" }
    },
    async quiesce() {
      d.pause()
      await d.settle()
    },
    disarm: d.letGo,
    async reload() {
      const [whole] = await Promise.all([wholeCard(owner.id), reloadAsset("card", owner.id)])
      install(owner, whole)
    },
  })
  const otherNames = createMemo(() => cardHoles(manuscript(), here()?.card ?? undefined), {
    equals: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]),
  })
  const notice = () => {
    const s = standing()
    return unsaved(s) ? s : null
  }
  return (
    <Tabs
      class="status-page workshop-page"
      inert={undoing()}
      value={tab()}
      onValueChange={(next) => {
        const to = WORKSHOP_TABS.find((k) => k === next)
        if (!to) return
        blurField()
        setTab(to)
      }}
    >
      <header class="justify-start gap-2">
        <button type="button" class="icon" aria-label={t("common.back")} onClick={() => void leave(close)}>
          <Back />
        </button>
        <h1 class="flex-none whitespace-nowrap">{t("side.workshop")}</h1>
        <Show when={here()?.desk}>
          <TabsList class="wtabs ml-2 max-[72rem]:ml-0" aria-label={t("workshop.tabs")}>
            <For each={WORKSHOP_TABS} keyed={(k) => k}>
              {(k) => <TabsTab value={k()}>{t(TAB_LABEL[k()])}</TabsTab>}
            </For>
          </TabsList>
        </Show>
        <span class="workshop-end flex items-center ml-auto gap-2 min-w-0">
          <Show when={here()?.desk && at()}>
            {(id) => (
              <>
                <CheckpointControl
                  kind="card"
                  id={id()}
                  watch={checkpointTick()}
                  session={cardSession(active!, here()!.desk!)}
                />
                <a
                  class="icon sm"
                  href={cardFile(id())}
                  download
                  aria-label={t("cards.exportCard")}
                  data-tip={t("cards.exportCard")}
                  onClick={(e) => {
                    const d = here()?.desk
                    if (!host() && (!d || d.clean())) return
                    e.preventDefault()
                    const href = e.currentTarget.href
                    void (async () => {
                      if (d && !(await d.flush())) return
                      await saveUrl(href)
                    })().catch(() => notify.error(t("workshop.exportFailed")))
                  }}
                >
                  <Export />
                </a>
                <Tip
                  label={t("cards.removeCard")}
                  class="icon sm"
                  onClick={() => {
                    const d = here()?.desk
                    askRemoveCard(
                      { id: id(), title: manuscript().title.trim() || id() },
                      {
                        before: () => d?.pause(),
                        onRemoved: () => d?.letGo(),
                        onFail: () => notify.error(t("workshop.removeFailed")),
                      },
                    )
                  }}
                >
                  <Trash />
                </Tip>
              </>
            )}
          </Show>
          <button
            type="button"
            class="btn"
            aria-label={t("promptTree.preview")}
            disabled={!here()?.desk}
            onClick={() => void leave((cardId) => openPromptTree({ owner: "card", cardId }))}
          >
            <Stack aria-hidden="true" />
            <span class="workshop-preview-label">{t("promptTree.preview")}</span>
          </button>
          <button
            type="button"
            class="btn"
            disabled={!here()?.desk}
            onClick={() =>
              void leave((id) => {
                const cur = activeOf(registry.get(tabs))
                if (cur.story !== null && cur.card === id) toReader()
                else void showCard(id)
              })
            }
          >
            {t("workshop.play")}
          </button>
        </span>
      </header>
      <Show when={here()?.desk === null}>
        <div class="workshop-body flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <div class="workshop-none flex flex-col items-center justify-center min-h-[60%] gap-3 text-ink-3">
            <p class="m-0">{t("workshop.unreadable")}</p>
            <button type="button" class="btn sm" onClick={reread}>
              {t("workshop.retry")}
            </button>
          </div>
        </div>
      </Show>
      <Show when={here()?.desk}>
        <TabsPanel value="card" class="workshop-desk flex-1 min-h-0" ref={(el: HTMLElement) => (deskEl = el)}>
          <div class="workshop-sheet">
            <div class="workshop-aside">
              <div class="workshop-identity">
                <textarea
                  ref={autosize(() => manuscript().title)}
                  class="workshop-title"
                  rows={1}
                  enterkeyhint="done"
                  aria-label={t("workshop.name")}
                  placeholder={t("workshop.name")}
                  value={manuscript().title}
                  onInput={(e) => write((m) => ({ ...m, title: e.currentTarget.value.replace(/[\r\n]+/g, " ") }))}
                  onKeyDown={leaveSingleLine}
                />
                <ul class="workshop-summary-row">
                  <WorkshopRow
                    label={t("workshop.summary")}
                    text={manuscript().summary}
                    empty={t("workshop.summary")}
                    onOpen={() => void summaryEditor.open()}
                  />
                </ul>
              </div>
              <PersonaFields manuscript={manuscript()} write={write} />
              <section aria-labelledby="workshop-pipeline" class="workshop-toggle-section">
                <div class="workshop-head flex items-center min-h-control-sm pl-0.5">
                  <h2 id="workshop-pipeline">{t("policy.title")}</h2>
                </div>
                <div class="mt-1.5">
                  <PolicyRows
                    label={t("policy.title")}
                    policy={manuscript().pipeline}
                    onPick={(next) => write(({ pipeline: _pipeline, ...m }) => (next ? { ...m, pipeline: next } : m))}
                  />
                </div>
              </section>
              <StorybookFields cardId={here()!.id} card={here()!.card} manuscript={manuscript()} write={write} />
              <WorkshopAliases
                keys={otherNames()}
                names={manuscript().names}
                onCommit={(oldKey, nextKey, value) => write((m) => renameCardName(m, oldKey, nextKey, value))}
                onRemove={(key) => write((m) => withCardName(m, key, ""))}
              />
            </div>
            <WorkshopOpenings
              deskEl={() => deskEl}
              openings={manuscript().openings}
              onAdd={addOpening}
              onOpen={openOpening}
              onRemove={dropOpening}
            />
          </div>
        </TabsPanel>
        <TabsPanel value="prompts" class="workshop-prompts">
          <Show when={tab() === "prompts"}>
            <PromptsTab
              source="card"
              prompts={manuscript().prompts}
              reload={installs()}
              onChange={(prompts) => write((m) => ({ ...m, prompts }))}
              onHandOver={handOver}
            />
          </Show>
        </TabsPanel>
        <TabsPanel value="source" class="workshop-source">
          <Show when={tab() === "source"}>
            <WorkshopSource id={here()!.id} installs={installs()} desk={here()!.desk} notice={notice()} />
          </Show>
        </TabsPanel>
      </Show>
      <Modal title={t("workshop.summary")} full controller={summaryEditor}>
        <textarea
          class="well-full"
          aria-label={t("workshop.summary")}
          placeholder={t("workshop.summary")}
          value={manuscript().summary}
          onInput={(e) => write((m) => ({ ...m, summary: e.currentTarget.value }))}
        />
      </Modal>
      <OpeningEditor
        controller={editor}
        opening={editingOpening()}
        onInput={setOpening}
        onClose={() => setEditingKey(null)}
      />
      <WorkshopDiagnosticsModal
        controller={errorDialog}
        notice={notice()}
        onRetry={() => void here()?.desk?.save()}
        onReread={reread}
        onClose={() => {
          if (unsaved(said)) sayUnsaved(said)
        }}
      />
    </Tabs>
  )
}
