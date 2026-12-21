import { connectionCodes, type Fault } from "@effect-tavern/provider/src/fault.ts"
import type { ChatTurn } from "@effect-tavern/runtime/src/chat.ts"
import type { ChatFailure } from "@effect-tavern/runtime/src/chat-protocol.ts"
import { Show } from "solid-js"
import { chatFailure } from "./chat-view.ts"
import { copyText } from "./host.ts"
import { t } from "./i18n.ts"
import { Copy } from "./icons.tsx"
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

export const ChatFault = (props: { fault: Fault | ChatFailure }) => {
  const target = (): "routing" | "providers" | undefined => {
    const code = props.fault.code
    if (code === "no-model") return "routing"
    if (code && Object.hasOwn(connectionCodes, code)) return "providers"
  }
  const message = () => chatFailure(props.fault)
  return (
    <div class="chat-failure" data-selectable>
      <span>{message()}</span>
      <Show when={target()}>
        {(to) => (
          <button class="btn sm" type="button" onClick={() => openSettings(to())}>
            {t(to() === "routing" ? "app.goDefaultModel" : "app.goProviders")}
          </button>
        )}
      </Show>
      <Show when={props.fault.code === "upstream"}>
        <Tip class="icon sm" label={t("common.copy")} onClick={() => void copyText(message())}>
          <Copy />
        </Tip>
      </Show>
    </div>
  )
}
