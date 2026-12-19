// A state whose fields card.logic owns inside containers no one marked, each owned field required with a default: a
// nullable boss, a list of enemies, a map of counters, a union of forms (state-authority.ts).
export const owned = (dflt?: number) => ({
  type: "integer",
  "x-authority": "logic",
  ...(dflt !== undefined && { default: dflt }),
})
export const obj = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
})
export const schema = {
  type: "object",
  properties: {
    boss: { anyOf: [obj({ name: { type: "string" }, hp: owned(100) }, ["name", "hp"]), { type: "null" }] },
    enemies: { type: "array", items: obj({ name: { type: "string" }, hp: owned(10) }, ["name", "hp"]) },
    counters: { type: "object", additionalProperties: owned(0) },
    form: {
      oneOf: [
        obj({ kind: { const: "wolf" }, fangs: owned(2) }, ["kind", "fangs"]),
        obj({ kind: { const: "man" }, mood: { type: "string" } }, ["kind"]),
      ],
    },
    note: { type: "string" },
  },
  required: ["boss", "enemies", "counters", "form", "note"],
}
export const initial = { boss: null, enemies: [], counters: {}, form: { kind: "man" }, note: "" }
