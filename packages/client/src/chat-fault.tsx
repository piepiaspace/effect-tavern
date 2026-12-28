import { connectionCodes, type Fault } from "@effect-tavern/provider/src/fault.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatFailure } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { Show } from "solid-js"
import { roleOfChat } from "./chat-connection.ts"
import { settingsHere } from "./chat-settings.ts"
import { chatFailure } from "./chat-view.ts"
import { copyText } from "./host.ts"
import { t } from "./i18n.ts"
import { Copy, Probe } from "./icons.tsx"
import { openSettings } from "./settings-navigation.ts"
import { Tip } from "./tooltip.tsx"

export const statusText = (turn: Pick<ChatTurn, "status" | "truncation">) => {
  if (turn.status === "stopped") return t("chat.stopped")
  if (turn.status === "failed") return t("chat.failed")
  if (turn.status !== "truncated") return ""
  switch (turn.truncation) {
    case "steps":
      return t("chat.limitSteps")
    case "step_input_tokens":
      return t("chat.limitStepInput")
    case "total_input_tokens":
      return t("chat.limitTotalInput")
    case "output_tokens":
      return t("chat.limitOutput")
    case "content-filter":
      return t("chat.filtered")
    case "timeout":
      return t("chat.timeout")
    default:
      return t("chat.truncated")
  }
}

/** The codes that say all there is to say: the line is the player's to change, or to send again. */
const PLAIN: ReadonlySet<string | undefined> = new Set(["rejected", "stale-revision", "connectionLost"])

/** "Analyze in free chat" (#352), wherever a failed turn is read: its evidence frozen into a conversation bound to it. */
export const AnalyzeKey = (props: { onClick: () => void }) => (
  <button type="button" class="btn sm ghost" onClick={() => props.onClick()}>
    <Probe aria-hidden="true" />
    {t("chat.incident")}
  </button>
)

/** `onAnalyze`: opens the analysis of the turn that failed; none where no turn holds the failure, or it is under
 *  analysis already. */
export const ChatFault = (props: { fault: Fault | ChatFailure; onAnalyze?: (() => void) | undefined }) => {
  const target = (): "agents" | "providers" | undefined => {
    const code = props.fault.code
    if (code === "no-model") return "agents"
    if (code && Object.hasOwn(connectionCodes, code)) return "providers"
  }
  const message = () => chatFailure(props.fault)
  return (
    <div class="chat-failure" data-selectable>
      <span>{message()}</span>
      <Show when={target()}>
        {(to) => (
          <button
            class="btn sm"
            type="button"
            onClick={() => openSettings(to(), to() === "agents" ? roleOfChat(settingsHere()) : undefined)}
          >
            {t(to() === "agents" ? "app.chooseModel" : "app.goProviders")}
          </button>
        )}
      </Show>
      <Show when={props.onAnalyze && !target() && !PLAIN.has(props.fault.code)}>
        <AnalyzeKey onClick={() => props.onAnalyze?.()} />
      </Show>
      <Show when={props.fault.code === "upstream"}>
        <Tip class="icon sm" label={t("common.copy")} onClick={() => void copyText(message())}>
          <Copy />
        </Tip>
      </Show>
    </div>
  )
}
