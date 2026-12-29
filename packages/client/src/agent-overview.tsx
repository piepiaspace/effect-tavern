// The built-in roles at once: a poster each, saying what it does and the model it runs on.
// The head leads to the decision model, which answers the roles' yes-or-no questions and is set up under its provider. A
// card's roles are in the list beside this, under their card.
import { identify } from "@effect-tavern/provider/src/names.ts"
import { For, Show } from "solid-js"
import { AgentCrest } from "./agent-crests.tsx"
import { isBuiltin, roleAbout, roleName } from "./agents.ts"
import { read } from "./bridge.ts"
import { pairLabel } from "./connections.ts"
import { ToList } from "./controls.tsx"
import { DecisionGlyph, Family } from "./family.tsx"
import { t } from "./i18n.ts"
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
        <span class="spacer" />
        <button
          type="button"
          class="btn agent-decision"
          aria-label={t("settings.setUpDecision")}
          onClick={() => moveTo("providers", DECISION)}
        >
          <DecisionGlyph driver={dec()?.driver ?? "google"} />
          <span>{t("decision.title")}</span>
          <span class="truncate text-ink-2">
            {dec()?.enabled ? identify(names().names, dec()!.model).displayName : t("policy.off")}
          </span>
        </button>
      </header>
      <div class="detail-scroll scroller agent-scroll">
        <div class="agent-posters">
          <For each={roles().filter(isBuiltin)} keyed={(r) => r.definition.id}>
            {(role) => {
              const model = () => pairLabel(list(), role().model, names().names)
              return (
                <button type="button" class="agent-poster" onClick={() => props.onPick(role().definition.id)}>
                  <span class="agent-print">
                    <AgentCrest id={role().definition.id} />
                  </span>
                  <span class="agent-caption">
                    <span class="agent-poster-name">{roleName(role())}</span>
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
                  </span>
                </button>
              )
            }}
          </For>
        </div>
      </div>
    </>
  )
}
