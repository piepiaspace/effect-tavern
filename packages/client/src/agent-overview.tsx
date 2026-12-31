// The built-in roles at once: a poster each, saying what it does and what its tasks run on. The head sets one model over
// all of their tasks and leads to the decision model, which answers the roles' yes-or-no questions and is set up under
// its provider.
import { identify } from "@effect-tavern/provider/src/names.ts"
import type { ResolvedAgent } from "@effect-tavern/runtime/src/agents/index.ts"
import { For, Show } from "solid-js"
import { AgentCrest } from "./agent-crests.tsx"
import { RoleModels } from "./agent-models.tsx"
import { builtinRoles, modelsOf, roleAbout, roleAttention, roleName } from "./agents.ts"
import { read } from "./bridge.ts"
import { pairLabel } from "./connections.ts"
import { dialogHandle, ToList } from "./controls.tsx"
import { DecisionGlyph, Family } from "./family.tsx"
import { t } from "./i18n.ts"
import { Model } from "./icons.tsx"
import { agents, decision, hats, nameTable, providers } from "./library.ts"
import { DECISION, decisionPick } from "./providers.tsx"
import { moveTo, pickTask } from "./settings-navigation.ts"
import { Tip } from "./tooltip.tsx"

export const AgentOverview = (props: { onBack: () => void; onPick: (id: string) => void }) => {
  const roles = read(agents)
  const list = read(providers)
  const hatList = read(hats)
  const names = read(nameTable)
  const dec = read(decision)
  const open = (role: ResolvedAgent) => {
    const id = role.definition.id
    const target = roleAttention(list(), hatList(), role).first
    if (target) pickTask(id, target)
    props.onPick(id)
  }
  const activeDecision = () => {
    const { providers: dlist, active } = dec()
    if (!active) return undefined
    const p = dlist.find((x) => x.id === active.provider)
    return p?.enabled && p.models.includes(active.model) ? { provider: p, model: active.model } : undefined
  }
  const batch = dialogHandle()
  return (
    <>
      <header class="detail-header">
        <ToList onBack={props.onBack} />
        <h2>{t("settings.agents")}</h2>
        <span class="spacer" />
        <Tip class="icon" label={t("agents.models")} onClick={() => void batch.open()}>
          <Model />
        </Tip>
        <button
          type="button"
          class="btn agent-decision"
          aria-label={t("settings.setUpDecision")}
          onClick={() => moveTo("providers", activeDecision() ? decisionPick(activeDecision()!.provider.id) : DECISION)}
        >
          <DecisionGlyph format={activeDecision()?.provider.format} />
          <span>{t("decision.title")}</span>
          <span class="truncate text-ink-2">
            {activeDecision() ? identify(names().names, activeDecision()!.model).displayName : t("policy.off")}
          </span>
        </button>
      </header>
      <div class="detail-scroll scroller agent-scroll">
        <div class="agent-posters">
          <For each={builtinRoles(roles())} keyed={(r) => r.definition.id}>
            {(role) => {
              const runs = () => modelsOf(role())
              /** The model all its tasks run on, while they do. */
              const one = () => (runs().unset || runs().models.length > 1 ? undefined : runs().models[0])
              const several = () => {
                const { models, unset } = runs()
                if (!models.length) return t("settings.unset")
                return unset ? t("agents.unsetTasks", { n: unset }) : t("agents.severalModels", { n: models.length })
              }
              return (
                <button type="button" class="agent-poster" onClick={() => open(role())}>
                  <span class="agent-print">
                    <AgentCrest id={role().definition.id} />
                  </span>
                  <span class="agent-caption">
                    <span class="agent-poster-name">{roleName(role())}</span>
                    <span class="agent-poster-about">{roleAbout(role())}</span>
                    <span class="agent-poster-model">
                      <Show when={one()} fallback={<span>{several()}</span>}>
                        {(pair) => (
                          <>
                            <Family id={pair().model} />
                            <span class="truncate">{pairLabel(list(), pair(), names().names)}</span>
                          </>
                        )}
                      </Show>
                    </span>
                  </span>
                </button>
              )
            }}
          </For>
        </div>
      </div>
      <RoleModels roles={builtinRoles(roles())} controller={batch} />
    </>
  )
}
