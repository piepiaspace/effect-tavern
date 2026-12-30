// What a role may read and use, whichever of its tasks is at work: the harness's own tools, a pack a kind of work, the MCP
// servers' (agent-mcp.tsx), and the skills it carries. A card for each the role declares says what is on and how many;
// they are set in a dialog.
import type { CapabilityPack, ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { For, Show } from "solid-js"
import { DrillCard, Held } from "./agent-cards.tsx"
import { AgentMcp } from "./agent-mcp.tsx"
import { saveRole } from "./agent-wire.ts"
import {
  builtinPacks,
  isBuiltin,
  known,
  KNOWLEDGE,
  type KnowledgeMode,
  packOn,
  packSteps,
  PACKS,
  takesExternal,
  withKnowledge,
  withPack,
  worksOf,
} from "./agents.ts"
import { read } from "./bridge.ts"
import { dialogHandle, Modal, Segment, Switch } from "./controls.tsx"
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
const MODES: readonly (readonly [KnowledgeMode, Key, Key])[] = [
  ["always", "agents.mode.always", "agents.modeTip.always"],
  ["on-demand", "agents.mode.onDemand", "agents.modeTip.onDemand"],
  ["off", "agents.mode.off", "agents.modeTip.off"],
]
/** The skills a role carries, those it always reads first. */
const carried = (r: ResolvedAgent) =>
  (["always", "on-demand"] as const).flatMap((mode) =>
    r.definition.knowledge
      .filter((k) => r.knowledge[k.id] === mode)
      .map((k) => ({ id: k.id, name: known(KNOWLEDGE, k.id) })),
  )

const packName = (r: ResolvedAgent, p: { readonly id: string; readonly label: string }) =>
  isBuiltin(r) && Object.hasOwn(PACKS, p.id) ? known(PACKS, p.id) : p.label

export const AgentTools = (props: { role: ResolvedAgent }) => {
  const servers = read(shownServers)
  const packs = () => builtinPacks(props.role)
  const on = () => packs().filter((p) => packOn(props.role, p))
  const granted = () => props.role.externalMcp.reduce((n, m) => n + m.tools.length, 0)
  /** The servers it was given a tool of. */
  const from = () => servers().filter((s) => props.role.externalMcp.some((m) => m.serverId === s.id && m.tools.length))
  const builtin = dialogHandle()
  const outside = dialogHandle()
  const skills = dialogHandle()
  const declares = () => packs().length > 0 || takesExternal(props.role) || props.role.definition.knowledge.length > 0
  return (
    <>
      <Show when={declares()}>
        <section class="agent-shared" aria-label={t("agents.permissions")}>
          <Show when={worksOf(props.role).length > 1}>
            <h3>{t("agents.allTasks")}</h3>
          </Show>
          <div class="agent-cards">
            <Show when={packs().length}>
              <DrillCard
                label={t("agents.builtinTools")}
                aside={on().length || undefined}
                onOpen={() => void builtin.open()}
              >
                <Held list={on().map((p) => ({ id: p.id, name: packName(props.role, p) }))} none={t("agents.noneOn")} />
              </DrillCard>
            </Show>
            <Show when={takesExternal(props.role)}>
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
            <Show when={props.role.definition.knowledge.length}>
              <DrillCard
                label={t("agents.part.knowledge")}
                aside={carried(props.role).length || undefined}
                onOpen={() => void skills.open()}
              >
                <Held list={carried(props.role)} none={t("agents.noneOn")} />
              </DrillCard>
            </Show>
          </div>
        </section>
      </Show>
      <Modal title={t("agents.builtinTools")} controller={builtin}>
        <Packs role={props.role} />
      </Modal>
      <Modal title={t("agents.external")} controller={outside}>
        <AgentMcp role={props.role} leave={() => outside.close()} />
      </Modal>
      <Modal title={t("agents.part.knowledge")} controller={skills}>
        <Skills role={props.role} />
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

const Skills = (props: { role: ResolvedAgent }) => (
  <div class="modal-body agent-dialog">
    <div class="general-group">
      <For each={props.role.definition.knowledge} keyed={(k) => k.id}>
        {(page) => (
          <div class="general-pref-row">
            <div class="general-pref-line">
              <span class="agent-name">{known(KNOWLEDGE, page().id)}</span>
              <Segment
                small
                label={known(KNOWLEDGE, page().id)}
                value={props.role.knowledge[page().id]}
                options={MODES.map(([value, label, tip]) => ({ value, label: t(label), tip: t(tip) }))}
                onPick={(mode) => void saveRole(props.role.definition.id, withKnowledge(page().id, mode))}
              />
            </div>
          </div>
        )}
      </For>
    </div>
  </div>
)
