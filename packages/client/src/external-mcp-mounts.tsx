// Where the external MCP servers are mounted (#371): on one free chat, and on a story's agent stages. Both draw nothing
// while no server is configured.
import type { ExternalMcpId, ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import { EXECUTABLE_STAGES, type PipelinePolicy, resolvePolicy } from "@effect-tavern/runtime/src/plan.ts"
import { For, Show } from "solid-js"
import { read } from "./bridge.ts"
import { Switch, Tick } from "./controls.tsx"
import { countText, mountedStages, shownServers, withChatMount, withStoryMount } from "./external-mcp.ts"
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

/** A story's mounts, and the agent stages each server's tools reach. A story with no agent stage has nowhere to use
 *  them, and draws none. */
export const StoryMounts = (props: {
  policy: PipelinePolicy | null | undefined
  baseline?: PipelinePolicy
  lookupTools?: boolean
  onPick: (next: PipelinePolicy | null) => void
}) => {
  const held = read(shownServers)
  const agents = () => {
    const { stages } = resolvePolicy({
      card: props.baseline,
      story: props.policy ?? undefined,
      lookupTools: props.lookupTools,
    })
    return EXECUTABLE_STAGES.filter((stage) => stages[stage] === "agent")
  }
  return (
    <Show when={held().length && agents().length}>
      <div class="flex flex-col gap-1" role="group" aria-label={t("settings.mcp")}>
        <span class="policy-group-label">{t("settings.mcp")}</span>
        <For each={held()} keyed={(s) => s.id}>
          {(s) => {
            const on = () => mountedStages(props.policy, s().id)
            return (
              <>
                <div class="flex items-center justify-between gap-3 min-h-control">
                  <Server server={s()} />
                  <Switch
                    label={mountLabel(s())}
                    on={!!on()}
                    onFlip={() => props.onPick(withStoryMount(props.policy, s().id, on() ? [] : "all", held()))}
                  />
                </div>
                <Show when={on()}>
                  {(stages) => (
                    <div class="flex flex-wrap gap-x-4 gap-y-1">
                      <For each={agents()} keyed={(stage) => stage}>
                        {(stage) => (
                          <Tick
                            class="inline-flex items-center gap-2 min-h-control-sm text-footnote"
                            label={`${s().name} · ${t(`policy.${stage()}`)}`}
                            on={stages().includes(stage())}
                            onFlip={() => {
                              const next = EXECUTABLE_STAGES.filter((x) => stages().includes(x) !== (x === stage()))
                              // the last of the stages it can run on left: nowhere to use it is not mounted
                              const used = agents().some((x) => next.includes(x))
                              props.onPick(withStoryMount(props.policy, s().id, used ? next : [], held()))
                            }}
                          >
                            {t(`policy.${stage()}`)}
                          </Tick>
                        )}
                      </For>
                    </div>
                  )}
                </Show>
              </>
            )
          }}
        </For>
      </div>
    </Show>
  )
}
