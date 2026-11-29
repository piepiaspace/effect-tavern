// The workshop (docs/unified-entry-brief.md §4.2): where a card is written. Two pages. `Workshop` is its own list of
// the install's cards with New at its head, on any tab; `ManuscriptPage` is one card open in a two-tab workbench:
// Tab 1 (卡面与开场): title, one-line summary, default POV, default player persona, and openings.
// Tab 2 (提示词): the shared `PromptsTab(source="card")` editing `card.lore` and `card.fiction`.
//
// Both tabs share one `desk` (debounced autosave with `rev` optimistic locking and `CheckpointControl`), so switching
// tabs or leaving via Back / Play / Preview always flushes cleanly without overwriting unseen changes.
import type { Card, CardPov } from "@effect-tavern/runtime/src/card.ts"
import { DEFAULT_SWITCH_SENTENCES } from "@effect-tavern/runtime/src/layer.ts"
import type { JSX } from "@solidjs/web"
import { SegmentedControl, SegmentedControlItem } from "@ui-sdk/solid/segmented-control"
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs"
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js"
import { autosize } from "./autosize.ts"
import { read } from "./bridge.ts"
import { askRemoveCard, openImportCard } from "./cards.tsx"
import { CheckpointControl, type CheckpointSession } from "./checkpoint-control.tsx"
import { ask, blurField, dialogHandle, Modal } from "./controls.tsx"
import { host } from "./host.ts"
import { Back, Export, Import, Plus, Stack, Trash } from "./icons.tsx"
import { type Key, t } from "./i18n.ts"
import { leaveArea, leaveInput } from "./layer-tabs.tsx"
import { added, cardHoles, cardOf, manuscriptOf, same, withCardName, type Manuscript } from "./manuscript.ts"
import { close, editCard, guardClose, newCard, showCard, takeWorkshopTarget, type WorkshopTab } from "./pages.ts"
import { openPromptTree } from "./prompt-tree-state.ts"
import { PromptsTab } from "./prompts-tab.tsx"
import { activeOf, cards, characterCards, focus, registry, tabs } from "./store.ts"
import { cardFile, reloadAsset, onDownload, saveCard, saveUrl, wholeCard } from "./wire.ts"

/** How long after the last keystroke the card is written. */
const DELAY = 800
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
 *  A save that would change nothing is not sent, so a page nothing was typed on never saves. `busy` hears whether a write
 *  is waiting or under way. */
const desk = (read: Card, at: string, say: (s: Standing) => void, busy: (on: boolean) => void) => {
  let manuscript = manuscriptOf(read)
  let shelf = read
  let rev = at
  let timer: ReturnType<typeof setTimeout> | undefined
  let queue: Promise<boolean> = Promise.resolve(true)
  let failed = false // the last save did not go through: the page says so until one does, or the text is the card again
  let letGone = false // the author gave this page's text up (the notice's way out): nothing more of it is written
  let running = 0 // saves queued or under way
  const told = () => busy(timer !== undefined || running > 0)
  /** Now, not after the delay; true when the shelf holds what the page shows. `last`: on the way out of the window. */
  const save = (last = false): Promise<boolean> => {
    clearTimeout(timer)
    timer = undefined
    if (letGone) {
      told()
      return Promise.resolve(true)
    }
    running++
    told()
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
        } catch (e) {
          failed = true
          say(standingOf(e))
        }
        return !failed
      })
      .finally(() => {
        running--
        told()
      }))
  }
  return {
    read,
    manuscript: () => manuscript,
    write: (next: Manuscript) => {
      manuscript = next
      clearTimeout(timer)
      timer = setTimeout(() => void save(), DELAY)
      told()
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
    pause: () => {
      clearTimeout(timer)
      timer = undefined
      told()
    },
    /** The page's text given up: what is on the shelf stands, and a save still waiting writes nothing. */
    letGo: () => {
      letGone = true
      clearTimeout(timer)
      timer = undefined
      told()
    },
  }
}
type Desk = ReturnType<typeof desk>

const WORKSHOP_TABS: readonly WorkshopTab[] = ["card", "prompts"]
const tabLabel = (k: WorkshopTab) => (k === "card" ? t("workshop.tabCard") : t("prompts.tab"))

const POV_OPTIONS: readonly (CardPov | undefined)[] = [undefined, "first", "second", "third", "none"]

const povLabel = (p: CardPov | undefined) =>
  p === undefined
    ? t("workshop.povFollowPlayer")
    : p === "first"
      ? t("switches.povFirst")
      : p === "second"
        ? t("switches.povSecond")
        : p === "third"
          ? t("switches.povThird")
          : t("switches.povNone")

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
      <header>
        <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
          <Back />
        </button>
        <h1>{t("side.workshop")}</h1>
        <span class="workshop-end">
          <Show when={list().length}>
            <button type="button" class="btn" onClick={() => openImportCard()}>
              <Import aria-hidden="true" />
              <span>{t("cards.importFile")}</span>
            </button>
            <NewCard />
          </Show>
        </span>
      </header>
      <div class="workshop-body">
        <Show
          when={list().length}
          fallback={
            <div class="workshop-none">
              <p>{t("workshop.none")}</p>
              <div class="workshop-none-actions">
                <NewCard primary />
                <button type="button" class="btn" onClick={() => openImportCard()}>
                  <Import aria-hidden="true" />
                  <span>{t("cards.importFile")}</span>
                </button>
              </div>
            </div>
          }
        >
          <ul class="workshop-list">
            <For each={list()} keyed={(c) => c.id}>
              {(c) => (
                <li class="tile workshop-item">
                  <button type="button" class="workshop-card" onClick={() => void editCard(c().id)}>
                    <span class="title">{c().title}</span>
                    <Show when={c().summary}>{(s) => <span class="summary">{s()}</span>}</Show>
                  </button>
                  <span class="workshop-item-actions">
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
    <div class="workshop-head">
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

/** One opening row: its preview cut to two lines, opening it in the editor; its remove beside it. */
const Row = (props: { text: string; empty: string; onOpen: () => void; onRemove: () => void }) => (
  <li class="workshop-block">
    <button type="button" class="workshop-open" onClick={() => props.onOpen()}>
      <span class={{ gist: true, empty: !props.text.trim() }}>{props.text.trim() || props.empty}</span>
    </button>
    <button type="button" class="icon sm" aria-label={t("common.delete")} onClick={() => props.onRemove()}>
      <Trash />
    </button>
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
  pov: undefined,
  povText: "",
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
  const [povDraft, setPovDraft] = createSignal<string | null>(null)
  // the card on the desk, once read: `desk` is none when the shelf has no such card to read
  const [opened, setOpened] = createSignal<{ id: string; desk: Desk | null; card: Card | null } | null>(null)
  const [manuscript, setManuscript] = createSignal<Manuscript>(EMPTY)
  const [standing, setStanding] = createSignal<Standing>({ is: "clean" })
  const [busy, setBusy] = createSignal(false) // a write waiting or under way: aria-busy on the standing
  type PageDesk = { id: string; desk?: Desk }
  let active: PageDesk | undefined
  const install = (owner: PageDesk, { card, rev }: Awaited<ReturnType<typeof wholeCard>>) => {
    if (active !== owner) return
    owner.desk = desk(
      card,
      rev,
      (state) => {
        if (active === owner) setStanding(state)
      },
      (busy) => {
        if (active === owner) setBusy(busy)
      },
    )
    setManuscript(owner.desk.manuscript())
    setPovDraft(null)
    setPromptReload((n) => n + 1)
    setStanding({ is: "clean" })
    setBusy(false)
    setOpened({ id: owner.id, desk: owner.desk, card })
  }
  const [checkpointTick, setCheckpointTick] = createSignal(0)
  createEffect(
    () => [standing(), busy()] as const,
    ([, isBusy]) => {
      if (!isBusy) setCheckpointTick((n) => n + 1)
    },
  )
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
  // the opening editor modal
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
  const leave = async (to: (id: string) => void) => {
    const o = here()
    if (!o) return close()
    const origin = activeOf(registry.get(tabs))
    if ((!o.desk || (await o.desk.flush())) && here() === o && activeOf(registry.get(tabs)) === origin) to(o.id)
  }
  /** The notice's way out: the page's text let go, the card read again as the shelf holds it. */
  const reread = () => {
    const owner = active
    if (!owner) return
    owner.desk?.letGo()
    void wholeCard(owner.id).then(
      (whole) => install(owner, whole),
      (error) => {
        if (active === owner) setStanding(standingOf(error))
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
  const defaultPovText = () => {
    const p = manuscript().pov
    return p ? (DEFAULT_SWITCH_SENTENCES[`pov.${p}`] ?? "") : ""
  }
  const povPromptValue = () => povDraft() ?? (manuscript().povText || defaultPovText())
  const otherNames = () => cardHoles(manuscript(), here()?.card ?? undefined)
  const notice = () => {
    const s = standing()
    return unsaved(s) ? s : null
  }
  return (
    <Tabs
      class="status-page workshop-page"
      value={tab()}
      onValueChange={(next) => {
        if (next === "card" || next === "prompts") {
          blurField()
          setTab(next)
        }
      }}
    >
      <header>
        <button type="button" class="icon" aria-label={t("common.back")} onClick={() => void leave(close)}>
          <Back />
        </button>
        <h1>{t("side.workshop")}</h1>
        <Show when={here()?.desk}>
          <TabsList class="wtabs workshop-tabs" aria-label={t("workshop.tabs")}>
            <For each={WORKSHOP_TABS} keyed={(k) => k}>
              {(k) => <TabsTab value={k()}>{tabLabel(k())}</TabsTab>}
            </For>
          </TabsList>
        </Show>
        <span class="workshop-end">
          <span class="workshop-standing" role="status" aria-busy={busy() ? "true" : "false"}>
            {standing().is === "saving" ? t("workshop.saving") : standing().is === "saved" ? t("workshop.saved") : ""}
          </span>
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
            onClick={() => void leave((cardId) => openPromptTree({ cardId, mode: "sandbox" }))}
          >
            <Stack aria-hidden="true" />
            <span class="workshop-preview-label">{t("promptTree.preview")}</span>
          </button>
          <button
            type="button"
            class="btn"
            disabled={!here()?.desk}
            onClick={() => void leave((id) => void showCard(id))}
          >
            {t("workshop.play")}
          </button>
        </span>
      </header>
      {/* above the scrolling text, so it is in view wherever the author is on the page */}
      <Show when={notice()}>
        {(n) => (
          <div class="workshop-notice" role="alert">
            <p>{t(NOTICE[n().is])}</p>
            <Show when={n().is !== "changed"}>
              <pre>{((s: Unsaved) => ("why" in s ? s.why : ""))(n())}</pre>
            </Show>
            <div class="row">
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
        <div class="workshop-body">
          <div class="workshop-none">
            <p>{t("workshop.unreadable")}</p>
          </div>
        </div>
      </Show>
      <Show when={here()?.desk}>
        <TabsPanel value="card" class="workshop-body">
          <div class="workshop-manuscript">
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

            <Part id="workshop-pov" title={t("workshop.defaultPov")}>
              <SegmentedControl
                class="workshop-pov-pills"
                aria-label={t("workshop.defaultPov")}
                value={manuscript().pov ?? "follow"}
                onValueChange={(v) => {
                  if (!v) return
                  blurField()
                  setPovDraft(null)
                  write((m) => ({ ...m, pov: v === "follow" ? undefined : v, povText: "" }))
                }}
              >
                <For each={POV_OPTIONS} keyed={(p) => p ?? "follow"}>
                  {(p) => <SegmentedControlItem value={p() ?? "follow"}>{povLabel(p())}</SegmentedControlItem>}
                </For>
              </SegmentedControl>
              <Show when={manuscript().pov !== undefined}>
                <div class="field-well workshop-pov-well">
                  <textarea
                    ref={autosize(povPromptValue)}
                    rows={2}
                    aria-label={t("workshop.povPrompt")}
                    placeholder={defaultPovText()}
                    value={povPromptValue()}
                    onInput={(e) => {
                      const v = e.currentTarget.value
                      setPovDraft(v)
                      write((m) => ({ ...m, povText: v.trim() === defaultPovText().trim() ? "" : v }))
                    }}
                    onBlur={() => setPovDraft(null)}
                    onKeyDown={leaveArea}
                  />
                </div>
              </Show>
            </Part>

            <Show when={manuscript().pov !== "none"}>
              <Part id="workshop-persona" title={t("workshop.defaultPersona")}>
                <label class="workshop-persona-field">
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
                <label class="workshop-persona-field">
                  <span>{t("settings.personaText")}</span>
                  <span class="field-well workshop-persona-well">
                    <textarea
                      ref={autosize(() => manuscript().personaText)}
                      rows={3}
                      aria-label={t("settings.personaText")}
                      placeholder={t("workshop.personaPlaceholder")}
                      value={manuscript().personaText}
                      onInput={(e) => write((m) => ({ ...m, personaText: e.currentTarget.value }))}
                      onKeyDown={leaveArea}
                    />
                  </span>
                </label>
              </Part>
            </Show>

            <Show when={otherNames().length > 0}>
              <Part id="workshop-names" title={t("packs.names")}>
                <div class="name-chips workshop-name-chips">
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
      <Modal title={t("workshop.openings")} full controller={editor} onClose={() => setEditingKey(null)}>
        <Show when={editingOpening()}>
          {(o) => (
            <div class="workshop-editor">
              <Show when={o().note !== undefined}>
                <label class="workshop-opening-label" for="workshop-opening-note">
                  {t("workshop.openingNote")}
                </label>
                <textarea
                  id="workshop-opening-note"
                  class="well-full"
                  aria-label={t("workshop.openingNote")}
                  value={o().note}
                  onInput={(ev) => setOpening(o().key, "note", ev.currentTarget.value)}
                />
                <label class="workshop-opening-label" for="workshop-opening-text">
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
