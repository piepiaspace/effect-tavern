import { Effect } from "effect"
import { decodeCard, drawn, type Card } from "./card.ts"
import type { Rows } from "./layer.ts"
import { lint, schemaDiagnostics, type Diagnostic } from "./lint.ts"
import { cardLogicSource, compileState, fieldLabel, StateError, type CompiledState } from "./state.ts"
import { checkCardLogicEffect, compileCardLogic, logicExports, type PureInvoker } from "./state-check.ts"
import { fields, openings, view } from "./view.ts"

const CARD_ID = /^[\p{L}\p{N}_.-]+$/u

export const cardIdError = (id: string): string | undefined =>
  !CARD_ID.test(id) || id === "." || id === ".."
    ? "card id must contain only letters, digits, _, - and ., and cannot be . or .."
    : undefined

/** The shelf's gate: `card` decoded (every schema issue at once), its state compiled, its code checked in the sandbox
 *  over the initial state and sampled ones, and the lint. A start that does not fit the state's shape is one diagnostic
 *  and the lint still reads the rest; the code's checks, which start from it, wait until it fits. */
export const validateCard = (
  value: unknown,
  options?: { readonly preparePure?: (source: string) => PureInvoker },
): { card?: Card; diagnostics: Diagnostic[]; exports?: ReturnType<typeof logicExports> } => {
  let card: Card | undefined
  let logic: ReturnType<typeof compileCardLogic> | undefined
  const diagnostics: Diagnostic[] = []
  try {
    const idError =
      value && typeof value === "object" && "id" in value && typeof value.id === "string"
        ? cardIdError(value.id)
        : undefined
    if (idError) diagnostics.push({ rule: "schema", level: "error", path: "id", message: idError })
    card = decodeCard(value)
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
    let compiled: CompiledState
    let started = true
    try {
      compiled = compileState(card.state)
    } catch (e) {
      // the shape alone (a fault in it throws again, below); the start is the one diagnostic
      compiled = compileState(card.state, false)
      started = false
      const at = e instanceof StateError && e.path ? e.path.split("/").slice(1).join(".") : ""
      diagnostics.push({
        rule: "state-initial",
        level: "error",
        path: at ? `state.initial.${at}` : "state.initial",
        message: e instanceof Error ? e.message : String(e),
      })
    }
    let derivedKeys: ReadonlySet<string> | undefined
    if (logic && started) {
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
    diagnostics.push(
      ...lint(card, { compiled, derivedKeys, ...(logic && { logicWrites: logic.hasAct || logic.hasNormalize }) }),
    )
  } catch (e) {
    diagnostics.push(...schemaDiagnostics(e))
  }
  return { card, diagnostics, ...(logic && { exports: logicExports(logic) }) }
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
      greetings = openings(card, rows, options)
    }
  } catch (e) {
    diagnostics.push({ rule: "schema", level: "error", path: "$", message: e instanceof Error ? e.message : String(e) })
  }
  // the fields are the shape's: a start that does not fit is the gate's diagnostic, not a reason to list none
  const compiled = (() => {
    try {
      return card ? compileState(card.state, false) : undefined
    } catch {
      return undefined // the gate has said why
    }
  })()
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
    fieldLines: card && preview ? fields(card) : [],
    greetings,
    sections: preview?.sections ?? [],
    total: preview?.total ?? 0,
  }
}
