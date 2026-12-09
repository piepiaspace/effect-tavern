import type { CardId } from "@effect-tavern/runtime/src/ids.ts"
// The workshop: where a card is written. Two pages. `Workshop` is its own list of
// the install's cards with New at its head, on any tab; `ManuscriptPage` is one card open in a two-tab workbench:
// Tab 1 (卡面与开场): title, one-line summary, default POV, default player persona, and openings.
// Tab 2 (提示词): the shared `PromptsTab(source="card")` editing `card.lore` and `card.fiction`.
//
// Both tabs share one `desk` (debounced autosave with `rev` optimistic locking and `CheckpointControl`), so switching
// tabs or leaving via Back / Play / Preview always flushes cleanly without overwriting unseen changes.
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import type { JSX } from "@solidjs/web"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs"
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { read } from "./bridge.ts"
import { askRemoveCard, openImportCard } from "./cards.tsx"
import { CheckpointControl, type CheckpointSession } from "./checkpoint-control.tsx"
import { ask, blurField, dialogHandle, Modal, Switch } from "./controls.tsx"
import { host } from "./host.ts"
import { Back, Export, Import, Plus, Stack, Trash } from "./icons.tsx"
import { type Key, t } from "./i18n.ts"
import { leaveInput } from "./layer-tabs.tsx"
import { added, cardHoles, cardOf, manuscriptOf, same, withCardName, type Manuscript } from "./manuscript.ts"
import { browse, close, editCard, guardClose, newCard, takeWorkshopTarget, type WorkshopTab } from "./pages.ts"
import { openPromptTree } from "./prompt-tree-state.ts"
import { PromptsTab } from "./prompts-tab.tsx"
import { activeOf, cards, characterCards, focus, registry, tabs } from "./store.ts"
import { cardFile, reloadAsset, onDownload, saveCard, saveUrl, wholeCard } from "./wire.ts"

/** How long after the last keystroke the card is written. */
export const DELAY = 800
/** Where the card on the desk stands against the shelf. The last three are a save that did not go through. */
type Standing =
  | { is: "clean" | "saving" | "saved" }
  | { is: "refused"; why: string } // the gate's own lines
  | { is: "failed"; why: string } // the request itself
  | { is: "changed" } // the card is not the one this page read any more
const NOTICE: Record<"refused" | "failed" | "changed", Key> = {
  refused: "workshop.refused",
  failed: "workshop.failed",
  changed: "workshop.changed",
}
type Unsaved = Extract<Standing, { is: keyof typeof NOTICE }>
const unsaved = (s: Standing): s is Unsaved => s.is in NOTICE
const standingOf = (e: unknown): Standing => {
  const why = e instanceof Error ? e.message : String(e)
  const code = e instanceof Error && "code" in e ? e.code : undefined
  if (code === "card-invalid") return { is: "refused", why }
  return code === "card-changed" ? { is: "changed" } : { is: "failed", why }
}

/** One card on the desk. `read` is the card as this page read it, never moved: every save is that card with the
 *  manuscript written into it, so what the page does not show cannot drift however many saves there are. `shelf` is
 *  the card as the shelf holds it by this page's last save and `rev` its revision, which the next save is written
 *  from. A write waits `DELAY` for the next one; saves go one after another, each of the manuscript as it is by then.
 *  A save that would change nothing is not sent, so a page nothing was typed on never saves. `wrote` hears each write
 *  the shelf took, the one moment its checkpoint standing can move. */
const desk = (read: Card, at: string, say: (s: Standing) => void, wrote: () => void) => {
  let manuscript = manuscriptOf(read)
  let shelf = read
  let rev = at
  let timer: ReturnType<typeof setTimeout> | undefined
  let queue: Promise<boolean> = Promise.resolve(true)
  let failed = false // the last save did not go through: the page says so until one does, or the text is the card again
  let letGone = false // the author gave this page's text up (the notice's way out): nothing more of it is written
  let running = 0 // saves queued or under way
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
          if (failed) say({ is: "saved" }) // text put back as the shelf holds it takes the notice with it
          failed = false
          return true
        }
        say({ is: "saving" })
        try {
          rev = await saveCard(next, rev, last)
          shelf = next
          failed = false
          say({ is: "saved" })
          wrote()
        } catch (e) {
          failed = true
          say(standingOf(e))
        }
        return !failed
      })
      .finally(() => {
        running--
      }))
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

const WORKSHOP_TABS: readonly WorkshopTab[] = ["card", "prompts"]
const tabLabel = (k: WorkshopTab) => (k === "card" ? t("workshop.tabCard") : t("prompts.tab"))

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
  const list = () => characterCards(shelf())
  return (
    <div class="status-page workshop-page">
      <header class="justify-start gap-2">
        <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
          <Back />
        </button>
        <h1 class="flex-none whitespace-nowrap">{t("side.workshop")}</h1>
        <span class="workshop-end flex items-center ml-auto gap-2 min-w-0">
          <Show when={list().length}>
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
          when={list().length}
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
            <For each={list()} keyed={(c) => c.id}>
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
                      onClick={(e) => void onDownload(e)?.catch(() => {})}
                    >
                      <Export />
                    </a>
                    <button
                      type="button"
                      class="icon sm"
                      aria-label={t("cards.removeCard")}
                      onClick={() => askRemoveCard(c())}
                    >
                      <Trash />
                    </button>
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

/** One section on the Card & openings tab: its heading with an optional + action over its content. */
const Part = (props: { id: string; title: string; add?: string; onAdd?: () => void; children: JSX.Element }) => (
  <section aria-labelledby={props.id}>
    <div class="workshop-head flex items-center justify-between min-h-control-sm pl-1">
      <h2 id={props.id}>{props.title}</h2>
      <Show when={props.add && props.onAdd}>
        <button type="button" class="icon sm" aria-label={props.add} onClick={() => props.onAdd?.()}>
          <Plus />
        </button>
      </Show>
    </div>
    {props.children}
  </section>
)

/** A long text as a row: its preview cut to two lines, opening it full size in its editor; a remove beside it where
 *  the row is one of a list. `label` names a row that stands for one fixed text. */
const Row = (props: { text: string; empty: string; label?: string; onOpen: () => void; onRemove?: () => void }) => (
  <li class="workshop-block flex items-center pr-2">
    <button type="button" class="workshop-open" aria-label={props.label} onClick={() => props.onOpen()}>
      <span class={{ gist: true, "text-ink-3": !props.text.trim() }}>{props.text.trim() || props.empty}</span>
    </button>
    <Show when={props.onRemove}>
      <button type="button" class="icon sm" aria-label={t("common.delete")} onClick={() => props.onRemove?.()}>
        <Trash />
      </button>
    </Show>
  </li>
)

const leaveSingleLine = (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => {
  if (e.isComposing || (e.key !== "Enter" && e.key !== "Escape")) return
  e.preventDefault()
  e.currentTarget.blur()
}

const EMPTY: Manuscript = {
  title: "",
  summary: "",
  hasPlayerCharacter: true,
  personaName: "",
  personaText: "",
  names: {},
  openings: [],
  prompts: [],
}

export const ManuscriptPage = () => {
  const at = read(focus)
  const strip = read(tabs)
  const activeId = createMemo(() => strip().active)
  const [tab, setTab] = createSignal<WorkshopTab>("card")
  const [promptReload, setPromptReload] = createSignal(0)
  // the card on the desk, once read: `desk` is none when the shelf has no such card to read
  const [opened, setOpened] = createSignal<{ id: CardId; desk: Desk | null; card: Card | null } | null>(null)
  const [manuscript, setManuscript] = createSignal<Manuscript>(EMPTY)
  const [standing, setStanding] = createSignal<Standing>({ is: "clean" })
  // the checkpoint standing is read again after a write the shelf took, never on a save that sent nothing (#317)
  const [checkpointTick, setCheckpointTick] = createSignal(0)
  type PageDesk = { id: CardId; desk?: Desk }
  let active: PageDesk | undefined
  const install = (owner: PageDesk, { card, rev }: Awaited<ReturnType<typeof wholeCard>>) => {
    if (active !== owner) return
    const again = owner.desk !== undefined // read again (reread, a revert): the shelf moved under the page
    owner.desk = desk(
      card,
      rev,
      (state) => active === owner && setStanding(state),
      () => active === owner && setCheckpointTick((n) => n + 1),
    )
    setManuscript(owner.desk.manuscript())
    setPromptReload((n) => n + 1)
    setStanding({ is: "clean" })
    if (again) setCheckpointTick((n) => n + 1)
    setOpened({ id: owner.id, desk: owner.desk, card })
  }
  // the page is on a card (the tab's): read it whole; leaving it, for another card or another page, saves what is left
  createEffect(
    () => [at(), activeId()] as const,
    ([id]) => {
      if (id === null) return
      const owner: PageDesk = { id }
      active = owner
      setTab(takeWorkshopTarget(id))
      void wholeCard(id).then(
        (whole) => install(owner, whole),
        () => {
          if (active === owner) setOpened({ id, desk: null, card: null })
        },
      )
      return () => {
        active = undefined
        void owner.desk?.save()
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
    const offEscape = guardClose("manuscript", () => void leave(close))
    return () => {
      document.removeEventListener("visibilitychange", hide)
      offEscape()
    }
  })
  /** An edit: the manuscript moved on from the desk's own (the signal's read is one flush behind its write). */
  const write = (f: (m: Manuscript, card: Card) => Manuscript) => {
    const d = here()?.desk
    if (!d) return
    const next = f(d.manuscript(), d.read)
    d.write(next)
    setManuscript(next)
  }
  const setOpening = (key: number, field: "text" | "note", value: string) =>
    write((m) => ({ ...m, openings: m.openings.map((x) => (x.key === key ? { ...x, [field]: value } : x)) }))
  /** An opening off the page; one that says something asks first, for there is no way back. */
  const dropOpening = (key: number, text: string) => {
    const run = () => write((m) => ({ ...m, openings: m.openings.filter((x) => x.key !== key) }))
    if (text.trim()) ask(t("workshop.confirmRemove"), run)
    else run()
  }
  // the two full-size editors, the persona's text and an opening: both write as they are typed in
  const personaEditor = dialogHandle()
  const editor = dialogHandle()
  const [editingKey, setEditingKey] = createSignal<number | null>(null)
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
        if (hadDesk) setStanding(standingOf(error))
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
      value={tab()}
      onValueChange={(next) => (next === "card" || next === "prompts") && (blurField(), setTab(next))}
    >
      <header class="justify-start gap-2">
        <button type="button" class="icon" aria-label={t("common.back")} onClick={() => void leave(close)}>
          <Back />
        </button>
        <h1 class="flex-none whitespace-nowrap">{t("side.workshop")}</h1>
        <Show when={here()?.desk}>
          <TabsList class="wtabs ml-2 max-[72rem]:ml-0" aria-label={t("workshop.tabs")}>
            <For each={WORKSHOP_TABS} keyed={(k) => k}>
              {(k) => <TabsTab value={k()}>{tabLabel(k())}</TabsTab>}
            </For>
          </TabsList>
        </Show>
        <span class="workshop-end flex items-center ml-auto gap-2 min-w-0">
          <Show when={standing().is === "saving" || standing().is === "saved"}>
            <span class="text-caption text-ink-3" role="status">
              {t(standing().is === "saving" ? "common.saving" : "common.saved")}
            </span>
          </Show>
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
                  onClick={(e) => {
                    const d = here()?.desk
                    if (!host() && (!d || d.clean())) return
                    e.preventDefault()
                    const href = e.currentTarget.href
                    void (async () => {
                      if (d && !(await d.flush())) return
                      await saveUrl(href)
                    })().catch((err) => setStanding(standingOf(err)))
                  }}
                >
                  <Export />
                </a>
                <button
                  type="button"
                  class="icon sm"
                  aria-label={t("cards.removeCard")}
                  onClick={() => {
                    const d = here()?.desk
                    askRemoveCard(
                      { id: id(), title: manuscript().title.trim() || id() },
                      {
                        before: () => d?.pause(),
                        onRemoved: () => d?.letGo(),
                        onFail: (err) => setStanding(standingOf(err)),
                      },
                    )
                  }}
                >
                  <Trash />
                </button>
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
            onClick={() => void leave((id) => void browse(id))}
          >
            {t("workshop.play")}
          </button>
        </span>
      </header>
      {/* above the scrolling text, so it is in view wherever the author is on the page */}
      <Show when={notice()}>
        {(n) => (
          <div class="workshop-notice flex flex-col items-start gap-2 rounded-base bg-danger-soft" role="alert">
            <p class="m-0 font-semibold">{t(NOTICE[n().is])}</p>
            <Show when={n().is !== "changed"}>
              <pre>{((s: Unsaved) => ("why" in s ? s.why : ""))(n())}</pre>
            </Show>
            <div class="flex gap-2">
              <Show when={n().is === "failed"}>
                <button type="button" class="btn sm" onClick={() => void here()?.desk?.save()}>
                  {t("workshop.retry")}
                </button>
              </Show>
              {/* reading again lets the page's own text go: asked first, unless the page is already behind the shelf */}
              <button
                type="button"
                class="btn sm"
                onClick={() =>
                  n().is === "changed" ? reread() : ask(t("workshop.confirmReread"), reread, "workshop.reread")
                }
              >
                {t("workshop.reread")}
              </button>
            </div>
          </div>
        )}
      </Show>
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
        <TabsPanel value="card" class="workshop-body flex-1 min-h-0 overflow-y-auto overscroll-contain">
          <div class="workshop-manuscript flex flex-col">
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
            <textarea
              ref={autosize(() => manuscript().summary)}
              class="workshop-summary"
              rows={1}
              enterkeyhint="done"
              aria-label={t("workshop.summary")}
              placeholder={t("workshop.summary")}
              value={manuscript().summary}
              onInput={(e) => write((m) => ({ ...m, summary: e.currentTarget.value.replace(/[\r\n]+/g, " ") }))}
              onKeyDown={leaveSingleLine}
            />
            <Part id="workshop-role" title={t("workshop.playerCharacter")}>
              <Switch
                label={t("workshop.playerCharacter")}
                on={manuscript().hasPlayerCharacter}
                onFlip={() => write((m) => ({ ...m, hasPlayerCharacter: !m.hasPlayerCharacter }))}
              />
            </Part>
            <Show when={manuscript().hasPlayerCharacter}>
              <Part id="workshop-persona" title={t("workshop.defaultPersona")}>
                <label class="grid gap-1 mt-2 text-footnote text-ink-2">
                  <span>{t("settings.personaName")}</span>
                  <input
                    class="field"
                    enterkeyhint="done"
                    value={manuscript().personaName}
                    placeholder={t("workshop.personaNamePlaceholder")}
                    aria-label={t("settings.personaName")}
                    onInput={(e) => write((m) => ({ ...m, personaName: e.currentTarget.value }))}
                    onKeyDown={leaveInput}
                  />
                </label>
                <span class="block mt-3 text-footnote text-ink-2" aria-hidden="true">
                  {t("settings.personaText")}
                </span>
                <ul class="mt-1">
                  <Row
                    label={t("settings.personaText")}
                    text={manuscript().personaText}
                    empty={t("workshop.personaPlaceholder")}
                    onOpen={() => void personaEditor.open()}
                  />
                </ul>
              </Part>
            </Show>
            <Show when={otherNames().length > 0}>
              <Part id="workshop-names" title={t("packs.names")}>
                <div class="name-chips mt-2">
                  <For each={otherNames()} keyed={(k) => k}>
                    {(k) => (
                      <label class="name-chip">
                        <span class="hole-key mono">{`{{${k()}}}`}</span>
                        <input
                          enterkeyhint="done"
                          value={manuscript().names[k()] ?? ""}
                          placeholder={t("packs.defaultValue")}
                          aria-label={k()}
                          onInput={(e) => write((m) => withCardName(m, k(), e.currentTarget.value))}
                          onKeyDown={leaveInput}
                        />
                      </label>
                    )}
                  </For>
                </div>
              </Part>
            </Show>
            <Part
              id="workshop-openings"
              title={t("workshop.openings")}
              add={t("workshop.addOpening")}
              onAdd={addOpening}
            >
              <ul>
                <For each={manuscript().openings} keyed={(o) => o.key}>
                  {(o) => (
                    <Row
                      text={o().text || o().note || ""}
                      empty={t("workshop.openingText")}
                      onOpen={() => openOpening(o().key)}
                      onRemove={() => dropOpening(o().key, o().text || o().note || "")}
                    />
                  )}
                </For>
              </ul>
            </Part>
          </div>
        </TabsPanel>
        <TabsPanel value="prompts" class="workshop-prompts">
          <Show when={tab() === "prompts"}>
            <PromptsTab
              source="card"
              prompts={manuscript().prompts}
              reload={promptReload()}
              onChange={(prompts) => write((m) => ({ ...m, prompts }))}
            />
          </Show>
        </TabsPanel>
      </Show>
      <Modal title={t("settings.personaText")} full controller={personaEditor}>
        <textarea
          class="well-full"
          aria-label={t("settings.personaText")}
          placeholder={t("workshop.personaPlaceholder")}
          value={manuscript().personaText}
          onInput={(e) => write((m) => ({ ...m, personaText: e.currentTarget.value }))}
        />
      </Modal>
      <Modal title={t("workshop.openings")} full controller={editor} onClose={() => setEditingKey(null)}>
        <Show when={editingOpening()}>
          {(o) => (
            <div class="flex flex-1 min-h-0 flex-col">
              <Show when={o().note !== undefined}>
                <label class="pt-2 px-4 pb-0 text-ink-3 text-footnote" for="workshop-opening-note">
                  {t("workshop.openingNote")}
                </label>
                <textarea
                  id="workshop-opening-note"
                  class="well-full"
                  aria-label={t("workshop.openingNote")}
                  value={o().note}
                  onInput={(ev) => setOpening(o().key, "note", ev.currentTarget.value)}
                />
                <label class="pt-2 px-4 pb-0 text-ink-3 text-footnote" for="workshop-opening-text">
                  {t("workshop.openingText")}
                </label>
              </Show>
              <textarea
                id="workshop-opening-text"
                class="well-full"
                aria-label={t("workshop.openingText")}
                placeholder={t("workshop.openingText")}
                value={o().text}
                onInput={(ev) => setOpening(o().key, "text", ev.currentTarget.value)}
              />
            </div>
          )}
        </Show>
      </Modal>
    </Tabs>
  )
}
