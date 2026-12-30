// The head of a conversation bound to a failed turn (#370), a story's or another conversation's: which turn it is about
// and the way back to it, and the failure as it was frozen when the conversation opened (the server's masked evidence,
// never the words of the request). Entered with nothing said yet, it starts the analysis itself when the connection it
// would ask is one that can answer; on one that just refused the turn, or none at all, it sends nothing: the evidence
// stands open with the way to the setting that is wrong, and starting is the player's.
import type { ChatIncidentGrant } from "@effect-tavern/runtime/src/chat.ts"
import type { StoryId } from "@effect-tavern/runtime/src/ids.ts"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { blockedBy, type Blocked } from "./chat-connection.ts"
import { ChatFault } from "./chat-fault.tsx"
import { chooseModel } from "./chat-settings.ts"
import { toIncident } from "./chat-pages.ts"
import { lines } from "./chat-lines.ts"
import { chatRows } from "./chat-rows.ts"
import { held, run, running } from "./chat-state.ts"
import { chatName } from "./chat-workspace.tsx"
import { t } from "./i18n.ts"
import { Caret } from "./icons.tsx"
import { agents, cards, cardTitle, providers, stories } from "./library.ts"
import { openSettings } from "./settings-navigation.ts"
import { called } from "./stories.ts"
import { page } from "./tab-state.ts"
import { stageNames } from "./turn-state.ts"
import { wireErrorText } from "./request-view.tsx"

const start = () => void run({ kind: "send", input: { text: t("chat.analyzeLine") } })
const mend = (b: Blocked) => (b.at === "model" ? chooseModel() : openSettings("providers", b.id))
/** The conversations this page has started once: one that was refused is not asked again behind the player's back. */
const started = new Set<StoryId>()

const Evidence = (props: { grant: ChatIncidentGrant }) => {
  const at = () => props.grant.frozenEvidence
  const rows = createMemo(() => {
    const { request, route, hat } = at()
    return [
      {
        label: t("chat.set.model"),
        value: [route?.provider, route?.model ?? request.model].filter(Boolean).join(" / "),
      },
      { label: t("chat.evidence.host"), value: route?.host ?? "" },
      { label: t("chat.set.hat"), value: hat?.name ?? "" },
      {
        label: t("chat.evidence.request"),
        value: t("chat.evidence.shape", { n: request.messageCount, chars: request.totalChars.toLocaleString("en-US") }),
      },
      { label: t("chat.set.tools"), value: request.toolNames.join(t("trace.sep")) },
    ].filter((row) => row.value)
  })
  return (
    <div class="chat-evidence" data-selectable>
      <Show when={at().request.upstream}>{(e) => <ChatFault fault={{ ...e(), code: e().code }} />}</Show>
      <Show when={at().request.wireError}>{(e) => <p class="refused">{wireErrorText(e())}</p>}</Show>
      <dl class="snap">
        <For each={rows()} keyed={(row) => row.label}>
          {(row) => (
            <div>
              <dt>{row().label}</dt>
              <dd>{row().value}</dd>
            </div>
          )}
        </For>
      </dl>
    </div>
  )
}

export const Incident = (props: { grant: ChatIncidentGrant }) => {
  const h = read(held)
  const rows = read(chatRows)
  const going = read(running)
  const typed = read(lines)
  const at = read(page)
  const roles = read(agents)
  const ps = read(providers)
  const storyList = read(stories)
  const shelf = read(cards)
  const ofChat = () => props.grant.source === "chat"
  /** The turn it is about, by the name of what it failed in; by number once that is gone. */
  const about = () => {
    const { conversationId: id, nodeId: node } = props.grant
    if (ofChat()) {
      const row = rows().find((r) => r.id === id)
      return row
        ? t("chat.chatIncidentNamed", { chat: chatName(row), node })
        : t("chat.chatIncidentSource", { chat: id, node })
    }
    const row = storyList()?.stories.find((s) => s.id === id)
    const story = row && (called(row) ?? cardTitle(shelf().find((c) => c.id === row.card)))
    return story ? t("chat.incidentNamed", { story, node }) : t("chat.incidentSource", { story: id, node })
  }
  /** The stage that failed; a conversation's turn has none. */
  const phase = () => {
    const p = ofChat() ? undefined : props.grant.phase
    return p && p in stageNames ? t(stageNames[p as keyof typeof stageNames]) : p
  }
  /** Nothing asked yet, and nobody asking. */
  const unasked = () => {
    const c = h()
    return !!c && !c.log.nodes.size && !going() && !rows().find((r) => r.id === c.id)?.busy
  }
  const blocked = createMemo(() => blockedBy(h()?.settings ?? {}, roles(), ps(), props.grant.frozenEvidence))
  createEffect(
    () => (unasked() && !blocked() && at() === "chat" && !typed()[h()!.id] ? h()!.id : undefined),
    (id) => {
      if (id === undefined || started.has(id)) return
      started.add(id)
      queueMicrotask(start) // the run writes what this effect reads: after the flush it runs in
    },
  )
  const [folded, setFolded] = createSignal<boolean>()
  const open = () => !(folded() ?? !unasked())
  return (
    <Collapsible class="chat-incident" open={open()} onOpenChange={(next) => setFolded(!next)}>
      <div class="bar">
        <CollapsibleTrigger class="head">
          <span>{about()}</span>
          <Show when={phase()}>{(p) => <span class="phase">{p()}</span>}</Show>
          <Caret class="caret" aria-hidden="true" />
        </CollapsibleTrigger>
        <button type="button" class="btn sm ghost" onClick={() => void toIncident(props.grant)}>
          {t(ofChat() ? "common.backToChat" : "chat.backStory")}
        </button>
      </div>
      <CollapsiblePanel>
        <Evidence grant={props.grant} />
        <Show when={unasked()}>
          <div class="bar">
            <Show when={blocked()}>
              {(b) => (
                <button type="button" class="btn sm primary" onClick={() => mend(b())}>
                  {t(b().at === "model" ? "app.chooseModel" : "app.goProviders")}
                </button>
              )}
            </Show>
            <button type="button" class={["btn", "sm", "analyze", { primary: !blocked() }]} onClick={start}>
              {t("chat.analyzeNow")}
            </button>
          </div>
        </Show>
      </CollapsiblePanel>
    </Collapsible>
  )
}
