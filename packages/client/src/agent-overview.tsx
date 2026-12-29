// Every agent role at once: a poster each, saying what it does and the model it runs on, its own or the one it follows;
// then the decision model, which answers the roles' yes-or-no questions and is set up under its provider.
import { identify } from "@effect-tavern/provider/src/names.ts"
import { For, Show } from "solid-js"
import { AgentCrest } from "./agent-crests.tsx"
import { cardOf, followed, roleAbout, roleName, roleSteps } from "./agents.ts"
import { read } from "./bridge.ts"
import { pairLabel } from "./connections.ts"
import { ToList } from "./controls.tsx"
import { DecisionGlyph, Family } from "./family.tsx"
import { t } from "./i18n.ts"
import { Next } from "./icons.tsx"
import { agents, decision, nameTable, providers } from "./library.ts"
import { DECISION } from "./providers.tsx"
import { moveTo } from "./settings-navigation.ts"

export const AgentOverview = (props: { onBack: () => void; onPick: (id: string) => void }) => {
  const roles = read(agents)
  const list = read(providers)
  const names = read(nameTable)
  const dec = read(decision)
  return (
    <>
      <header class="detail-header">
        <ToList onBack={props.onBack} />
        <h2>{t("settings.agents")}</h2>
      </header>
      <div class="detail-scroll scroller agent-scroll">
        <div class="agent-posters">
          <For each={roles()} keyed={(r) => r.definition.id}>
            {(role) => {
              const model = () => pairLabel(list(), role().model, names().names)
              const lead = () => (role().delta.model ? undefined : followed(roles(), role()))
              return (
                <button type="button" class="agent-poster" onClick={() => props.onPick(role().definition.id)}>
                  <span class="agent-print">
                    <AgentCrest id={role().definition.id} />
                  </span>
                  <span class="agent-poster-words">
                    <span class="agent-poster-name">{roleName(role())}</span>
                    <Show when={cardOf(role())}>
                      {(card) => <span class="agent-poster-card truncate">{card()}</span>}
                    </Show>
                    <span class="agent-poster-about">{roleAbout(role())}</span>
                    <span class="agent-poster-model">
                      <Show when={model()} fallback={<span>{t("settings.unset")}</span>}>
                        {(label) => (
                          <>
                            <Family id={role().model!.model} />
                            <span class="truncate">{label()}</span>
                          </>
                        )}
                      </Show>
                    </span>
                    <Show when={roleSteps(role())}>
                      {(n) => <span class="agent-poster-steps tabular-nums">{t("agents.steps", { n: n() })}</span>}
                    </Show>
                    <Show when={lead()}>
                      {(to) => <span class="agent-poster-follow">{t("agents.follow", { role: roleName(to()) })}</span>}
                    </Show>
                  </span>
                </button>
              )
            }}
          </For>
        </div>
        <button
          type="button"
          class="agent-decision"
          aria-label={t("settings.setUpDecision")}
          onClick={() => moveTo("providers", DECISION)}
        >
          <DecisionGlyph driver={dec()?.driver ?? "google"} />
          <span class="font-semibold">{t("decision.title")}</span>
          <span class="flex-1 min-w-0 truncate text-right text-ink-2">
            {dec()?.enabled ? identify(names().names, dec()!.model).displayName : t("policy.off")}
          </span>
          <Next aria-hidden="true" />
        </button>
      </div>
    </>
  )
}
