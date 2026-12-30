// A target's value checked as its kind before it is written (writes.ts): decoded and encoded again, its references
// standing, a card through the shelf's gate. Browser-safe.
import { Effect, Option, Schema } from "effect"
import { AgentDelta } from "../agents/definition.ts"
import { validateCard } from "../author.ts"
import { CodeSandbox } from "../capabilities/env.ts"
import { Hat, hatToolProblem } from "../fragment.ts"
import { decodeStoredLayer } from "../layer.ts"
import { Name } from "../names.ts"
import { sameValue } from "../same.ts"
import { normalizedAsset } from "../storage.ts"
import type { TargetRef } from "./receipt.ts"
import { ProviderFace } from "./provider-face.ts"
import type { WritePorts } from "./writes.ts"

const decodeWith =
  <S extends Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown> & Schema.ConstraintEncoder<unknown>>(
    schema: S,
  ) =>
  (value: Schema.Json): Schema.Json =>
    Schema.encodeSync(schema)(Schema.decodeUnknownSync(schema, { onExcessProperty: "error" })(value)) as Schema.Json
const decodeAgent = decodeWith(AgentDelta)
const decodeHat = decodeWith(Hat)
const decodeProvider = decodeWith(ProviderFace)
const decodePersona = decodeWith(Schema.Struct({ id: Schema.String, name: Name, text: Schema.String }))

/** `value` checked as a `target` of its kind and given back as it is to be stored (decoded and encoded again, so what
 *  is hashed is what is written): its id its own, its references standing (a role's settings all things its role and the
 *  library have, the ones only the player may change left as they were unless it is `player` who writes; a provider's models still holding agents' pairs; a hat's name no other hat's), a card
 *  through the shelf's gate. The reasons it fails, each a line. */
export const checkTarget = (ports: WritePorts, target: TargetRef, value: Schema.Json, player = false) =>
  Effect.gen(function* () {
    const problems: string[] = []
    const decoded = (f: (v: Schema.Json) => Schema.Json): Schema.Json | undefined => {
      try {
        return f(value)
      } catch (e) {
        problems.push(e instanceof Error ? e.message : String(e))
        return undefined
      }
    }
    const idOwn = (v: Schema.Json | undefined) => {
      const id = (v as { id?: unknown } | undefined)?.id
      if (v !== undefined && id !== target.id) problems.push(`its id is ${String(id)}, not ${target.id}`)
    }
    switch (target.kind) {
      case "agent": {
        const read = decoded(decodeAgent)
        if (!read) break
        const v = normalizedAsset("agent", read)
        // Compare the resulting values even for root replacements, nested pointers and undo.
        const prior = (yield* ports.targets.read(target))?.value as AgentDelta | undefined
        const next = v as AgentDelta
        if (!player && !sameValue(prior?.externalMcp, next.externalMcp))
          problems.push("only the player may change externalMcp")
        problems.push(...(yield* ports.roleProblems(target.id, next)))
        return { value: v, problems }
      }
      case "hat": {
        const v = decoded(decodeHat)
        idOwn(v)
        if (!v) break
        const hat = v as unknown as typeof Hat.Type
        const tool = hatToolProblem(hat)
        if (tool) problems.push(tool)
        const others = yield* ports.targets.list("hat")
        const name = hat.name.trim()
        if (name && others.some((o) => o.id !== target.id && (o.value as { name?: string }).name?.trim() === name))
          problems.push(`another hat is named ${hat.name}`)
        return { value: v, problems }
      }
      case "provider": {
        const v = decoded(decodeProvider)
        idOwn(v)
        if (!v) break
        const next = v as unknown as typeof ProviderFace.Type
        const listed = new Set(next.models.map((m) => m.id))
        for (const { id, value } of yield* ports.targets.list("agent")) {
          for (const [work, { model }] of Object.entries((value as AgentDelta).works ?? {}))
            if (model?.provider === target.id && !listed.has(model.model))
              problems.push(`agent ${id} runs ${work} on ${model.model}: change that before taking the model off`)
        }
        return { value: v, problems }
      }
      case "pack": {
        const v = decoded((x) => decodeStoredLayer(x) as unknown as Schema.Json)
        idOwn(v)
        return { value: v, problems }
      }
      case "persona": {
        const v = decoded(decodePersona)
        idOwn(v)
        return { value: v, problems }
      }
      case "card": {
        const sandbox = yield* Effect.serviceOption(CodeSandbox)
        const { card, diagnostics } = validateCard(
          value,
          Option.isSome(sandbox) ? { preparePure: sandbox.value.preparePure } : undefined,
        )
        for (const d of diagnostics.filter((d) => d.level === "error")) problems.push(`${d.path}: ${d.message}`)
        idOwn(card as unknown as Schema.Json | undefined)
        return { value: card as unknown as Schema.Json | undefined, problems }
      }
    }
    return { problems }
  })
