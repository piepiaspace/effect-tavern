// The story's composer, on the box it shares with the free chat (composer-box.tsx). At rest it is one row: `+`, the line
// and Send. `+` (invocation-menu.tsx) holds the card's snippets, the note to the narrator, the tools and a text file; the
// card's format keys stand over the line while the hand is in it or something is written.
import type { Snippet } from "@effect-tavern/runtime/src/fragment.ts"
import { CommandItem, CommandSeparator } from "@ui-sdk/solid/command"
import { createFileInputController } from "@ui-sdk/solid/file-input"
import { createPopoverController, Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { filled } from "@effect-tavern/runtime/src/prompt-input.ts"
import { createSignal, flush, onSettled, For, Show } from "solid-js"
import { lacksModel, stageTask } from "./agents.ts"
import { autosize } from "./autosize.ts"
import { storyText } from "./attachment-wire.ts"
import { read } from "./bridge.ts"
import { ComposerBox, TrayItem } from "./composer-box.tsx"
import { ask } from "./controls.tsx"
import {
  addInvocation,
  backspaceInvocation,
  boxOf,
  cancelRevise,
  composition,
  emptyDraft,
  hasDraft,
  inputOf,
  joinDrafts,
  queued,
  removeInvocation,
  revising,
  updateComposition,
} from "./composition.ts"
import { Check, Close, Insert, Plus, Stop } from "./icons.tsx"
import { imeController, keepFocus } from "./ime.ts"
import { caretOf } from "./inserts.ts"
import { InvocationMenu } from "./invocation-menu.tsx"
import { QuoteKey } from "./quote-key.tsx"
import { sendNext } from "./story-next.ts"
import { full, quoted, titleOf } from "./text-attachments.ts"
import { notify } from "./toast.ts"
import { expand } from "@effect-tavern/runtime/src/names.ts"
import { path } from "./reading-line.ts"
import { revisedTurn } from "./revision.ts"
import { agents, preparing } from "./library.ts"
import { registry } from "./atom.ts"
import { storyCard } from "./card-view.ts"
import { narration as narrationAtom } from "./play-choices.ts"
import { openSettings } from "./settings-navigation.ts"
import { log, working } from "./turn-state.ts"
import { Tip } from "./tooltip.tsx"
import { turn } from "./turn.ts"
import { t } from "./i18n.ts"

export const Composer = () => {
  const busy = read(working)
  const preheating = read(preparing)
  const model = read(composition)
  const text = () => model().text
  const noteText = () => model().note
  const view = () => storyCard.current
  const quick = () => view()?.layer?.snippets ?? []
  // The snippets menu groups by meaning: a note snippet is a word to the narrator, the rest stay in the story.
  const inStory = () => quick().filter((s) => !s.note)
  const toNarrator = () => quick().filter((s) => s.note)
  const keys = () => view()?.layer?.format ?? []
  /** The narration's task while it has no model and the next line would be narrated. A word beside the box: it sends. */
  const roles = read(agents)
  const narration = read(narrationAtom)
  const unset = () => {
    const plan = view()?.plan
    const task = stageTask("narrate")
    return (!plan || !("stages" in plan) || plan.stages.narrate !== "off") &&
      lacksModel(roles(), task) &&
      !narration().model
      ? task
      : undefined
  }
  // The note box is open. It is one state, not a tag per snippet: any number of note snippets
  // may go into that box; it clears after the send.
  const toNarratorOn = () => model().noteOpen
  // Revising a landed line: the chip names the turn (a tap scrolls to it) and cancels; Keep sits beside Send.
  const revise = read(revising)
  const selected = () => model().invocations
  const line = read(path)
  const tree = read(log)
  const revised = () => {
    const r = revise()
    if (!r) return undefined
    const { name, place } = revisedTurn(tree(), r.node)
    const locate = () =>
      document.getElementById(`node-${line()[place]?.id}`)?.scrollIntoView({ block: "start", behavior: "instant" })
    return { turn: name, locate, cancel: cancelRevise }
  }
  // An empty line on a card with openings: the story starts from one of them (the card page), not from a typed root.
  const waiting = () => line().length === 0 && (view()?.greetings.length ?? 0) > 0
  // The placeholder is one line of invitation; the keys live on the buttons' tooltips, not in the writing space.
  const prompt = () => (waiting() ? t("composer.pickOpening") : t("composer.yourLine"))
  let box: HTMLTextAreaElement | undefined
  let noteBox: HTMLTextAreaElement | undefined
  // the snippets menu: opened by a press it keeps the hand in the box; opened from the keyboard (`/`, or Enter on its
  // button) its search field takes the focus
  const menu = createPopoverController()
  const [menuOpen, setMenuOpen] = createSignal(false)
  const [menuKeyboard, setMenuKeyboard] = createSignal(false)
  const [focused, setFocused] = createSignal(false)
  const [formatFocus, setFormatFocus] = createSignal(false)
  const formatOpen = () => focused() || formatFocus() || text() !== "" || menuOpen()
  // a pick puts the hand where its words went (`put`, `choose`); a menu dismissed with the hand in its field gives it
  // back to the line. The popover itself moves no focus on closing.
  let picked = false
  const openMenu = (keyboard: boolean) => {
    picked = false
    setMenuKeyboard(keyboard)
    void menu.open()
  }
  const menuChanged = (open: boolean) => {
    setMenuOpen(open)
    if (open) picked = false
    if (!open && !picked && document.activeElement?.closest("#snippets")) box?.focus()
  }
  const files = createFileInputController()
  const next = read(queued)
  /** What a send carries: the line, the note, a text or any entry invoked. */
  const hasLine = () => filled(inputOf(model()))
  /** A line written while the turn is in flight waits for it, one at a time. */
  const room = () => !next() && !revise()
  const focusBox = (el: HTMLTextAreaElement | undefined, caret?: number, tries = 8) => {
    if (el && caret !== undefined) el.setSelectionRange(caret, caret)
    el?.focus()
    if (el && document.activeElement !== el && tries > 0) {
      requestAnimationFrame(() => focusBox(el, caret, tries - 1))
    }
  }
  // The caret lands after what went in, and the hand with it: a note snippet puts the hand in the note's box, where
  // its words are (sent as they stand, or finished there), and the line's box, with the keys that serve it, waits for
  // a tap of its own.
  const put = (value: string, caret: number, note = false) => {
    updateComposition(note ? { note: value } : { text: value })
    // The note's strip is hidden until its opening starts, a frame or two after it is asked to, and a hidden box
    // takes no focus: the hand tries each frame until it lands (a handful at most).
    requestAnimationFrame(() => focusBox(note ? noteBox : box, caret))
  }
  const openNote = () => {
    picked = true
    menu.close()
    updateComposition({ noteOpen: true })
    setFocused(false) // the hand leaves the line only once it lands: the keys go as the strip comes, not a frame later
    flush() // the note's strip is inert until it opens: the hand can only land in it once it has
    requestAnimationFrame(() => focusBox(noteBox, noteBox?.selectionEnd ?? noteText().length))
  }
  // An Insert (a format key or a snippet) goes in at the caret and never sends: `text` before the caret, `after`
  // behind it, the selection between them. A note snippet opens the note box and goes in there.
  const insert = (s: { text: string; after?: string; note?: boolean }) => {
    const note = !!s.note
    picked = true
    menu.close()
    if (note) {
      updateComposition({ noteOpen: true })
      setFocused(false) // the hand leaves the line only once it lands: the keys go as the strip comes, not a frame later
      flush() // the note's strip is inert until it opens: the hand can only land in it once it has
    }
    const el = note ? noteBox : box
    const v = note ? noteText() : text()
    const a = el?.selectionStart ?? v.length // the box keeps its caret while the hand is in the menu
    const b = el?.selectionEnd ?? a
    const inner = v.slice(a, b)
    const before = expand(s.text, view()?.layer?.names)
    const after = s.after ? expand(s.after, view()?.layer?.names) : ""
    put(v.slice(0, a) + before + inner + after + v.slice(b), a + before.length + inner.length, note)
  }
  const Items = (p: { of: readonly Snippet[] }) => (
    <For each={p.of} keyed={(s) => s.id}>
      {(s) => (
        <CommandItem
          class="item"
          value={`snippet/${s().id}`}
          label={s().name}
          keywords={s().text ? [s().text] : []}
          onPointerDown={keepFocus} // a press does not take the focus from the box
        >
          <span class="name">{s().name}</span>
          {/* the second line is what it puts in the box: the one description a snippet needs */}
          <span class="hint">{caretOf(s())}</span>
          {/* a snippet with words fills the box, like an Options row; a pair mark does not */}
          <Show when={s().text && !s().after}>
            <Insert aria-hidden="true" />
          </Show>
        </CommandItem>
      )}
    </For>
  )
  const submit = (keep = false) => {
    if (!hasLine() || waiting()) return false
    if (busy()) {
      if (!room()) return false
      registry.set(queued, { line: registry.get(composition), parked: false })
      registry.set(composition, emptyDraft())
      return true
    }
    if (keep) turn.keep()
    else turn.act()
    return true
  }
  const noteIme = imeController(submit)
  onSettled(() => noteIme.dispose)
  const closeNote = () => {
    updateComposition({ noteOpen: false, note: "" })
    if (text()) box?.focus()
  }
  const requestCloseNote = () => {
    if (noteText().trim()) ask(t("composer.confirmCloseNote"), closeNote, "common.close")
    else closeNote()
  }
  const recall = () => {
    const last = line().at(-1)
    if (!last || busy() || hasDraft(model()) || !filled(last.input)) return false
    registry.set(composition, boxOf(last))
    return true
  }
  return (
    <>
      <ComposerBox
        compact
        text={text()}
        onText={(v) => updateComposition({ text: v })}
        texts={model().attachments}
        onTexts={(attachments) => updateComposition({ attachments })}
        label={prompt()}
        placeholder={prompt()}
        ready={hasLine() && !waiting() && (!busy() || room())}
        busy={busy()}
        waits={hasLine() && room()}
        submit={() => submit()}
        stop={() => void turn.stop()}
        recall={recall}
        files={files}
        load={storyText}
        boxRef={(el) => (box = el)}
        onFocus={setFocused}
        revising={revised()}
        next={(() => {
          const n = next()
          if (!n) return undefined
          const { line, parked } = n
          return {
            words:
              line.text.trim() ||
              line.note.trim() ||
              (line.attachments[0] ? titleOf(line.attachments[0]) : line.invocations.map((i) => i.title).join(" ")),
            parked,
            send: () => (busy() ? registry.set(queued, { line, parked: false }) : sendNext()),
            takeBack: () => {
              registry.set(queued, null)
              registry.update(composition, (now) => joinDrafts(line, now))
              box?.focus()
            },
            drop: () => registry.set(queued, null),
          }
        })()}
        onKey={(e, composing) => {
          if (e.key === "Backspace") {
            const { selectionStart, selectionEnd } = e.currentTarget
            const before = registry.get(composition)
            const after = backspaceInvocation(before, selectionStart, selectionEnd, composing || e.keyCode === 229)
            if (before === after) return false
            e.preventDefault()
            registry.set(composition, after)
            return true
          }
          // "/" on an empty box opens the snippets menu: the keyboard's way to the same menu, no command grammar.
          if (e.key !== "/" || composing || text() !== "") return false
          e.preventDefault()
          openMenu(true)
          return true
        }}
        tray={
          <>
            <Show when={unset()}>
              {(task) => (
                <TrayItem>
                  <div class="strip-line">
                    <button
                      type="button"
                      class="setup"
                      onClick={() => openSettings("agents", task().agent, task().work)}
                    >
                      {t("app.chooseModel")}
                    </button>
                  </div>
                </TrayItem>
              )}
            </Show>
            {/* the note to the narrator: its own box in a strip, there only while it is in use (#117); × closes it, Escape
              on an empty one too */}
            <TrayItem closed={!toNarratorOn()}>
              <div class="strip-line note">
                <span class="tag">{t("composer.noteTag")}</span>
                <textarea
                  ref={[(el) => (noteBox = el), autosize(noteText)]}
                  class="note"
                  value={noteText()}
                  enterkeyhint="enter"
                  aria-label={t("composer.noteTag")}
                  onInput={(e) => updateComposition({ note: e.currentTarget.value })}
                  onCompositionStart={noteIme.compositionStart}
                  onCompositionEnd={noteIme.compositionEnd}
                  onKeyDown={(e) => {
                    if (e.isComposing || noteIme.compositionActive()) return
                    if (e.key === "Escape" && revise()) cancelRevise()
                    else if (e.key === "Escape" && !noteText()) closeNote()
                    else noteIme.keyDown(e)
                  }}
                />
                <button
                  type="button"
                  class="icon sm"
                  aria-label={t("composer.closeNote")}
                  onPointerDown={keepFocus}
                  onClick={requestCloseNote}
                >
                  <Close />
                </button>
              </div>
            </TrayItem>
          </>
        }
        chips={
          <>
            <Show when={selected().length > 0}>
              <TrayItem>
                <div class="tray-chips">
                  <For each={selected()} keyed={(i) => i.resourceId}>
                    {(item) => (
                      <button
                        type="button"
                        class="chip invocation"
                        aria-label={t("composer.removeInvocation", { title: item().title || t("prompts.untitled") })}
                        onPointerDown={keepFocus}
                        onClick={() => {
                          const id = item().resourceId
                          registry.update(composition, (d) => removeInvocation(d, id))
                        }}
                      >
                        {item().title || t("prompts.untitled")}
                        <Close />
                      </button>
                    )}
                  </For>
                </div>
              </TrayItem>
            </Show>
            <Show when={keys().length > 0}>
              <TrayItem
                closed={!formatOpen()}
                onFocusIn={() => setFormatFocus(true)}
                onFocusOut={() => setFormatFocus(false)}
              >
                <div class="format-bar">
                  <For each={keys()} keyed={(k) => k.id}>
                    {(k) => (
                      <button
                        type="button"
                        class="chip format-key"
                        onPointerDown={keepFocus}
                        onClick={() => insert(k())}
                      >
                        {k().label}
                      </button>
                    )}
                  </For>
                </div>
              </TrayItem>
            </Show>
          </>
        }
        lead={
          <Popover controller={menu} onOpenChange={menuChanged}>
            {/* the popover's own trigger: a press on it while the menu is open closes it, where a plain button's
              press would count as one outside the menu and its click would open it again */}
            <PopoverTrigger
              class="icon"
              aria-label={t("composer.snippets")}
              data-tip={t("composer.snippets")}
              data-tip-key="/"
              onPointerDown={(e: PointerEvent) => {
                setMenuKeyboard(false)
                keepFocus(e)
              }}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === "Enter" || e.key === " " || e.key === "ArrowDown") setMenuKeyboard(true)
              }}
            >
              <Plus />
            </PopoverTrigger>
            <PopoverContent
              id="snippets"
              class="snippets"
              aria-label={t("composer.snippets")}
              anchor=".composer .box"
              side="top"
              align="start"
              sideOffset={8}
              initialFocus="none"
              finalFocus="none"
            >
              <InvocationMenu
                keyboard={menuKeyboard()}
                quick={
                  <>
                    <Items of={inStory()} />
                    <Show when={inStory().length > 0 && toNarrator().length > 0}>
                      <CommandSeparator class="rule" />
                    </Show>
                    <Items of={toNarrator()} />
                  </>
                }
                insert={(id) => {
                  const s = quick().find((x) => x.id === id)
                  if (s) insert(s)
                }}
                note={openNote}
                upload={() => {
                  picked = true
                  menu.close()
                  files.open()
                }}
                choose={(item) => {
                  registry.update(composition, (d) => addInvocation(d, item))
                  picked = true
                  menu.close()
                  requestAnimationFrame(() => box?.focus())
                }}
              />
            </PopoverContent>
          </Popover>
        }
        keys={
          <>
            <Show when={revise()}>
              <Tip
                label={t("composer.keepProse")}
                class="icon"
                disabled={!hasLine() || busy()}
                onPointerDown={keepFocus}
                onClick={() => submit(true)}
              >
                <Check />
              </Tip>
            </Show>
            <Show when={!busy() && preheating() !== undefined}>
              <Tip
                label={t("composer.stopPreparation")}
                class="icon"
                disabled={turn.stoppingPreparation() !== null}
                onPointerDown={keepFocus}
                onClick={() => void turn.stop()}
              >
                <Stop />
              </Tip>
            </Show>
          </>
        }
      />
      <QuoteKey
        within=".scroll > main"
        onQuote={(passage) => {
          const { attachments } = registry.get(composition)
          if (full(attachments)) return notify.error(t("composer.fileTooMany"))
          updateComposition({ attachments: [...attachments, quoted(attachments, passage)] })
          box?.focus()
        }}
      />
    </>
  )
}
