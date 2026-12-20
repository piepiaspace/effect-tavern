import type { ChatMode as Mode } from "@effect-tavern/runtime/src/chat.ts"
import { Segment } from "./controls.tsx"
import { t } from "./i18n.ts"

export const ModePicker = (props: { mode: Mode | undefined; pick: (mode: Mode) => void }) => (
  <div class="chat-mode">
    <Segment<Mode>
      full
      label={t("chat.mode.label")}
      value={props.mode ?? "playground"}
      options={[
        { value: "playground", label: t("chat.mode.playground") },
        { value: "agent", label: t("chat.mode.agent") },
      ]}
      onPick={props.pick}
    />
  </div>
)
