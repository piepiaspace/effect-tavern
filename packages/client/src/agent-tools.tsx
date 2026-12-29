// The tools a role may be given: the harness's own, a pack a kind of work, and the MCP servers' (agent-mcp.tsx). The page
// says which are on and how many; they are set in a dialog.
import type { CapabilityPack, ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { For, Show } from "solid-js"
import { DrillCard, Held, MutedCard } from "./agent-cards.tsx"
import { AgentMcp } from "./agent-mcp.tsx"
import { saveRole } from "./agent-wire.ts"
import { builtinPacks, facesOf, isBuiltin, packOn, packSteps, PACKS, withPack } from "./agents.ts"
import { read } from "./bridge.ts"
import { dialogHandle, Modal, Switch } from "./controls.tsx"
import { shownServers } from "./external-mcp.ts"
import { type Key, t } from "./i18n.ts"
import { Warning } from "./icons.tsx"

const KINDS: Record<Exclude<CapabilityPack, "external">, Key> = {
  lore: "agents.kind.lore",
  history: "agents.kind.history",
  notes: "agents.kind.notes",
  state: "agents.kind.state",
  validate: "agents.kind.validate",
  sandbox: "agents.kind.sandbox",
  decide: "agents.kind.decide",
  catalog: "agents.kind.catalog",
  ask: "agents.kind.ask",
}

const packName = (r: ResolvedAgent, p: { readonly id: string; readonly label: string }) =>
  isBuiltin(r) && Object.hasOwn(PACKS, p.id) ? t(PACKS[p.id]) : p.label

export const AgentTools = (props: { role: ResolvedAgent }) => {
  const servers = read(shownServers)
  const packs = () => builtinPacks(props.role)
  const on = () => packs().filter((p) => packOn(props.role, p))
  const granted = () => props.role.externalMcp.reduce((n, m) => n + m.tools.length, 0)
  /** The servers it was given a tool of. */
  const from = () => servers().filter((s) => props.role.externalMcp.some((m) => m.serverId === s.id && m.tools.length))
  const builtin = dialogHandle()
  const outside = dialogHandle()
  return (
    <>
      <div class="agent-pair" role="group" aria-label={t("agents.tools")}>
        <Show when={packs().length} fallback={<MutedCard label={t("agents.builtinTools")} />}>
          <DrillCard
            label={t("agents.builtinTools")}
            aside={on().length || undefined}
            onOpen={() => void builtin.open()}
          >
            <Held list={on().map((p) => ({ id: p.id, name: packName(props.role, p) }))} none={t("agents.noneOn")} />
          </DrillCard>
        </Show>
        <Show when={facesOf(props.role).external} fallback={<MutedCard label={t("agents.external")} />}>
          <DrillCard
            label={t("agents.external")}
            aside={
              <>
                <Show when={servers().find((s) => s.problem)?.problem}>
                  {(p) => <Warning class="text-warn" aria-label={t(`externalMcp.problem.${p().code}`)} />}
                </Show>
                {granted() || undefined}
              </>
            }
            onOpen={() => void outside.open()}
          >
            <Held list={from()} none={t("agents.noneGranted")} />
          </DrillCard>
        </Show>
      </div>
      <Modal title={t("agents.builtinTools")} controller={builtin}>
        <Packs role={props.role} />
      </Modal>
      <Modal title={t("agents.external")} controller={outside}>
        <AgentMcp role={props.role} leave={() => outside.close()} />
      </Modal>
    </>
  )
}

const Packs = (props: { role: ResolvedAgent }) => (
  <div class="modal-body agent-dialog">
    <div class="general-group">
      <For each={builtinPacks(props.role)} keyed={(p) => p.id}>
        {(pack) => {
          const label = () => packName(props.role, pack())
          const on = () => packOn(props.role, pack())
          return (
            <div class="general-pref-row agent-pack">
              <div class="agent-line">
                <span class="agent-name">{label()}</span>
                <Show when={pack().enabled !== "required"} fallback={<span class="tag">{t("agents.required")}</span>}>
                  <Switch
                    label={label()}
                    on={on()}
                    onFlip={() => void saveRole(props.role.definition.id, withPack(pack(), !on()))}
                  />
                </Show>
              </div>
              <ul class="agent-kinds">
                <For each={pack().capabilities.flatMap(({ kind }) => (kind === "external" ? [] : [kind]))}>
                  {(kind) => <li class="tag">{t(KINDS[kind])}</li>}
                </For>
                <Show when={packSteps(props.role, pack())}>
                  {(n) => <li class="agent-steps">{t("agents.steps", { n: n() })}</li>}
                </Show>
              </ul>
            </div>
          )
        }}
      </For>
    </div>
  </div>
)
