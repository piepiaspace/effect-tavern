// Who writes a card's output: the role by name, the field that picks it, and the way to its settings where it has no
// model for the work.
import { agentIdOf } from "@effect-tavern/runtime/src/agents/index.ts"
import type { Card } from "@effect-tavern/runtime/src/card.ts"
import { Button } from "@ui-sdk/solid/button"
import { Show } from "solid-js"
import { BUILTIN, lacksModel, roleName, roleOf, SWEEP, WORLDKEEPER } from "./agents.ts"
import { Field, Menu, type Option } from "./controls.tsx"
import { t } from "./i18n.ts"
import { agents } from "./library.ts"
import type { ProductBindings } from "./pack.ts"
import { openSettings } from "./settings-navigation.ts"

export type ProductCard = ProductBindings & Pick<Card, "id" | "agents">
/** Whose work an output may be, by role id: the two built-in roles that write one, and the card's own companions. */
const writers = (card: ProductCard): readonly Option<string>[] => [
  ...[WORLDKEEPER, SWEEP].map((id) => ({ value: id, label: t(BUILTIN[id].name) })),
  ...(card.agents ?? [])
    .filter((agent) => agent.works["product"])
    .map((agent) => ({ value: agentIdOf(agent.id, card.id), label: agent.name })),
]
/** Who writes an output that names its writer, by name; one of a card no longer here by its ref. */
export const writerName = (ref: string, card: ProductCard | undefined): string => {
  const id = agentIdOf(ref, card?.id)
  const own = card && writers(card).find((option) => option.value === id)?.label
  const role = roleOf(agents(), id)
  return own ?? (role ? roleName(role) : ref)
}
/** A role as the card names it: its own companion by the local name, the one every output has by default by none. */
const writerRef = (card: ProductCard, id: string): string | undefined =>
  id === WORLDKEEPER ? undefined : (card.agents?.find((agent) => agentIdOf(agent.id, card.id) === id)?.id ?? id)

export const WriterField = (props: {
  card: ProductCard
  /** As the card names it; none for the role every output has by default. */
  writer: string | undefined
  /** The output cannot be kept as it stands. */
  disabled: boolean
  onPick: (ref: string | undefined) => void
  /** Keeps the output before the settings open; false when it was not kept. */
  onLeave: () => Promise<boolean>
}) => {
  const id = () => agentIdOf(props.writer ?? WORLDKEEPER, props.card.id)
  const setUp = async () => {
    const agent = id()
    if (await props.onLeave()) openSettings("agents", agent, "product")
  }
  return (
    <Field label={t("packs.writer")}>
      <div class="flex items-center gap-2 min-w-0">
        <div class="flex-1 min-w-0">
          <Menu
            label={t("packs.writer")}
            value={id()}
            options={writers(props.card)}
            placeholder={props.writer}
            onPick={(next) => props.onPick(writerRef(props.card, next))}
          />
        </div>
        <Show when={lacksModel(agents(), { agent: id(), work: "product" })}>
          <Button
            class="policy-notice"
            data-tone="warn"
            aria-label={`${t("packs.writer")} · ${t("policy.pickModel")}`}
            disabled={props.disabled}
            onClick={() => void setUp()}
          >
            {t("policy.pickModel")}
          </Button>
        </Show>
      </div>
    </Field>
  )
}
