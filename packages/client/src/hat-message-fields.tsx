// The fields of one prompt template entry, a message or a tool handshake: the same in the slot's capsule and in its modal.
import type { HatEntry } from "@effect-tavern/runtime/src/fragment.ts"
import { type JSX } from "@solidjs/web"
import { Show } from "solid-js"
import { toolNameOk } from "./connections.ts"
import { Segment, TextArea, TextInput } from "./controls.tsx"
import { t } from "./i18n.ts"

const ROLES: { value: HatEntry["role"]; label: string }[] = [
  { value: "system", label: "System" },
  { value: "user", label: "User" },
  { value: "assistant", label: "Assistant" },
  { value: "tool", label: "Tool" },
]

/** Shared message / reasoning / tool-handshake fields for both inline SlotCapsule and Modal editor. */
export const MessageFields = (props: {
  mode: "inline" | "modal"
  role: HatEntry["role"]
  reasoning: string
  reasoningOpen: boolean
  text: string
  toolName: string
  toolInput: string
  toolInputOk: boolean
  autoFocus?: boolean
  barExtra?: JSX.Element
  onReasonRef?: (el: HTMLTextAreaElement) => void
  onPickRole: (role: HatEntry["role"]) => void
  onToggleReasoning: () => void
  onReasonFocus: () => void
  onReasonInput: (v: string) => void
  onReasonChange?: (v: string) => void
  onTextInput: (v: string) => void
  onTextChange?: (v: string) => void
  onToolNameInput: (v: string) => void
  onToolNameChange?: (v: string) => void
  onToolInputInput: (v: string) => void
  onToolInputChange?: (v: string) => void
  onKeyDown?: (e: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) => void
  onInputKeyDown?: (e: KeyboardEvent & { currentTarget: HTMLInputElement }) => void
}) => {
  const inline = () => props.mode === "inline"
  const labelCls = () => (inline() ? "msg-sublabel" : "hat-field-label")

  return (
    <>
      <div
        class={
          inline()
            ? "msg-bar flex items-center flex-wrap gap-1 pt-2 pr-2 pb-1 pl-3"
            : "flex items-center justify-between flex-wrap gap-2 pt-3 pb-2 hat-modal-row"
        }
      >
        <Segment
          small={inline()}
          label={t("settings.role")}
          value={props.role}
          options={ROLES}
          onPick={props.onPickRole}
        />
        <Show when={props.role === "assistant" || props.role === "tool"}>
          <button
            type="button"
            class={["btn", "ghost", "sm", inline() ? "msg-reason-btn" : "hat-reason-btn"]}
            aria-pressed={props.reasoningOpen ? "true" : "false"}
            onClick={() => props.onToggleReasoning()}
          >
            {t("settings.reasoning")}
          </button>
        </Show>
        {props.barExtra}
      </div>
      <Show when={props.reasoningOpen}>
        <div class={["flex", "flex-col", !inline() && "hat-modal-row gap-1 py-2 bg-alpha-1"]}>
          <span class={inline() ? "msg-sublabel pt-2 px-3" : "hat-field-label"}>{t("settings.reasoning")}</span>
          <TextArea
            bare
            fit={inline()}
            ref={(el) => props.onReasonRef?.(el)}
            class={inline() ? "msg-text min-h-[2.6rem]" : "hat-modal-subtext"}
            rows={inline() ? "2" : "3"}
            aria-label={t("settings.reasoning")}
            value={props.reasoning}
            onFocus={() => props.onReasonFocus()}
            onKeyDown={(e) => props.onKeyDown?.(e)}
            onInput={(e) => props.onReasonInput(e.currentTarget.value)}
            onChange={(e) => props.onReasonChange?.(e.currentTarget.value)}
          />
        </div>
      </Show>
      <Show
        when={props.role === "tool"}
        fallback={
          <TextArea
            bare
            fit={inline()}
            ref={(el) => {
              if (!inline() && props.autoFocus) requestAnimationFrame(() => el.focus())
            }}
            class={inline() ? "msg-text" : "well-full hat-modal-text min-h-40"}
            rows={inline() ? "2" : "7"}
            aria-label={t("settings.messageLabel")}
            value={props.text}
            onKeyDown={(e) => props.onKeyDown?.(e)}
            onInput={(e) => props.onTextInput(e.currentTarget.value)}
            onChange={(e) => props.onTextChange?.(e.currentTarget.value)}
          />
        }
      >
        <div class={{ "flex flex-col": true, "flex-1 min-h-0": !inline() }}>
          <div class={inline() ? "msg-tool-row" : "hat-tool-grid"}>
            <label class="flex flex-col gap-1 min-w-0">
              <span class={labelCls()}>
                {t("settings.toolName")}
                <Show when={!toolNameOk(props.toolName)}>
                  <span class="hat-json-warn text-warn font-medium text-caption" role="alert">
                    {t("settings.hatToolNameBad")}
                  </span>
                </Show>
              </span>
              <TextInput
                class={{ "hat-tool-input": true, invalid: !toolNameOk(props.toolName) }}
                aria-invalid={toolNameOk(props.toolName) ? undefined : "true"}
                placeholder="read_file"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                aria-label={t("settings.toolName")}
                value={props.toolName}
                ref={(el) => {
                  if (!inline()) requestAnimationFrame(() => el.focus())
                }}
                onKeyDown={(e) => (props.onInputKeyDown ? props.onInputKeyDown(e) : props.onKeyDown?.(e as never))}
                onInput={(e) => props.onToolNameInput(e.currentTarget.value)}
                onChange={(e) => props.onToolNameChange?.(e.currentTarget.value)}
              />
            </label>
            <label class={inline() ? "flex flex-col gap-1 min-w-0 flex-1" : "flex flex-col gap-1 min-w-0"}>
              <span class={labelCls()}>
                {t("settings.toolInput")}
                <Show when={!props.toolInputOk}>
                  <span class="hat-json-warn text-warn font-medium text-caption">{t("settings.invalidToolJson")}</span>
                </Show>
              </span>
              <TextArea
                fit
                class={{ "hat-tool-input": true, invalid: !props.toolInputOk }}
                rows="1"
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
                aria-label={t("settings.toolInput")}
                value={props.toolInput}
                onKeyDown={(e) => props.onKeyDown?.(e)}
                onInput={(e) => props.onToolInputInput(e.currentTarget.value)}
                onChange={(e) => props.onToolInputChange?.(e.currentTarget.value)}
              />
            </label>
          </div>
          <label class={["flex", "flex-col", !inline() && "gap-1 min-w-0 flex-1 min-h-0 pt-2"]}>
            <span class={inline() ? "msg-sublabel pt-2 px-3" : "hat-field-label hat-modal-row"}>
              {t("settings.toolResult")}
            </span>
            <TextArea
              bare
              fit={inline()}
              class={inline() ? "msg-text min-h-[2.6rem]" : "well-full hat-modal-text min-h-28 pt-2"}
              rows={inline() ? "2" : "5"}
              aria-label={t("settings.toolResult")}
              value={props.text}
              onKeyDown={(e) => props.onKeyDown?.(e)}
              onInput={(e) => props.onTextInput(e.currentTarget.value)}
              onChange={(e) => props.onTextChange?.(e.currentTarget.value)}
            />
          </label>
        </div>
      </Show>
    </>
  )
}
