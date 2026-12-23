// What a view's author is told the protocol is (`tavern card types`, frontend/dts.ts) is what the host sends
// (frontend/protocol.ts): the declarations are typechecked against the types, so neither moves alone. Every protocol
// value is one its declaration accepts, and at every depth each side names the fields the other does: none declared
// that the protocol never sends, none sent that the view is never told of.
import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { CardId, ProductId } from "../src/ids.ts"
import { renderFrontendDts } from "../src/frontend/dts.ts"
import type { Card } from "../src/card.ts"

const card: Card = {
  id: CardId.make("dts-check"),
  fiction: [],
  greetings: [],
  lore: [],
  guard: [],
  state: {
    schema: { type: "object", properties: { gold: { type: "integer" } }, required: ["gold"] },
    initial: { gold: 1 },
  },
  theaters: [{ id: ProductId.make("inner"), text: "Inner.", schema: { type: "string" } }],
  views: [{ id: ProductId.make("hud"), html: "" }],
}

const check = (protocol: string, projection: string) => `import type * as P from ${JSON.stringify(protocol)}
import type { SourceView } from ${JSON.stringify(projection)}
import type * as D from "./tavern.js"

/** \`P\` is what the host sends, \`D\` what the view is told: every P is a D, and they name the same fields. */
type Holds<P, D> = [P] extends [D] ? ([Drift<P, D>] extends [never] ? true : { drift: Drift<P, D> }) : { notAssignable: [P, D] }
type Same<X, Y> = (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false
type Keys<T> = T extends unknown ? keyof T : never
type At<T, K extends PropertyKey> = T extends unknown ? (K extends keyof T ? Exclude<T[K], null | undefined> : never) : never
type Items<T> = T extends readonly (infer E)[] ? E : never
type Objects<T> = Exclude<T, readonly unknown[] | ((...args: never) => unknown) | string | number | boolean | null | undefined>
/** The fields one side names and the other lacks, at any depth, by path: \`+\` sent and never declared, \`-\` declared and
 *  never sent. A union is read as the fields any of its members names; a field the view is told is \`unknown\` is opaque. */
type Drift<P, D, Path extends string = "", Depth extends 0[] = []> = Depth["length"] extends 12
  ? never
  : Same<P, D> extends true ? never
  : unknown extends D ? never
  : [D] extends [never] ? never
  :
      | ([Items<P>] extends [never] ? never : Drift<Items<P>, Items<D>, \`\${Path}[]\`, [...Depth, 0]>)
      | ([Objects<P>] extends [never] ? never : Fields<Objects<P>, Objects<D>, Path, [...Depth, 0]>)
type Values<T> = T extends unknown ? Exclude<T[keyof T], null | undefined> : never
/** A map keyed by any string on either side (the card's own catalog or portrait ids on the other) is read by its values. */
type Fields<P, D, Path extends string, Depth extends 0[]> = string extends Keys<P> | Keys<D>
  ? Drift<Values<P>, Values<D>, \`\${Path}.*\`, Depth>
  :
  | \`\${Path}+\${Exclude<Keys<P>, Keys<D>> & string}\`
  | \`\${Path}-\${Exclude<Keys<D>, Keys<P>> & string}\`
  | { [K in Keys<P> & Keys<D> & string]: Drift<At<P, K>, At<D, K>, \`\${Path}.\${K}\`, Depth> }[Keys<P> & Keys<D> & string]
const ok = <T extends true>(_: T) => {}

type Theaters = D.Theaters
ok<Holds<SourceView, D.SourceView>>(true)
ok<Holds<P.TurnIllustration, D.TurnIllustration>>(true)
ok<Holds<P.CommittedTurnView<Theaters>, D.CommittedTurn>>(true)
ok<Holds<P.InFlightDraftView<D.State>, D.InFlightDraft>>(true)
ok<Holds<P.HistoryDelta<Theaters>, D.HistoryDelta>>(true)
ok<Holds<P.FrontendStatus, D.FrontendSnapshot["status"]>>(true)
// an event's payload is its message (the message's own kind, the event's name again, aside; a state as the card types it)
type Sent<K extends P.HostToGuestMessage["kind"], Opaque extends string = never> = Omit<Extract<P.HostToGuestMessage, { kind: K }>, "kind" | Opaque>
ok<Holds<Sent<"state:patch", "before" | "after">, Omit<D.TavernEventMap["state:patch"], "before" | "after">>>(true)
ok<Holds<Sent<"theater:update">, D.TavernEventMap["theater:update"]>>(true)
ok<Holds<Sent<"theme:change">, D.TavernEventMap["theme:change"]>>(true)
ok<Holds<Sent<"composer:change">, D.TavernEventMap["composer:change"]>>(true)
ok<Holds<P.PreviewActResult<D.State>, Awaited<ReturnType<D.TavernClient["previewAct"]>>>>(true)
ok<Holds<P.FrontendSnapshot<D.State, Readonly<Record<string, unknown>>, Theaters>, D.FrontendSnapshot>>(true)
`

it("the declarations a view is given hold every value the protocol sends, and nothing it does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-dts-protocol-"))
  try {
    const dts = renderFrontendDts(card)
    // the declarations' own names, open to the check (a view reads them through `tavern` alone)
    const names = [...dts.matchAll(/^(?:interface|type) (\w+)/gm)].map((m) => m[1])
    writeFileSync(join(dir, "tavern.d.ts"), `${dts}\nexport type { ${names.join(", ")} };\n`)
    writeFileSync(
      join(dir, "check.ts"),
      check(
        resolve(import.meta.dirname, "../src/frontend/protocol.ts"),
        resolve(import.meta.dirname, "../src/projection.ts"),
      ),
    )
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          target: "ES2023",
          module: "nodenext",
          moduleResolution: "nodenext",
          allowImportingTsExtensions: true,
          lib: ["ES2023", "DOM"],
          types: [], // as the runtime's src is checked: no Bun or Node globals
        },
        files: ["check.ts"],
      }),
    )
    const proc = Bun.spawnSync(["bunx", "tsc", "--noEmit", "-p", join(dir, "tsconfig.json")], {
      cwd: resolve(import.meta.dirname, ".."),
      stdout: "pipe",
      stderr: "pipe",
    })
    assert.equal(proc.exitCode, 0, `${proc.stdout.toString()}\n${proc.stderr.toString()}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}, 60000)
