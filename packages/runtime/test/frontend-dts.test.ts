// What a view's author is told the protocol is (`tavern card types`, frontend/dts.ts) is what the host sends
// (frontend/protocol.ts): the declarations are typechecked against the types, so neither moves alone. Every protocol
// value is one its declaration accepts, and no declaration names a field the protocol does not carry.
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

/** \`P\` is what the host sends, \`D\` what the view is told: every P is a D, and D names no field P lacks. */
type Holds<P, D> = [P] extends [D] ? ([Exclude<keyof D, keyof P>] extends [never] ? true : { extra: Exclude<keyof D, keyof P> }) : { notAssignable: [P, D] }
const ok = <T extends true>(_: T) => {}

type Theaters = D.Theaters
ok<Holds<SourceView, D.SourceView>>(true)
ok<Holds<P.TurnIllustration, D.TurnIllustration>>(true)
ok<Holds<P.CommittedTurnView<Theaters>, D.CommittedTurn>>(true)
ok<Holds<P.InFlightDraftView, D.InFlightDraft>>(true)
ok<Holds<P.HistoryDelta<Theaters>, D.HistoryDelta>>(true)
ok<Holds<P.FrontendStatus, D.FrontendSnapshot["status"]>>(true)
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
          types: ["bun"],
          typeRoots: [resolve(import.meta.dirname, "../node_modules/@types")],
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
