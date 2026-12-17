import { Effect } from "effect"
import { decodeCard, drawn, type Card } from "./card.ts"
import type { Rows } from "./layer.ts"
import { lint, type Diagnostic } from "./lint.ts"
import { cardLogicSource, compileState, fieldLabel } from "./state.ts"
import { checkCardLogicEffect, compileCardLogic, type PureInvoker } from "./state-check.ts"
import { fields, openings, view } from "./view.ts"

const CARD_ID = /^[\p{L}\p{N}_.-]+$/u

export const cardIdError = (id: string): string | undefined =>
  !CARD_ID.test(id) || id === "." || id === ".."
    ? "card id must contain only letters, digits, _, - and ., and cannot be . or .."
    : undefined

export const validateCard = (
  value: unknown,
  options?: { readonly preparePure?: (source: string) => PureInvoker },
): { card?: Card; diagnostics: Diagnostic[] } => {
  let card: Card | undefined
  const diagnostics: Diagnostic[] = []
  try {
    const idError =
      value && typeof value === "object" && "id" in value && typeof value.id === "string"
        ? cardIdError(value.id)
        : undefined
    if (idError) diagnostics.push({ rule: "schema", level: "error", path: "id", message: idError })
    card = decodeCard(value)
    let logic: ReturnType<typeof compileCardLogic> | undefined
    if (card.logic) {
      if (!options?.preparePure) {
        diagnostics.push({
          rule: "logic:sandbox",
          level: "error",
          path: "logic",
          message: "card.logic requires a sandbox runtime to compile and validate",
        })
      } else {
        logic = compileCardLogic(cardLogicSource(card.logic), options.preparePure)
      }
    }
    const compiled = compileState(card.state)
    let derivedKeys: ReadonlySet<string> | undefined
    if (logic) {
      if (logic.hasDerive) {
        const initDerived = logic.derive(compiled.initial)
        derivedKeys = new Set(Object.keys(initDerived))
      }
      const report = Effect.runSync(checkCardLogicEffect(compiled, logic, { count: 8, seed: 42 }))
      for (const issue of report.issues) {
        diagnostics.push({
          rule: `logic:${issue.kind}`,
          level: "error",
          path: `logic.${issue.fn}`,
          message: issue.message,
        })
      }
    }
    diagnostics.push(...lint(card, { derivedKeys, ...(logic && { logicWrites: logic.hasAct || logic.hasNormalize }) }))
  } catch (e) {
    diagnostics.push({ rule: "schema", level: "error", path: "$", message: e instanceof Error ? e.message : String(e) })
  }
  return { card, diagnostics }
}

export const checkValue = (
  value: unknown,
  rows: Rows = {},
  options?: { readonly preparePure?: (source: string) => PureInvoker },
) => {
  const diagnostics: Diagnostic[] = []
  let card: Card | undefined
  let preview: ReturnType<typeof view> | undefined
  let greetings: string[] = []
  try {
    const checked = validateCard(value, options)
    card = checked.card
    diagnostics.push(...checked.diagnostics)
    if (card && !diagnostics.some((d) => d.level === "error")) {
      preview = view(card, rows, options)
      greetings = openings(card, rows)
    }
  } catch (e) {
    diagnostics.push({ rule: "schema", level: "error", path: "$", message: e instanceof Error ? e.message : String(e) })
  }
  const compiled = card ? compileState(card.state) : undefined
  return {
    diagnostics,
    fields:
      compiled && card
        ? compiled.listFields().map((f) => ({
            path: f.pointer,
            label: fieldLabel(f),
            group: f.annotations.group,
            kind: f.kind,
            hidden: !!f.annotations.hidden,
            start: !!f.annotations.start,
            min: f.min,
            max: f.max,
            options: f.enumValues?.map(String),
            drawn: drawn(
              f,
              card.fiction.map((x) => x.when),
            ),
          }))
        : [],
    fieldLines: card ? fields(card) : [],
    greetings,
    sections: preview?.sections ?? [],
    total: preview?.total ?? 0,
  }
}
