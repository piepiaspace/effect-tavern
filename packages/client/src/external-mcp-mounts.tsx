// Where the external MCP servers are mounted (#371): on one free chat. Draws nothing while no server is configured.
import type { ExternalMcpId, ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import { For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Switch } from "./controls.tsx"
import { countText, shownServers, withChatMount } from "./external-mcp.ts"
import { t } from "./i18n.ts"
import { Warning } from "./icons.tsx"

const Server = (props: { server: ExternalMcpServer }) => (
  <span class="flex items-center gap-2 min-w-0">
    <span class="truncate">{props.server.name}</span>
    <Show when={countText(props.server)}>{(n) => <span class="tag tabular-nums">{n()}</span>}</Show>
    <Show when={props.server.problem}>
      {(p) => <Warning class="size-[14px] shrink-0 text-warn" aria-label={t(`externalMcp.problem.${p().code}`)} />}
    </Show>
  </span>
)
const mountLabel = (server: ExternalMcpServer) => t("externalMcp.mount", { name: server.name })

export const ChatMounts = (props: {
  mounts: readonly ExternalMcpId[] | undefined
  onPick: (mounts: ExternalMcpId[] | null) => void
}) => {
  const held = read(shownServers)
  return (
    <Show when={held().length}>
      <div role="group" aria-label={t("settings.mcp")}>
        <span class="text-footnote text-ink-3">{t("settings.mcp")}</span>
        <For each={held()} keyed={(s) => s.id}>
          {(s) => (
            <div class="chat-setting">
              <Server server={s()} />
              <Switch
                label={mountLabel(s())}
                on={!!props.mounts?.includes(s().id)}
                onFlip={() => props.onPick(withChatMount(props.mounts, s().id, held()))}
              />
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}
