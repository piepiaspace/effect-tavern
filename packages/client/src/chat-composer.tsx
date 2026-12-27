// The free chat's composer, on Home, in a draft and in a conversation: one component on the active tab's box
// (chat-box.ts), so a line begun on Home is the draft's, and what the foot offers follows from where the tab is.
import { filled } from "@effect-tavern/runtime/src/prompt-input.ts"
import { createFileInputController } from "@ui-sdk/solid/file-input"
import { createSelectController } from "@ui-sdk/solid/select"
import { For, Show } from "solid-js"
import { registry } from "./atom.ts"
import { chatText } from "./attachment-wire.ts"
import { roleOf } from "./agents.ts"
import { read } from "./bridge.ts"
import { roleOfChat } from "./chat-connection.ts"
import { box, canWait, dropNext, editBox, recallLast, releaseNext, sendBox, takeNextBack, waiting } from "./chat-box.ts"
import { cancelReviseLine } from "./chat-lines.ts"
import { chatSettings } from "./chat-settings.ts"
import { held, line, revision, running, stop } from "./chat-state.ts"
import { ChatTools } from "./chat-tools.tsx"
import { ComposerBox, TrayItem } from "./composer-box.tsx"
import { t } from "./i18n.ts"
import { Close } from "./icons.tsx"
import { keepFocus } from "./ime.ts"
import { agents, providers } from "./library.ts"
import { type ChatDraft, inputOf } from "./prompt-draft.ts"
import { PromptMenu } from "./prompt-menu.tsx"
import { KIND_NAMES, refKey, withoutRef, withRef } from "./prompt-refs.ts"
import { QuoteKey } from "./quote-key.tsx"
import { revisedTurn } from "./revision.ts"
import { openSettings } from "./settings-navigation.ts"
import { activeOf, conversationOf, tabs } from "./tab-state.ts"
import { full, quoted, titleOf } from "./text-attachments.ts"
import { notify } from "./toast.ts"

/** What a waiting line says in one row: its words, else the first thing that goes with it. */
const wordsOf = (d: ChatDraft): string =>
  d.text.trim() || (d.attachments[0] ? titleOf(d.attachments[0]) : d.refs.map((r) => r.label).join(" "))

export const ChatComposer = (props: {
  class?: string
  placeholder: string
  boxRef?: (el: HTMLTextAreaElement) => void
  onFocus?: (on: boolean) => void
  onTyped?: () => void
}) => {
  const strip = read(tabs)
  const draft = read(box)
  const next = read(waiting)
  const room = read(canWait)
  const revised = read(revision)
  const turns = read(line)
  const conversation = read(held)
  const providerList = read(providers)
  const roles = read(agents)
  const run = read(running)
  const { settings, inherited, patch, locked, pickMode } = chatSettings()
  const files = createFileInputController()
  const models = createSelectController<string>()
  const chat = () => conversationOf(activeOf(strip()))
  const going = () => chat() !== null && run()
  const agent = () => settings().mode === "agent"
  const hasLine = () => filled(inputOf(draft()))
  const waits = () => hasLine() && room()
  const setup = (): "providers" | "agents" | null =>
    typeof chat() === "number"
      ? null
      : providerList().length === 0
        ? "providers"
        : roleOf(roles(), roleOfChat(settings()))?.model
          ? null
          : "agents"
  const revising = () => {
    const r = revised()
    const h = conversation()
    if (!r || !h) return undefined
    const { name, place } = revisedTurn(h.log, r.node)
    return {
      turn: name,
      locate: () =>
        document
          .getElementById(`chat-node-${turns()[place]?.id}`)
          ?.scrollIntoView({ block: "start", behavior: "instant" }),
      cancel: () => cancelReviseLine(h.id),
    }
  }
  let field: HTMLTextAreaElement | undefined
  return (
    <>
      <ComposerBox
        class={["chat-composer", props.class]}
        text={draft().text}
        onText={(text) => {
          editBox({ text })
          props.onTyped?.()
        }}
        texts={draft().attachments}
        onTexts={(attachments) => editBox({ attachments })}
        label={props.placeholder}
        placeholder={props.placeholder}
        ready={hasLine() && (!going() || room())}
        busy={going()}
        waits={waits()}
        submit={sendBox}
        stop={() => void stop()}
        recall={recallLast}
        files={files}
        load={chatText}
        revising={revising()}
        next={(() => {
          const n = next()
          return (
            n && {
              words: wordsOf(n.line),
              parked: n.parked,
              send: releaseNext,
              takeBack: () => (takeNextBack(), field?.focus()),
              drop: dropNext,
            }
          )
        })()}
        boxRef={(el) => {
          field = el
          props.boxRef?.(el)
        }}
        onFocus={props.onFocus}
        tray={
          <Show when={setup()}>
            {(where) => (
              <TrayItem>
                <div class="strip-line">
                  <button
                    type="button"
                    class="setup"
                    onClick={() => openSettings(where(), where() === "agents" ? roleOfChat(settings()) : undefined)}
                  >
                    {t(where() === "providers" ? "app.goProviders" : "app.chooseModel")}
                  </button>
                </div>
              </TrayItem>
            )}
          </Show>
        }
        chips={
          <Show when={draft().refs.length > 0}>
            <TrayItem>
              <div class="tray-chips">
                <For each={draft().refs} keyed={refKey}>
                  {(ref) => (
                    <button
                      type="button"
                      class="chip ref"
                      aria-label={t("composer.removeRef", { kind: t(KIND_NAMES[ref().kind]), title: ref().label })}
                      onPointerDown={keepFocus}
                      onClick={() => editBox({ refs: withoutRef(registry.get(box).refs, ref()) })}
                    >
                      <span class="kind">{t(KIND_NAMES[ref().kind])}</span>
                      {ref().label}
                      <Close />
                    </button>
                  )}
                </For>
              </div>
            </TrayItem>
          </Show>
        }
        menu={(editor) => (
          <Show when={agent() && editor()}>
            {(on) => (
              <PromptMenu
                editor={on()}
                autoApply={!!settings().autoApply}
                onRef={(ref) => editBox({ refs: withRef(registry.get(box).refs, ref) })}
                onModel={() => requestAnimationFrame(() => void models.open())}
                onEffort={(effort) => patch({ effort })}
                onAutoApply={(autoApply) => patch({ autoApply })}
              />
            )}
          </Show>
        )}
        tools={
          <ChatTools
            settings={settings()}
            inherited={inherited()}
            patch={patch}
            locked={locked()}
            pickMode={pickMode}
            busy={going()}
            upload={() => files.open()}
            models={models}
          />
        }
      />
      <Show when={typeof chat() === "number"}>
        <QuoteKey
          within=".chat-flow"
          onQuote={(text) => {
            const { attachments } = registry.get(box)
            if (full(attachments)) return notify.error(t("composer.fileTooMany"))
            editBox({ attachments: [...attachments, quoted(attachments, text)] })
            field?.focus()
          }}
        />
      </Show>
    </>
  )
}
