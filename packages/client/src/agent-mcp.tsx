// The MCP tools a role may call: each server's, granted one by one, so a tool the server adds later is not. A tool turned
// off for every role in Settings → MCP cannot be granted here; one granted that is off or gone can still be taken back.
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import type { ExternalMcpServer } from "@effect-tavern/runtime/src/external-mcp.ts"
import { createMemo, For, Show } from "solid-js"
import { saveRole } from "./agent-wire.ts"
import { withGrant } from "./agents.ts"
import { read } from "./bridge.ts"
import { Avatar, Switch } from "./controls.tsx"
import { shownServers } from "./external-mcp.ts"
import { t } from "./i18n.ts"
import { Settings, Warning } from "./icons.tsx"
import { moveTo } from "./settings-navigation.ts"
import { Tip } from "./tooltip.tsx"

interface Row {
  readonly name: string
  readonly title: string
  readonly state: "on" | "off" | "gone"
}

/** The body of the role's MCP dialog. `leave` closes it before a link is followed out of the role: a back from there is
 *  to the role, not to a dialog over it. */
export const AgentMcp = (props: { role: ResolvedAgent; leave: () => void }) => {
  const servers = read(shownServers)
  const go = (server?: string) => (props.leave(), moveTo("mcp", server))
  return (
    <div class="modal-body agent-dialog">
      <For
        each={servers()}
        keyed={(s) => s.id}
        fallback={
          <button type="button" class="btn self-center" onClick={() => go()}>
            {t("externalMcp.add")}
          </button>
        }
      >
        {(s) => <Server role={props.role} server={s()} onOpen={() => go(s().id)} />}
      </For>
    </div>
  )
}

const Server = (props: { role: ResolvedAgent; server: ExternalMcpServer; onOpen: () => void }) => {
  const save = (tools: readonly string[], on: boolean) =>
    void saveRole(props.role.definition.id, withGrant(props.server.id, tools, on))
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
  const all = () => open().every((r) => granted().includes(r.name))
  const label = (row: Row) =>
    `${props.server.name} · ${row.title === row.name ? row.name : `${row.title} · ${row.name}`}`
  const every = () => t(all() ? "agents.grantNone" : "agents.grantAll")
  return (
    <div class="general-group" role="group" aria-label={props.server.name}>
      <div class="agent-server-head">
        <Avatar name={props.server.name} />
        <span class="p-name truncate">{props.server.name}</span>
        <Show when={props.server.problem}>
          {(p) => <Warning class="p-mark text-warn" aria-label={t(`externalMcp.problem.${p().code}`)} />}
        </Show>
        <Show when={open().length > 1}>
          <button
            type="button"
            class="btn sm"
            aria-label={`${props.server.name} · ${every()}`}
            onClick={() =>
              save(
                open().map((r) => r.name),
                !all(),
              )
            }
          >
            {every()}
          </button>
        </Show>
        <Tip class="icon sm" label={t("agents.openServer", { name: props.server.name })} onClick={() => props.onOpen()}>
          <Settings />
        </Tip>
      </div>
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
                  onFlip={() => save([row().name], !on())}
                />
              </li>
            )
          }}
        </For>
      </ul>
    </div>
  )
}
