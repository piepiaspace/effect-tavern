import type { Input } from "@effect-tavern/runtime/src/journal.ts"
import { StepLine } from "./step-line.tsx"
import {
  projectReaderStream,
  type InvocationToken,
  type ReaderItem,
  type TimelineNode as Node,
  type Failure,
} from "@effect-tavern/runtime/src/projection.ts"
// One screen: the reading line as sections, the draft growing at its end, a composer at the bottom. A turn's actions
// sit under what they act on (#101): a row under the player's bubble (revise, copy), a row under the prose (the
// Record pill, drawn when the turn has a ledger and opening a full-page sheet of it, src/record.ts projecting it; the
// 小剧场 menu; the version count; Swipe / Reword / Edit), the turn's 小剧场 between its prose and that row; the last
// section carries the Options container, whose rows fill
// the composer and never send. The frame around it is the shell's (shell.tsx, #117): the sidebar of cards and
// stories with the persona and writing rows, the reader's keys (Timeline, Inspector, 读数), and under 72rem the
// phone's drawer and sheets. The pages (home, card, Timeline, Settings, Writing, 读数: Status and the portraits;
// Inspect) fill the stage card over the reader, which stays mounted under them so
// a turn in flight keeps streaming. The sheets are dialogs and the snippet menu a popover over the box, both
// @ui-sdk's (#181): it holds the behaviour, the styles are ours. This file is the reader: the flow and the column; a turn's row and Record are
// turn-actions.tsx, turn-record.tsx, theater-blocks.tsx and stage-failures.tsx, drawn with readings.tsx; composer.tsx the box, inspector.tsx the Inspect page, bridge.ts the atom → accessor read they all use.
import type { Phase } from "@effect-tavern/runtime/src/session.ts"
import type { JSX } from "@solidjs/web"
import { createEffect, createMemo, createSignal, Errored, For, isPending, Loading, onSettled, Show } from "solid-js"
import { read } from "./bridge.ts"
import { hasLatestViews, LatestViewSlot } from "./frontend/head-views.tsx"
import { ReaderFrontendShell } from "./frontend/shell-surfaces.tsx"
import { bare } from "./frontend/stage-chrome.tsx"
import { NodeViewSlots } from "./frontend/surfaces.tsx"
import { Options, RunFailure } from "./reader-foot.tsx"
import { Composer } from "./composer.tsx"
import { copyText } from "./host.ts"
import { Home } from "./home.tsx"
import { imeController } from "./ime.ts"
import { Back, Check, Close, Copy, Edit, Warning } from "./icons.tsx"
import { blocks } from "./markdown.ts"
import { Prose } from "./prose.tsx"
import { claimedNodeTheaters, sameIds, Theater } from "./theater-blocks.tsx"
import { Demand, StageMenu, SettleTurn, Rewrite } from "./turn-actions.tsx"
import { narratesAgain, Settlement } from "./stage-failures.tsx"
import { RecordSheet } from "./turn-record.tsx"
import { StatusPage } from "./status-page.tsx"
import { lineOf, suggestions, versions } from "./record.ts"
import { Shell } from "./shell.tsx"
import { shrinkwrap } from "./shrinkwrap.ts"
import { Swipe } from "./swipe.ts"
import { VersionsPicker } from "./versions-picker.tsx"
import { wide } from "./viewport.ts"
import { drawn, path, prose, siblingsOf } from "./reading-line.ts"
import { isRevising, revise, revising } from "./composition.ts"
import { revealing, setReaderCovered, shownDraft } from "./reveal.ts"
import { editing, error, isEditing, lost, settling, stage, type Draft as DraftState, working } from "./turn-state.ts"
import { activeOf, page, tabs } from "./tab-state.ts"
import { chatRows, fetchChats } from "./chat-state.ts"
import {
  CardPage,
  ChatCalls,
  ChatPage,
  drawnPage,
  Inspect,
  ManuscriptPage,
  PromptTreePage,
  Settings,
  Timeline,
  Workshop,
  WritingPage,
} from "./page-chunks.ts"
import { registry } from "./atom.ts"
import { isRunning, stories } from "./library.ts"
import { storyCard } from "./card-view.ts"
import { Tip } from "./tooltip.tsx"
import { turn } from "./turn.ts"
import { fetchStories } from "./wire.ts"
import { leadKind, settleKind, TurnStatus } from "./turn-status.tsx"
import { outsideEnabled, loadHost } from "./host-facts.ts"
import { OutsideLive } from "./outside.tsx"
import { mountBack } from "./back.ts"
import { close, onKey } from "./pages.ts"
import { anchor, follow, Latest, scroller } from "./reader-follow.tsx"
import { t } from "./i18n.ts"

const paragraphs = blocks // the reader's own cut, so the editor opens on the paragraphs the reader drew

/** The prose in place, editable (Edit): the same paragraphs made contenteditable, so not a glyph moves when the editor
 *  opens (a textarea re-flowed the whole turn: its own padding, and a blank line where the paragraph gap was). The
 *  host is a rich one, so Enter is a paragraph as the browser makes it (a <p>, with the reader's gap) and ⇧↵ a newline
 *  in it, both what innerText reads back and `paragraphs` splits (in prose that newline is a paragraph on the way back); formatting and pasted markup are refused, text is
 *  text. ⌘↵ sends it as an `edit` sibling (record runs over the player's text, nothing is narrated), Escape
 *  cancels, and so does sending it unchanged or empty. Two keys under it do the same for a touch screen, which has
 *  neither. The paragraphs are plain DOM the editor fills once: the player's typing mutates them, and nothing reactive
 *  must own what it did not write. */
const Editor = (props: { text: string; onDone: (text?: string) => void }) => {
  let box!: HTMLDivElement
  const submit = () => {
    const t = paragraphs(box.innerText).join("\n\n")
    props.onDone(t && t !== paragraphs(props.text).join("\n\n") ? t : undefined)
    return true
  }
  // oxlint-disable-next-line solid/reactivity -- submit runs inside the keydown handler, where its reads are current
  const ime = imeController(submit)
  onSettled(() => {
    for (const p of paragraphs(props.text)) box.append(Object.assign(document.createElement("p"), { textContent: p }))
    document.execCommand("defaultParagraphSeparator", false, "p")
    box.focus()
    const end = box.lastChild?.lastChild ?? box // the caret inside the last paragraph's text, after its last character
    getSelection()?.collapse(end, end.textContent?.length ?? 0)
  })
  return (
    <>
      <div
        class="editor"
        contenteditable="true"
        aria-label={t("app.editProse")}
        ref={(el) => (box = el)}
        onBeforeInput={(e) => e.inputType.startsWith("format") && e.preventDefault()}
        onPaste={(e) => {
          e.preventDefault()
          const text = (e.clipboardData?.getData("text/plain") ?? "").replace(/\r?\n{2,}/g, "\n")
          document.execCommand("insertText", false, text)
        }}
        onCompositionStart={ime.compositionStart}
        onCompositionEnd={ime.compositionEnd}
        onKeyDown={(e) => (e.key === "Escape" ? props.onDone() : ime.keyDown(e))}
      />
      <div class="editkeys">
        <Tip label={t("common.cancel")} shortcut="esc" class="icon" onClick={() => props.onDone()}>
          <Close />
        </Tip>
        <Tip label={t("common.save")} shortcut="mod+enter" class="icon" onClick={submit}>
          <Check />
        </Tip>
      </div>
    </>
  )
}

/** A turn in flight, drawn in place of its node. The run writes that node pending before its first model call, so from
 *  then on it is in the log; the reading line stops at its parent (reading-line.ts `drawn`) and the draft streams over
 *  it until the run settles it and it lands in place (story-events.ts `apply`). Anchored at the top when it starts, quiet
 *  status before the first character, blur-in prose reveal while streaming, the settling pill once the prose is done.
 *  A failed run's draft stays as a grey ghost with the error under it, over the node it left failed (its line is back
 *  in the box unless the reader already started typing, and copy remains available); a run withdrawn before its node
 *  was written leaves no node, and its line goes back in the box. */
export const Draft = (props: {
  d: DraftState
  phase: Phase | null
  error: Failure | null
  lost?: boolean
  covered?: boolean
}) => {
  onSettled(() => {
    if (!props.covered) anchor()
  })
  const done = () => settling(props.phase)
  const writing = () => !done() && !props.error && !props.lost // waiting on a retry is still
  // While covered by Timeline/Settings/etc., stop tracking `props.d.text` so streaming deltas skip Prose parsing and DOM layout
  // until the reader is uncovered, where the full accumulated text lands in a single frame (#313).
  const renderedText = createMemo<string>((prev) => (props.covered ? (prev ?? "") : props.d.text))
  const hasProse = () => renderedText().length > 0
  return (
    <section class={{ draft: true, dead: props.error !== null }}>
      <Said
        input={props.d.input}
        invocations={props.d.composition?.invocations ?? props.d.invocations}
        canCopy={props.error !== null}
        eager
      />
      <div class="drafts">
        <div class="now" aria-busy={writing() ? "true" : undefined}>
          <Show
            when={hasProse()}
            fallback={
              <Show when={writing()}>
                <TurnStatus
                  kind={leadKind(props.phase, props.d)}
                  variant="lead"
                  immediate={props.phase !== null && props.phase !== "narrate"}
                />
              </Show>
            }
          >
            <Prose text={renderedText()} open={writing()} />
          </Show>
        </div>
      </div>
      <Show when={done()}>
        <footer class="actions">
          <TurnStatus kind={settleKind(props.phase)} variant="pill" />
        </footer>
      </Show>
      <RunFailure error={props.error} lost={props.lost} />
    </section>
  )
}

/** The player's line, and the word to the narrator when one rides with it (a note-only turn is that word alone). */
const Said = (props: {
  input: Input
  invocations?: readonly InvocationToken[]
  node?: Node
  canCopy?: boolean
  revising?: "text" | "note"
  eager?: boolean
}) => {
  // Selectable text bubble with hover/touch actions: revise (landed turns) and copy (landed or failed draft).
  const Bubble = (p: { field: "text" | "note"; text: string }) => (
    <div class={{ said: true, note: p.field === "note", revising: props.revising === p.field }} data-selectable>
      <Show when={p.field === field()}>
        <For each={props.node?.invocations ?? props.invocations ?? []}>
          {(item) => <span class="chip invocation">{item.title || t("prompts.untitled")}</span>}
        </For>
      </Show>
      {p.text}
    </div>
  )
  // the field the row speaks of: the line, or the note when the turn is that word alone
  const field = () => (props.input.text || !props.input.note ? "text" : "note")
  const busy = read(working)
  const [copied, setCopied] = createSignal(false)
  const copy = () =>
    void copyText(props.input[field()] ?? "").then((ok) => {
      if (!ok) return
      setCopied(true)
      setTimeout(() => setCopied(false), 1200)
    })
  // Right-aligned shrink-wrapped bubble + marginal note + actions; omitted for input-less openings (shrinkwrap.ts).
  let block: HTMLDivElement | undefined
  onSettled(() => (block ? shrinkwrap(block, props.eager) : undefined))
  return (
    <Show when={props.input.text || props.input.note || props.input.invoke?.length}>
      <div class="spoke" ref={(el) => (block = el)}>
        <Show when={props.input.text || (!props.input.note && props.input.invoke?.length)}>
          <Bubble field="text" text={props.input.text} />
        </Show>
        <Show when={props.input.note}>
          <Bubble field="note" text={props.input.note!} />
        </Show>
        <div class="acts" role="toolbar" aria-label={t("app.lineActions")}>
          <button
            type="button"
            class="icon"
            aria-label={field() === "note" ? t("app.reviseNote") : t("app.reviseLine")}
            data-tip=""
            disabled={!props.node || busy()}
            onClick={() => {
              revise(props.node!, field())
              const box = field() === "note" ? ".composer textarea.note" : ".composer textarea:not(.note)"
              requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(box)?.focus())
            }}
          >
            <Edit />
          </button>
          <button
            type="button"
            class="icon"
            aria-label={t("common.copy")}
            data-tip=""
            disabled={(!props.node && !props.canCopy) || !(props.input[field()] ?? "")}
            onClick={copy}
          >
            <Show when={copied()} fallback={<Copy />}>
              <Check />
            </Show>
          </button>
        </div>
      </div>
    </Show>
  )
}

const emptyConsumed: ReadonlySet<string> = new Set()

const hasOwnKeys = (obj: Readonly<Record<string, unknown>>): boolean => {
  for (const _ in obj) return true
  return false
}

const TurnFooter = (props: {
  node: Node
  n: number
  head: boolean
  last: boolean
  recent: boolean
  covered?: boolean
  consumedIds?: ReadonlySet<string>
}) => {
  const busy = read(working)
  const vs = createMemo(() => versions(undefined, props.node, siblingsOf(props.node.parent)), {
    equals: (a, b) =>
      a.index === b.index &&
      a.varied === b.varied &&
      a.list.length === b.list.length &&
      a.list.every(
        (s, i) => s.id === b.list[i]?.id && prose(s) === prose(b.list[i]) && lineOf(s) === lineOf(b.list[i]),
      ),
  })
  const siblings = () => vs().list
  const go = (i: number) => {
    const sec = document.getElementById(`node-${props.node.id}`)
    if (sec) {
      const head = parseFloat(getComputedStyle(sec).scrollMarginTop) || 0
      const top = sec.getBoundingClientRect().top - scroller().getBoundingClientRect().top
      follow.checkout = { index: props.n - 1, top: top < head - 2 ? "start" : top }
    }
    turn.checkout(siblings()[i].id)
  }
  const ownConsumed = createMemo(
    () =>
      props.consumedIds ??
      (storyCard.current?.views?.length
        ? claimedNodeTheaters(storyCard.current, props.node, props.head)
        : emptyConsumed),
    { equals: sameIds },
  )
  const options = () => suggestions(storyCard.current?.layer.theaters, props.node, ownConsumed())
  return (
    <>
      <Show when={!isEditing(props.node.id)}>
        <footer class="actions">
          <RecordSheet node={props.node} n={props.n} />
          <Demand node={props.node} n={props.n} consumedIds={ownConsumed()} lazy={!props.recent} />
          <Show when={siblings().length > 1}>
            <VersionsPicker
              node={props.node}
              siblings={siblings()}
              index={vs().index}
              varied={vs().varied}
              busy={busy()}
              onGo={go}
            />
          </Show>
          <Show when={props.node.proseStatus === "stopped" && !narratesAgain(props.node)}>
            <span class="end">{t("app.stopped")}</span>
          </Show>
          <Show when={props.node.proseStatus === "truncated"}>
            <span class="end">{t("app.truncated")}</span>
          </Show>
          <Show when={!props.covered}>
            <SettleTurn node={props.node} />
          </Show>
          <Rewrite
            rerun={!!lineOf(props.node) || !!props.node.input.invoke?.length}
            node={props.node.id}
            text={prose(props.node)}
            extra={
              <Show when={!props.covered}>
                <StageMenu node={props.node} n={props.n} lazy={!props.recent} menuOnly />
              </Show>
            }
          />
        </footer>
      </Show>
      <Show when={props.last && !busy() && options().length}>
        <Options items={options()} />
      </Show>
    </>
  )
}

/** A turn's section; a step that wrote no prose is one compact line (step-line.tsx), its actions the head's
 *  alone: every step is on the timeline to go back to. */
const Section = (props: {
  node: Node
  step?: Extract<ReaderItem<Node>, { kind: "step" }>
  n: number
  head: boolean
  last: boolean
  recent: boolean
  deferFooter?: boolean
  covered?: boolean
}) => {
  const revised = read(revising)
  const phase = read(stage)
  const consumedIds = createMemo(
    () =>
      storyCard.current?.views?.length ? claimedNodeTheaters(storyCard.current, props.node, props.head) : emptyConsumed,
    { equals: sameIds },
  )
  const done = (text?: string) => {
    registry.set(editing, null)
    if (text !== undefined) turn.edit(props.node.id, text)
  }
  return (
    <section id={`node-${props.node.id}`} class={{ step: !!props.step }}>
      <Show when={props.step}>
        {(s) => <StepLine told={s().told} events={s().events} said={props.node.input.text} />}
      </Show>
      <Show when={!props.step}>
        <Said
          input={props.node.input}
          node={props.node}
          revising={isRevising(props.node.id) ? revised()?.field : undefined}
          eager={props.head}
        />
        <Show
          when={isEditing(props.node.id)}
          fallback={
            <Show
              when={prose(props.node)}
              fallback={
                <Show
                  when={props.node.proseStatus === "pending"}
                  fallback={<Show when={props.node.told?.join("\n\n")}>{(told) => <Prose text={told()} />}</Show>}
                >
                  <TurnStatus kind={leadKind(phase(), {})} variant="lead" />
                </Show>
              }
            >
              {(text) => <Prose text={text()} node={props.node} lazyMedia={!props.recent} />}
            </Show>
          }
        >
          <Editor text={prose(props.node)} onDone={done} />
        </Show>
        <Show when={props.node.stages || narratesAgain(props.node)}>
          <Settlement node={props.node} />
        </Show>
        <Show when={hasOwnKeys(props.node.theater)}>
          <Theater values={props.node.theater} consumedIds={consumedIds()} node={props.node} />
        </Show>
      </Show>
      <NodeViewSlots card={storyCard.current} node={props.node} head={props.head} />
      <Show when={!props.deferFooter && (!props.step || props.head)}>
        <TurnFooter
          node={props.node}
          n={props.n}
          head={props.head}
          last={props.last}
          recent={props.recent}
          covered={props.covered}
          consumedIds={consumedIds()}
        />
      </Show>
    </section>
  )
}

const Reader = (props: { covered?: boolean }) => {
  const line = read(path)
  // the draft as the reader draws it (reveal.ts): its node, landed before the prose was drawn, waits under it
  const d = read(shownDraft)
  const drawing = read(revealing)
  const phase = read(stage)
  const err = read(error)
  const gone = read(lost)
  const parent = createMemo(() => d()?.parent)
  const open = createMemo(() => d() !== null)
  const shown = createMemo(() => drawn(line(), parent() === undefined ? null : { parent: parent()! }), {
    equals: (a, b) => a.length === b.length && a.every((n, i) => n === b[i]),
  })
  const items = createMemo(() => projectReaderStream(shown()))
  const headNode = () => shown().at(-1)
  const headHasLatest = createMemo(() => hasLatestViews(storyCard.current, headNode()))
  createEffect(
    () => !!props.covered,
    (isCovered) => {
      setReaderCovered(isCovered)
      return () => setReaderCovered(false)
    },
  )
  return (
    <ReaderFrontendShell
      covered={props.covered}
      flow={
        <>
          <div class="scroll">
            <main>
              <For each={items()} keyed={(item) => item.node.id}>
                {(item, i) => (
                  <Section
                    node={item().node}
                    step={item().kind === "step" ? (item() as Extract<ReaderItem<Node>, { kind: "step" }>) : undefined}
                    n={i() + 1}
                    covered={!!props.covered}
                    head={i() === shown().length - 1}
                    last={!open() && i() === shown().length - 1}
                    deferFooter={i() === shown().length - 1 && headHasLatest()}
                    recent={i() >= shown().length - 4}
                  />
                )}
              </For>
              <Show when={d()}>
                {(dr) => (
                  <Draft
                    d={dr()}
                    phase={drawing() ? "narrate" : phase()}
                    error={err()}
                    lost={gone()}
                    covered={!!props.covered}
                  />
                )}
              </Show>
              <LatestViewSlot card={storyCard.current} />
              <Show when={headHasLatest() && headNode()}>
                {(head) => (
                  <div class="head-actions" data-node-id={head().id}>
                    <TurnFooter node={head()} n={shown().length} head last={!open()} recent covered={!!props.covered} />
                  </div>
                )}
              </Show>
            </main>
          </div>
          <Latest />
        </>
      }
      composer={<Composer />}
    />
  )
}

const LazyPage = (props: { settings?: boolean; children: JSX.Element }) => (
  <Errored
    fallback={(err, reset) => (
      <div class={{ "status-page": true, "settings-fallback": !!props.settings }}>
        <header>
          <button type="button" class="icon" aria-label={t("common.back")} onClick={close}>
            <Back />
          </button>
        </header>
        <div class="status-body">
          <div class="still">
            <div role="alert" class="error">
              <Warning aria-hidden="true" />
              <div class="body">
                <p>{String(err())}</p>
              </div>
              <button type="button" class="btn sm" onClick={reset}>
                {t("common.retry")}
              </button>
            </div>
          </div>
        </div>
      </div>
    )}
  >
    <Loading>{props.children}</Loading>
  </Errored>
)

export const App = () => {
  onSettled(loadHost)
  const pg = drawnPage(read(page))
  const strip = read(tabs)
  const covered = createMemo(() => pg() !== "reader")
  // Refresh the shelf while any foreground turn, motifs pass or dream is running.
  onSettled(() => {
    const poll = () => {
      if (registry.get(stories)?.stories.some(isRunning)) fetchStories().catch(() => {}) // the dots stay until a read succeeds
      if (registry.get(chatRows).some((r) => r.busy)) fetchChats().catch(() => {}) // a conversation running elsewhere
    }
    const id = setInterval(() => {
      if (document.visibilityState === "hidden") return
      poll()
    }, 5000)
    const onVisibility = () => {
      if (document.visibilityState === "visible") poll()
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      clearInterval(id)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  })
  // one Escape rule for every page over the reader, and the system's back one step out of what is on top (back.ts)
  onSettled(() => {
    addEventListener("keydown", onKey)
    const unmountBack = mountBack()
    return () => {
      removeEventListener("keydown", onKey)
      unmountBack()
    }
  })
  return (
    <Swipe enabled={!wide() && !bare()} aria-label={t("side.swipe")}>
      <Show when={outsideEnabled()}>
        <OutsideLive />
      </Show>
      <Shell loading={isPending(() => pg())}>
        <Reader covered={covered()} />
        {/* the pages fill the stage card over the reader (shell.css), each with its own head and Back; home has none */}
        <Show when={pg() === "home"}>
          <Home />
        </Show>
        <LazyPage>
          <Show when={activeOf(strip()).chat !== null}>
            <ChatPage />
          </Show>
          <Show when={pg() === "card"}>
            <CardPage />
          </Show>
          <Show when={pg() === "workshop"}>
            <Workshop />
          </Show>
          <Show when={pg() === "manuscript"}>
            <ManuscriptPage />
          </Show>
          <Show when={pg() === "timeline"}>
            <Timeline />
          </Show>
          <Show when={pg() === "writing"}>
            <WritingPage />
          </Show>
          <Show when={pg() === "status"}>
            <StatusPage />
          </Show>
          <Show when={pg() === "prompt-tree"}>
            <PromptTreePage />
          </Show>
          <Show
            when={(() => {
              const p = pg()
              return typeof p === "object" && "inspect" in p ? p.inspect : undefined
            })()}
          >
            {(id) => <Inspect id={id()} />}
          </Show>
          <Show
            when={(() => {
              const p = pg()
              return typeof p === "object" && "calls" in p ? p : undefined
            })()}
          >
            {(p) => <ChatCalls node={p().calls} />}
          </Show>
        </LazyPage>
      </Shell>
      {/* the settings stand on their own three-column skeleton over the canvas, under .shell-top */}
      <Show when={pg() === "settings"}>
        <LazyPage settings>
          <Settings />
        </LazyPage>
      </Show>
      {/* an agent's tab (a driven browser) told apart from the player's at a glance */}
      <Show when={navigator.webdriver}>
        <div class="automation" aria-hidden="true">
          automation
        </div>
      </Show>
    </Swipe>
  )
}
