// The outside tools a role may call: each MCP server's, granted one by one, so a tool the server adds later is not. A
// tool turned off for every role in Settings → MCP cannot be granted here; one granted that is off or gone can still be
// taken back.
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import type { ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/solid/collapsible"
import { createMemo, For, Show } from "solid-js"
import { withGrant } from "./agents.ts"
import { read } from "./bridge.ts"
import { Avatar, Switch } from "./controls.tsx"
import { shownServers } from "./external-mcp.ts"
import { t } from "./i18n.ts"
import { Caret, Jump, Settings, Warning } from "./icons.tsx"
import { moveTo } from "./settings-navigation.ts"
import { Tip } from "./tooltip.tsx"

type Save = (edit: ReturnType<typeof withGrant>) => void
interface Row {
  readonly name: string
  readonly title: string
  readonly state: "on" | "off" | "gone"
}

export const AgentMcp = (props: { role: ResolvedAgent; save: Save }) => {
  const servers = read(shownServers)
  return (
    <section class="agent-part">
      <h3>{t("agents.external")}</h3>
      <Show
        when={servers().length}
        fallback={
          <button type="button" class="btn sm ghost self-start" onClick={() => moveTo("mcp")}>
            <span>{t("externalMcp.add")}</span>
            <Jump aria-hidden="true" />
          </button>
        }
      >
        <For each={servers()} keyed={(s) => s.id}>
          {(s) => <Server role={props.role} server={s()} save={props.save} />}
        </For>
        <Show when={Object.hasOwn(props.role.definition.works, "lookup")}>
          <p class="agent-hint">{t("agents.externalUnasked")}</p>
        </Show>
      </Show>
    </section>
  )
}

const Server = (props: { role: ResolvedAgent; server: ExternalMcpServer; save: Save }) => {
  const granted = () => props.role.externalMcp.find((m) => m.serverId === props.server.id)?.tools ?? []
  const rows = createMemo((): Row[] => {
    const listed = props.server.listing?.tools ?? []
    return [
      ...listed.map((x) => ({
        name: x.name,
        title: x.title?.trim() || x.name,
        state: props.server.off?.includes(x.name) ? ("off" as const) : ("on" as const),
      })),
      ...granted()
        .filter((name) => !listed.some((x) => x.name === name))
        .map((name) => ({ name, title: name, state: "gone" as const })),
    ]
  })
  const open = () => rows().filter((r) => r.state === "on")
  const held = () => open().filter((r) => granted().includes(r.name)).length
  const all = () => open().length > 0 && held() === open().length
  const label = (row: Row) =>
    `${props.server.name} · ${row.title === row.name ? row.name : `${row.title} · ${row.name}`}`
  return (
    <Collapsible class="agent-server" defaultOpen={granted().length > 0}>
      <div class="agent-server-head">
        <Avatar name={props.server.name} />
        <span class="p-name">{props.server.name}</span>
        <Show when={open().length}>
          <span class="tag tabular-nums">{`${held()} / ${open().length}`}</span>
        </Show>
        <Show when={props.server.problem}>
          {(p) => <Warning class="p-mark text-warn" aria-label={t(`externalMcp.problem.${p().code}`)} />}
        </Show>
        <span class="spacer" />
        <Show when={open().length > 1}>
          <button
            type="button"
            class="btn xs"
            aria-label={`${props.server.name} · ${t(all() ? "agents.grantNone" : "agents.grantAll")}`}
            onClick={() =>
              props.save(
                withGrant(
                  props.server.id,
                  open().map((r) => r.name),
                  !all(),
                ),
              )
            }
          >
            {t(all() ? "agents.grantNone" : "agents.grantAll")}
          </button>
        </Show>
        <Tip
          class="icon sm"
          label={t("agents.openServer", { name: props.server.name })}
          onClick={() => moveTo("mcp", props.server.id)}
        >
          <Settings />
        </Tip>
        <Show when={rows().length}>
          <CollapsibleTrigger
            class="icon sm [&_svg]:transition-[rotate] [&_svg]:duration-2 [&[data-open]_svg]:rotate-180"
            aria-label={`${props.server.name} · ${t("externalMcp.toolList")}`}
          >
            <Caret trigger="none" aria-hidden="true" />
          </CollapsibleTrigger>
        </Show>
      </div>
      <CollapsiblePanel>
        <ul class="agent-grants">
          <For each={rows()} keyed={(r) => r.name}>
            {(row) => {
              const on = () => granted().includes(row().name)
              return (
                <li>
                  <span class={{ "flex-1 min-w-0 truncate": true, "text-ink-3": row().state !== "on" }}>
                    {row().title}
                  </span>
                  <Show when={row().state !== "on"}>
                    <span class="tag">{t(row().state === "off" ? "settings.disabled" : "settings.removed")}</span>
                  </Show>
                  <Switch
                    label={label(row())}
                    on={on()}
                    disabled={row().state !== "on" && !on()}
                    onFlip={() => props.save(withGrant(props.server.id, [row().name], !on()))}
                  />
                </li>
              )
            }}
          </For>
        </ul>
      </CollapsiblePanel>
    </Collapsible>
  )
}
