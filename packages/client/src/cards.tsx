import type { CardId } from "@effect-tavern/runtime/src/ids.ts"
// The settings page's 卡片 section: the shelf as the install holds it, and the card libraries (卡库) cards can be taken
// from. The program comes with no card, so this is where every card arrives. One card comes in through 导入卡片, a
// dialog with the two ways one card travels: its file (dropped on the dialog or picked) and its own link. Many cards
// come from a library the player added by its address, each picked out of it. A card's link pasted where a library's
// address goes is said to be a card, with the import one press away. The list is 已安装 and then the libraries; the detail is the
// installed cards (each says how it got here, exports as a file, and can be removed while it has no story) or one
// library's cards as its index lists them now, each against the shelf (install, update, or replace a card of that id
// that came from somewhere else). A library is read when it is opened, on Refresh and after every take; nothing is fetched
// otherwise, and a card taken is a copy that stays when its library is removed. An id already on the shelf is never
// replaced without being asked: in the import dialog in place, elsewhere by the one confirm. What the server refuses
// is worded here by its code.
import { createEffect, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { CardRow } from "./card-row.tsx"
import { ask, DialogFoot, dialogHandle, Modal, ToList, type Pane } from "./controls.tsx"
import { Export, Import, Plus, Sync, Trash } from "./icons.tsx"
import { type Key, t, type Words } from "./i18n.ts"
import { removeCard } from "./pages.ts"
import { cards, depots, stories } from "./library.ts"
import { registry } from "./atom.ts"
import type { DepotView, Origin, CardRow as ShelfCard } from "@effect-tavern/runtime/src/library.ts"
import { fileMb, STRUCTURED_MB, StructuredFileDrop, Refusal, type RefusalNote } from "./structured-file-drop.tsx"
import { cardDiagnostics, errorText } from "./response.ts"
import { Tip } from "./tooltip.tsx"
import { addDepot, cardFile, importCard, importLink, onDownload, pullCard, removeDepot, viewDepot } from "./wire.ts"

/** The list's first row: the shelf itself, beside the libraries. */
const INSTALLED = "installed"
const REFUSED: Record<string, Key> = {
  "no-card": "cards.missing",
  "card-exists": "cards.exists",
  "card-invalid": "cards.invalid",
  "depot-unreadable": "cards.unreadable",
  "no-depot": "cards.unreadable",
  "depot-is-card": "cards.isCard",
  "link-unreadable": "cards.linkUnreadable",
  "media-missing": "cards.mediaMissing",
  "too-large": "cards.tooLarge",
}
const limitMbOf = (e: unknown): number | undefined =>
  e instanceof Error && "limit" in e && typeof e.limit === "number" && Number.isFinite(e.limit) && e.limit > 0
    ? Math.max(1, Math.round(e.limit / (1024 * 1024)))
    : undefined
/** A refusal in the client's words by its code, and under a card that failed the gate the lines it failed on (a
 *  bundle's too: its unreadable .zip, a file it names and lacks). Uses the server's `limit` when present. */
const worded = (e: unknown, mb = STRUCTURED_MB): RefusalNote => {
  const code = codeOf(e)
  const key = code && Object.hasOwn(REFUSED, code) ? REFUSED[code] : undefined
  return {
    text: () => (key ? t(key, { n: limitMbOf(e) ?? mb }) : errorText(e)),
    ...(code === "card-invalid" && {
      lines: cardDiagnostics(e)
        .map((d) => [d.level, d.rule, d.path].filter(Boolean).join(" ") + ": " + d.message)
        .join("\n"),
    }),
  }
}
/** One card on its way in, from a file or a link: what to call it when asking, the import itself, and the ceiling a
 *  `too-large` refusal of it is worded with. */
type Arrival = { name: string; mb?: number; run: (replace: boolean) => Promise<ShelfCard> }
const codeOf = (e: unknown): string | undefined =>
  e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : undefined
const TAKE: Record<DepotView["entries"][number]["state"], Key> = {
  absent: "cards.install",
  installed: "cards.installed",
  update: "cards.update",
  taken: "cards.replace",
}

/** Confirms deleting a card (noting its story count when any exist) and removes the card with its stories. */
export const askRemoveCard = (
  c: { id: CardId; title: string },
  options?: { before?: () => void; onRemoved?: () => void; onDone?: () => void; onFail?: (e: unknown) => void },
): void => {
  const count = (registry.get(stories)?.stories ?? []).filter((s) => s.card === c.id).length
  const prompt =
    count > 0
      ? t("cards.confirmRemoveCardStories", { name: c.title, n: count })
      : t("cards.confirmRemoveCard", { name: c.title })
  ask(prompt, () => {
    options?.before?.()
    void removeCard(c.id, options?.onRemoved).then(
      () => options?.onDone?.(),
      (e) => options?.onFail?.(e),
    )
  })
}

// The shared import dialog: opened from the shelf, home, workshop, or settings. One card by file or by direct link;
// an existing id asks to replace in place. Singleton-guarded so mounting in Shell and standalone pages never collides.
const importer = dialogHandle()
const [importUrl, setImportUrl] = createSignal("")
const [asking, setAsking] = createSignal<Arrival | null>(null)
const [refusedImport, setRefusedImport] = createSignal<RefusalNote | null>(null)
const [importing, setImporting] = createSignal(false)
let importBusy = false
let onImportedCard: ((card: ShelfCard) => void) | undefined

const settleImport = () => (setAsking(null), setRefusedImport(null))
const bringCard = (card: Arrival, replace = false) => {
  if (importBusy) return
  settleImport()
  importBusy = true
  setImporting(true)
  void card
    .run(replace)
    .then(
      (row) => {
        setImportUrl("")
        const cb = onImportedCard
        onImportedCard = undefined
        importer.close()
        cb?.(row)
      },
      (e) => {
        if (codeOf(e) === "card-exists" && !replace) setAsking(card)
        else setRefusedImport(worded(e, card.mb))
        void importer.open()
      },
    )
    .finally(() => ((importBusy = false), setImporting(false)))
}
/** The file read once as bytes, a card's text or a .zip alike, and sent as those (wire.ts `importCard`). */
const importFromFile = (f: File) => {
  const bytes = f.arrayBuffer()
  bringCard({ name: f.name, mb: fileMb(f), run: async (r) => importCard(await bytes, r) })
}
const importFromLink = (at = importUrl()) => {
  const clean = at.trim()
  if (clean) bringCard({ name: hostOf(clean), run: (r) => importLink(clean, r) })
}

/** Opens the card import dialog from any surface; `onImported` runs when a card lands on the shelf. */
export const openImportCard = (onImported?: (card: ShelfCard) => void): void => {
  onImportedCard = onImported
  settleImport()
  void importer.open()
}

export const ImportCardDialog = () => (
  <Modal
    title={t("cards.importFile")}
    narrow
    class="import-modal"
    controller={importer}
    onClose={() => ((onImportedCard = undefined), settleImport())}
  >
    <div class="modal-body import-card" data-importing={importing() ? "true" : undefined}>
      {/* a file dropped or picked is imported at once and never held: the zone is a way in, not a list */}
      <StructuredFileDrop
        disabled={importing()}
        bundle
        invalid="cards.invalid"
        onFile={importFromFile}
        onReject={(why) => {
          setAsking(null)
          setRefusedImport(why)
        }}
      />
      <div class="import-link-group">
        <div class="import-divider">
          <label class="import-divider-label" for="card-link">
            {t("cards.fromLink")}
          </label>
        </div>
        <div class="row import-link-row">
          <div class="input-box sm grow import-link-input">
            <input
              id="card-link"
              type="url"
              inputmode="url"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              enterkeyhint="go"
              placeholder="https://…"
              value={importUrl()}
              onInput={(e) => (setImportUrl(e.currentTarget.value), settleImport())}
              onKeyDown={(e) => e.key === "Enter" && !e.isComposing && e.keyCode !== 229 && importFromLink()}
            />
          </div>
          <button
            type="button"
            class={{ btn: true, sm: true, "import-link-btn": true, primary: Boolean(importUrl().trim()) }}
            disabled={!importUrl().trim() || importing()}
            onClick={() => importFromLink()}
          >
            {t("common.import")}
          </button>
        </div>
      </div>
      {/* a heavy card takes the gate a few seconds: said once the wait is long enough to want a word */}
      <Show when={importing()}>
        <p class="hint late m-0 text-center text-caption text-ink-3">{t("cards.importing")}</p>
      </Show>
      <Show when={asking()}>
        {(card) => (
          <div class="setting-card none asking flex-row items-center justify-between text-inherit" role="alert">
            <span>{t("cards.confirmReplace", { name: card().name })}</span>
            <button type="button" class="btn xs" disabled={importing()} onClick={() => bringCard(card(), true)}>
              {t("cards.replace")}
            </button>
          </div>
        )}
      </Show>
      <Refusal class="setting-card none refusal" note={refusedImport()} />
    </div>
  </Modal>
)

export const Cards = (props: Pane) => {
  const shelf = read(cards)
  const libs = read(depots)
  const depot = () => libs().find((d) => d.id === props.picked)
  /** What the last action on this page was refused for. */
  const [note, setNote] = createSignal<RefusalNote | null>(null)
  const fail = (e: unknown) => setNote(worded(e))
  const done = () => setNote(null)
  const pick = (id: string) => (done(), props.onPick(id))

  // a library by its address, in a dialog of its own; `isCard`: the address was one card's own link, kept so the import
  // is one press away
  const addDialog = dialogHandle()
  const [url, setUrl] = createSignal("")
  const [adding, setAdding] = createSignal(false)
  const [refusedUrl, setRefusedUrl] = createSignal<(Words & { isCard?: string }) | null>(null)
  const add = () => {
    const location = url().trim()
    if (adding() || !location) return
    setAdding(true)
    const before = new Set(libs().map((d) => d.id))
    void addDepot(location)
      .then(
        (rows) => {
          setUrl("")
          addDialog.close()
          const made = rows.find((d) => !before.has(d.id)) ?? rows.find((d) => d.location === location)
          if (made) pick(made.id)
        },
        (e) => setRefusedUrl({ text: worded(e).text, ...(codeOf(e) === "depot-is-card" && { isCard: location }) }),
      )
      .finally(() => setAdding(false))
  }
  const originOf = (o: Origin): string => {
    if (o.via === "depot") return libs().find((d) => d.location === o.depot)?.name ?? o.depot ?? ""
    if (o.via === "link") return hostOf(o.url)
    return t(o.via === "workshop" ? "cards.fromWorkshop" : "cards.fromFile")
  }

  // The opened library's cards: its index as it stands, read when the library is opened and again after a take or
  // Refresh. What was read stays on the page while it is read again, so a quick answer changes rows and nothing
  // flickers; `failed` is an index that could not be read.
  const [opened, setOpened] = createSignal<{ id: string; view?: DepotView; failed?: boolean } | null>(null)
  let reads = 0
  const load = async (id: string) => {
    const read = ++reads
    setOpened((o) => (o?.id === id ? o : { id }))
    const next = await viewDepot(id).then(
      (view) => ({ id, view }),
      () => ({ id, failed: true }),
    )
    if (read === reads) setOpened(next) // a later read (another library, a refresh) has the last word
  }
  createEffect(
    () => depot()?.id,
    (id) => void (id !== undefined && load(id)),
  )
  const view = () => (opened()?.id === depot()?.id ? opened() : null)
  // one write to the shelf at a time: a second press while one is in flight would only be refused for the first
  const [writing, setWriting] = createSignal(false) // for the keys; `busy` is the guard, read the moment it is set
  let busy = false
  const write = (work: () => Promise<unknown>, failed: (e: unknown) => void = fail) => {
    if (busy) return
    busy = true
    setWriting(true)
    void work()
      .then(done, failed)
      .finally(() => ((busy = false), setWriting(false)))
  }

  const take = (d: string, e: DepotView["entries"][number]) => {
    const pull = (replace: boolean) => write(() => pullCard(d, e.id, replace).then(() => load(d)))
    if (e.state === "absent") pull(false)
    else ask(t("cards.confirmReplace", { name: e.title }), () => pull(true), "cards.replace")
  }

  return (
    <>
      <aside class="master-card" aria-label={t("settings.cards")}>
        <div class="master-list scroller top">
          <button
            type="button"
            class="p-row"
            aria-selected={depot() ? "false" : "true"}
            onClick={() => pick(INSTALLED)}
          >
            <span class="p-name">{t("cards.installed")}</span>
            <span class="text-footnote text-ink-3 tabular-nums">{shelf().length}</span>
          </button>
          <For each={libs()} keyed={(d) => d.id}>
            {(d) => (
              <button
                type="button"
                class="p-row"
                aria-selected={d().id === depot()?.id ? "true" : "false"}
                onClick={() => pick(d().id)}
              >
                <span class="p-name">{d().name}</span>
              </button>
            )}
          </For>
        </div>
        <div class="master-foot row">
          <button type="button" class="btn" onClick={() => void addDialog.open()}>
            <Plus /> <span>{t("cards.addLibrary")}</span>
          </button>
        </div>
      </aside>
      <section class="detail-card cards-detail" aria-label={t("settings.cards")}>
        <Show
          when={depot()}
          fallback={
            <>
              <header class="detail-header">
                <ToList onBack={props.onBack} />
                <h2>{t("cards.installed")}</h2>
                <span class="spacer" />
                <button type="button" class="btn sm" onClick={() => openImportCard()}>
                  <Import aria-hidden="true" /> <span>{t("cards.importFile")}</span>
                </button>
              </header>
              <div class="detail-scroll scroller gap-3">
                <Refusal class="setting-card none refusal" note={note()} />
                <For each={shelf()} keyed={(c) => c.id} fallback={<div class="empty">{t("cards.empty")}</div>}>
                  {(c) => (
                    <CardRow
                      title={c().title}
                      origin={originOf(c().origin)}
                      version={c().origin.version}
                      summary={c().summary}
                      actions={
                        <>
                          <a
                            class="icon sm no-underline [-webkit-touch-callout:none]"
                            href={cardFile(c().id)}
                            download
                            onClick={(e) => void onDownload(e)?.then(done, fail)}
                            aria-label={t("cards.exportCard")}
                            data-tip=""
                          >
                            <Export />
                          </a>
                          <Tip
                            class="icon sm"
                            label={t("cards.removeCard")}
                            onClick={() => askRemoveCard(c(), { onDone: done, onFail: fail })}
                          >
                            <Trash />
                          </Tip>
                        </>
                      }
                    />
                  )}
                </For>
              </div>
            </>
          }
        >
          {(d) => (
            <>
              <header class="detail-header">
                <ToList onBack={props.onBack} />
                <h2>{d().name}</h2>
                <span class="spacer" />
                <Tip class="icon sm" label={t("cards.refresh")} onClick={() => void load(d().id)}>
                  <Sync />
                </Tip>
                <Tip
                  class="icon sm"
                  label={t("cards.removeLibrary")}
                  onClick={() =>
                    ask(
                      t("cards.confirmRemoveLibrary", { name: d().name }),
                      () => void removeDepot(d().id).then(() => pick(INSTALLED), fail),
                    )
                  }
                >
                  <Trash />
                </Tip>
              </header>
              <div class="detail-scroll scroller gap-3">
                <p class="hint m-0 text-footnote text-ink-3 wrap-anywhere">{d().location}</p>
                <Refusal class="setting-card none refusal" note={note()} />
                <Show when={view()?.failed}>
                  <div class="setting-card none" role="alert">
                    <span>{t("cards.unreadable")}</span>
                    <button type="button" class="btn xs" onClick={() => void load(d().id)}>
                      {t("common.retry")}
                    </button>
                  </div>
                </Show>
                {/* shown only when the read is slow enough to want a word (settings.css `.late`) */}
                <Show when={!view()?.view && !view()?.failed}>
                  <p class="hint late m-0 text-footnote text-ink-3">{t("common.loading")}</p>
                </Show>
                <Show when={view()?.view}>
                  {(v) => (
                    <For
                      each={v().entries}
                      keyed={(e) => e.id}
                      fallback={<div class="empty">{t("cards.libraryEmpty")}</div>}
                    >
                      {(e) => (
                        <CardRow
                          title={e().title}
                          origin={e().creator}
                          version={e().version}
                          warn={e().edited && e().state === "update" ? t("cards.edited") : undefined}
                          summary={e().summary}
                          actions={
                            <button
                              type="button"
                              class="btn xs shrink-0"
                              disabled={e().state === "installed" || writing()}
                              onClick={() => take(d().id, e())}
                            >
                              {t(TAKE[e().state])}
                            </button>
                          }
                        />
                      )}
                    </For>
                  )}
                </Show>
              </div>
            </>
          )}
        </Show>
      </section>
      <Modal narrow title={t("cards.addLibrary")} controller={addDialog} onClose={() => setRefusedUrl(null)}>
        <form onSubmit={(e) => (e.preventDefault(), add())}>
          <div class="modal-body scroller">
            <div class="input-box">
              <input
                type="url"
                inputmode="url"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                enterkeyhint="go"
                placeholder="https://…"
                aria-label={t("externalMcp.url")}
                value={url()}
                onInput={(e) => (setUrl(e.currentTarget.value), setRefusedUrl(null))}
              />
            </div>
            <Show when={refusedUrl()}>
              {(m) => (
                <div class="warn flex flex-wrap items-center justify-between gap-2" role="alert">
                  <span class="wrap-anywhere">{m().text()}</span>
                  <Show when={m().isCard}>
                    {(at) => (
                      <button
                        type="button"
                        class="btn sm"
                        onClick={() => {
                          const link = at()
                          setUrl("")
                          addDialog.close()
                          importFromLink(link)
                        }}
                      >
                        {t("cards.importThis")}
                      </button>
                    )}
                  </Show>
                </div>
              )}
            </Show>
          </div>
          <DialogFoot onCancel={() => addDialog.close()}>
            <button type="submit" class="btn primary" disabled={!url().trim() || adding()}>
              {t("common.add")}
            </button>
          </DialogFoot>
        </form>
      </Modal>
    </>
  )
}

/** A link's host, what a linked card is said to come from; the text itself when it is no URL. */
const hostOf = (url: string | undefined): string => {
  try {
    return new URL(url ?? "").host
  } catch {
    return url ?? ""
  }
}
