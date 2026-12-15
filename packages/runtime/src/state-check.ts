import { Arbitrary, Effect, JsonPatch, Schema } from "effect"
import { canonicalJson } from "./canonical-json.ts"
import { holds, type Cond } from "./cond.ts"
import type { Json, Policy } from "./sandbox/policy.ts"
import { applyPatch, fieldMeta, pointerToTokens, StateError, tokensToPointer, type CompiledState } from "./state.ts"

// ───────── Tier 2 Card Logic (Pure Synchronous QuickJS WASM) ─────────

export interface PureInvoker {
  (fnName: string, args: readonly Json[], policy?: Policy): Json
  readonly exports?: ReadonlySet<string>
}

export interface LogicActResult {
  readonly state: Schema.Json
  readonly events?: readonly string[]
}

export interface CompiledLogic {
  readonly source: string
  readonly hasNormalize: boolean
  readonly hasDerive: boolean
  readonly hasAct: boolean
  readonly normalize: (next: Schema.Json, prev: Schema.Json, seed?: number) => Schema.Json
  readonly derive: (state: Schema.Json, seed?: number) => Readonly<Record<string, Schema.Json>>
  readonly act: (
    state: Schema.Json,
    action: { readonly type: string; readonly payload?: Schema.Json },
    seed?: number,
  ) => LogicActResult
}

export const compileCardLogic = (source: string, preparePure: (src: string) => PureInvoker): CompiledLogic => {
  const invoke = preparePure(source)
  const hasNormalize = invoke.exports?.has("normalize") ?? false
  const hasDerive = invoke.exports?.has("derive") ?? false
  const hasAct = invoke.exports?.has("act") ?? false
  return {
    source,
    hasNormalize,
    hasDerive,
    hasAct,
    normalize: (next, prev, seed) => {
      if (!hasNormalize) return next
      return invoke("normalize", [next, prev], seed !== undefined ? { seed } : undefined)
    },
    derive: (state, seed) => {
      if (!hasDerive) return {}
      const out = invoke("derive", [state], seed !== undefined ? { seed } : undefined)
      if (!out || typeof out !== "object" || Array.isArray(out)) {
        throw new StateError({ message: "card.logic.derive must return a plain JSON object" })
      }
      return out as Record<string, Schema.Json>
    },
    act: (state, action, seed) => {
      if (!hasAct) throw new StateError({ message: "card.logic.act is not declared" })
      const out = invoke("act", [state, action], seed !== undefined ? { seed } : undefined)
      if (out && typeof out === "object" && !Array.isArray(out) && "state" in out) {
        const rec = out as Record<string, Schema.Json>
        const rawEvents = rec.events
        const events =
          Array.isArray(rawEvents) && rawEvents.every((e): e is string => typeof e === "string") ? rawEvents : undefined
        return { state: rec.state, ...(events?.length ? { events } : {}) }
      }
      return { state: out }
    },
  }
}

export const computeLogicAct = (
  logic: CompiledLogic,
  compiledState: CompiledState,
  currentState: Schema.Json,
  turn: { readonly events: readonly string[]; readonly actSeq?: number },
  nodeId: number,
  action: { readonly type: string; readonly payload?: Schema.Json },
  over?: Cond,
): {
  readonly patches: JsonPatch.JsonPatch
  readonly events: readonly string[]
  readonly actSeq: number
  readonly overNow: boolean
} => {
  const actSeq = (turn.actSeq ?? 0) + 1
  const seed = (((nodeId + 1) * 2654435761) ^ (actSeq * 1013904223)) >>> 0
  const result = logic.act(currentState, action, seed)
  const patches = compiledState.bakePatch(currentState, result.state, (next, prev) => logic.normalize(next, prev, seed))
  const events = result.events?.length ? [...turn.events, ...result.events] : turn.events
  const nextState = applyPatch(currentState, patches)
  const nextDerived = logic.hasDerive ? logic.derive(nextState, seed) : {}
  const overNow =
    over !== undefined &&
    holds(over, { state: nextState, derived: nextDerived, meta: fieldMeta(compiledState, nextState) }, events)
  return { patches, events, actSeq, overNow }
}

export const validateSetFieldPatches = (
  compiledState: CompiledState,
  currentState: Schema.Json,
  patches: readonly JsonPatch.JsonPatchOperation[],
): void => {
  for (const op of patches) {
    const targetPath = op.path.endsWith("/-") ? op.path.slice(0, -2) + "/0" : op.path
    const node = compiledState.resolvePointer(targetPath)
    if (!node) throw new StateError({ message: `${op.path}: unknown state path` })
    if (op.op === "remove" && !node.optional)
      throw new StateError({ message: `${op.path}: cannot remove required state field` })
    if ((op.op === "add" || op.op === "replace") && node.validate) node.validate(op.value)
  }
  compiledState.validate(applyPatch(currentState, patches))
}

// ───────── Static Compiler Diagnostics (Cond & JsonPatch vs CompiledState) ─────────

export interface StateDiagnostic {
  readonly rule: "state-path" | "state-type" | "state-band" | "state-patch"
  readonly level: "error" | "warn"
  readonly path: string
  readonly message: string
  readonly hint?: string
}

export interface CondLeaf {
  readonly path?: string
  readonly is?: string | number | boolean | null
  readonly op?: "lt" | "lte" | "gt" | "gte"
  readonly value?: number
  readonly band?: string | readonly string[]
  readonly event?: string
  readonly all?: readonly CondLeaf[]
  readonly any?: readonly CondLeaf[]
  readonly not?: CondLeaf
}

const walkCondLeaves = (c: CondLeaf): CondLeaf[] =>
  c.all ? c.all.flatMap(walkCondLeaves) : c.any ? c.any.flatMap(walkCondLeaves) : c.not ? walkCondLeaves(c.not) : [c]

export interface CheckCondOptions {
  readonly derivedKeys?: ReadonlySet<string>
  readonly loreIds?: ReadonlySet<string>
}

export const checkCondAgainstState = (
  cond: CondLeaf,
  compiled: CompiledState,
  at: string,
  options: CheckCondOptions = {},
): readonly StateDiagnostic[] => {
  const diagnostics: StateDiagnostic[] = []
  for (const leaf of walkCondLeaves(cond)) {
    if (leaf.event !== undefined || leaf.path === undefined) continue
    const tokens = pointerToTokens(leaf.path)
    const head = tokens[0]
    if (head === "lore") {
      if (options.loreIds) {
        const key = tokens.slice(1).join(".")
        const dot = key.lastIndexOf(".")
        const id = dot < 0 ? "" : key.slice(0, dot)
        const counter = dot < 0 ? "" : key.slice(dot + 1)
        if (!options.loreIds.has(id) || !["since", "shown", "floor"].includes(counter)) {
          diagnostics.push({
            rule: "state-path",
            level: "error",
            path: at,
            message: `${leaf.path}: not a counter of a declared lore entry`,
            hint: "read lore.<id>.since, .shown or .floor of an entry the card has",
          })
        }
      }
      continue
    }
    if (head === "meta") {
      const rest = tokens.slice(1)
      const pointer = tokensToPointer(rest.slice(0, -1))
      const key = rest.at(-1) ?? ""
      const node = compiled.resolvePointer(pointer)
      const keys = !node
        ? []
        : [
            "label",
            ...(node.min !== undefined ? ["min"] : []),
            ...(node.max !== undefined ? ["max"] : []),
            ...(node.min !== undefined && node.max !== undefined ? ["ratio"] : []),
            ...(node.annotations.bands ? ["band", "bandLabel"] : []),
          ]
      if (!keys.includes(key)) {
        const dotted = pointerToTokens(pointer).join(".")
        diagnostics.push({
          rule: "state-path",
          level: "error",
          path: at,
          message: `${leaf.path}: ${node ? `${dotted} has no metadata ${key}` : `${dotted} is not a field of card.state`}`,
          hint: node ? `its metadata: ${keys.join(", ")}` : "fix the spelling, or declare the field",
        })
      }
      continue
    }
    if (head === "derived") {
      if (options.derivedKeys && tokens.length >= 2 && !options.derivedKeys.has(tokens[1])) {
        diagnostics.push({
          rule: "state-path",
          level: "warn",
          path: at,
          message: `derived key "${tokens[1]}" was not present in card.logic.derive(initial)`,
        })
      }
      continue
    }
    const statePath = head === "state" ? tokensToPointer(tokens.slice(1)) : leaf.path
    const node = compiled.resolvePointer(statePath)
    if (!node) {
      const known = compiled.listFields().map((f) => f.pointer)
      diagnostics.push({
        rule: "state-path",
        level: "error",
        path: at,
        message: `unknown state path "${leaf.path}"`,
        ...(known.length ? { hint: `available paths: ${known.slice(0, 8).join(", ")}` } : {}),
      })
      continue
    }
    if (leaf.op !== undefined) {
      if (node.kind !== "number" && node.kind !== "integer") {
        diagnostics.push({
          rule: "state-type",
          level: "error",
          path: at,
          message: `numeric comparison "${leaf.op}" on "${node.pointer}" requires number/integer, got ${node.kind}`,
        })
      }
    } else if (leaf.band !== undefined) {
      const bands = node.annotations.bands
      if (!bands?.length) {
        diagnostics.push({
          rule: "state-band",
          level: "error",
          path: at,
          message: `"${node.pointer}" has no x-bands declaration`,
        })
      } else {
        const wanted = typeof leaf.band === "string" ? [leaf.band] : leaf.band
        const validIds = new Set(bands.map((b) => b.id))
        for (const id of wanted) {
          if (!validIds.has(id)) {
            diagnostics.push({
              rule: "state-band",
              level: "error",
              path: at,
              message: `unknown band "${id}" on "${node.pointer}" (expected one of: ${[...validIds].join(", ")})`,
            })
          }
        }
      }
    } else if (leaf.is !== undefined) {
      if (leaf.is === null) {
        if (!node.nullable && node.kind !== "null") {
          diagnostics.push({
            rule: "state-type",
            level: "error",
            path: at,
            message: `"${node.pointer}" is not nullable`,
          })
        }
      } else if (node.enumValues && !node.enumValues.includes(leaf.is)) {
        diagnostics.push({
          rule: "state-type",
          level: "error",
          path: at,
          message: `value ${JSON.stringify(leaf.is)} is not in enum for "${node.pointer}" (${node.enumValues.map((v) => JSON.stringify(v)).join(", ")})`,
        })
      } else if (node.validate) {
        try {
          node.validate(leaf.is)
        } catch (cause) {
          diagnostics.push({
            rule: "state-type",
            level: "error",
            path: at,
            message: `value ${JSON.stringify(leaf.is)} is invalid for "${node.pointer}": ${cause instanceof Error ? cause.message : String(cause)}`,
          })
        }
      }
    }
  }
  return diagnostics
}

export const checkPatchAgainstState = (
  patch: readonly JsonPatch.JsonPatchOperation[],
  compiled: CompiledState,
  at: string,
): readonly StateDiagnostic[] => {
  const diagnostics: StateDiagnostic[] = []
  for (let i = 0; i < patch.length; i++) {
    const op = patch[i]
    const opAt = `${at}[${i}]`
    if (!op.path.startsWith("/") && op.path !== "") {
      diagnostics.push({
        rule: "state-patch",
        level: "error",
        path: opAt,
        message: `JSON Patch path "${op.path}" must start with "/"`,
      })
      continue
    }
    const targetPath = op.path.endsWith("/-") ? op.path.slice(0, -2) + "/0" : op.path
    const node = compiled.resolvePointer(targetPath)
    if (!node) {
      diagnostics.push({
        rule: "state-path",
        level: "error",
        path: opAt,
        message: `patch target "${op.path}" does not match card.state.schema`,
      })
      continue
    }
    if ((op.op === "add" || op.op === "replace") && node.validate) {
      try {
        node.validate(op.value)
      } catch (cause) {
        diagnostics.push({
          rule: "state-type",
          level: "error",
          path: opAt,
          message: `patch value at "${op.path}" failed schema check: ${cause instanceof Error ? cause.message : String(cause)}`,
        })
      }
    }
  }
  if (!diagnostics.length && patch.length) {
    try {
      const next = applyPatch(compiled.initial, patch)
      compiled.validate(next)
    } catch (cause) {
      diagnostics.push({
        rule: "state-patch",
        level: "error",
        path: at,
        message: `applying patch to initial state failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
    }
  }
  return diagnostics
}

// ───────── Effect Arbitrary Property Testing for card.logic ─────────

export interface LogicCheckIssue {
  readonly fn: "normalize" | "derive"
  readonly kind: "error" | "schema" | "nondeterministic" | "non-idempotent"
  readonly message: string
  readonly sample: Schema.Json
}

export interface LogicCheckResult {
  readonly samples: number
  readonly issues: readonly LogicCheckIssue[]
}

export const checkCardLogicEffect = (
  compiled: CompiledState,
  logic: CompiledLogic,
  options: { readonly count?: number; readonly seed?: number } = {},
): Effect.Effect<LogicCheckResult, StateError> =>
  Effect.gen(function* () {
    const count = options.count ?? 12
    const seed = options.seed ?? 42
    const arb = Arbitrary.schema(compiled.codec as Schema.Codec<Schema.Json>)
    const generated = yield* Arbitrary.sampleEffect(arb, { count, seed }).pipe(
      Effect.mapError(
        (cause) =>
          new StateError({
            message: `failed to sample states from card.state.schema: ${cause._tag}`,
          }),
      ),
    )
    const samples: Schema.Json[] = [compiled.initial, ...generated]
    const issues: LogicCheckIssue[] = []

    for (const sample of samples) {
      if (logic.hasNormalize) {
        try {
          const r1 = logic.normalize(sample, sample, seed)
          const r2 = logic.normalize(sample, sample, seed)
          if (canonicalJson(r1) !== canonicalJson(r2)) {
            issues.push({
              fn: "normalize",
              kind: "nondeterministic",
              message: "normalize(s, s) returned different outputs for identical input",
              sample,
            })
            continue
          }
          try {
            compiled.validate(r1)
          } catch (cause) {
            issues.push({
              fn: "normalize",
              kind: "schema",
              message: `normalize output failed card.state.schema validation: ${cause instanceof Error ? cause.message : String(cause)}`,
              sample,
            })
            continue
          }
          const r3 = logic.normalize(r1, sample, seed)
          if (canonicalJson(r1) !== canonicalJson(r3)) {
            issues.push({
              fn: "normalize",
              kind: "non-idempotent",
              message: "normalize is not idempotent: normalize(normalize(s, s), s) !== normalize(s, s)",
              sample,
            })
          }
        } catch (cause) {
          issues.push({
            fn: "normalize",
            kind: "error",
            message: cause instanceof Error ? cause.message : String(cause),
            sample,
          })
        }
      }

      if (logic.hasDerive) {
        try {
          const d1 = logic.derive(sample, seed)
          const d2 = logic.derive(sample, seed)
          if (canonicalJson(d1) !== canonicalJson(d2)) {
            issues.push({
              fn: "derive",
              kind: "nondeterministic",
              message: "derive(s) returned different outputs for identical input",
              sample,
            })
          }
        } catch (cause) {
          issues.push({
            fn: "derive",
            kind: "error",
            message: cause instanceof Error ? cause.message : String(cause),
            sample,
          })
        }
      }
    }

    return { samples: samples.length, issues }
  })
