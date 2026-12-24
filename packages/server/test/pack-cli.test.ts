import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run as tavern } from "../bin/tavern.ts"
import type { World } from "../src/cli/config.ts"

const runCli = async (argv: string[], cwd: string, data: string) => {
  let out = ""
  let err = ""
  const world: World = {
    env: { TAVERN_LANG: "en", TAVERN_DATA: data },
    home: cwd,
    cwd,
    out: { write: (s) => void (out += s) },
    err: { write: (s) => void (err += s) },
  }
  const code = await tavern(argv, world)
  return { code, out, err }
}

test("tavern pack check, install, list, export, use, remove and card view/test with pack", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tavern-pack-cli-"))
  const data = join(dir, "data")
  try {
    const validPack = {
      id: "noir",
      name: "Noir Style",
      entries: [
        { id: "voice", title: "Voice", text: "Keep sentences crisp.", activation: "always", tag: "perspective" },
        {
          id: "shots",
          title: "Shots",
          summary: "Camera cues",
          text: "Lead with light.",
          access: { model: false, player: true },
          activation: "on_demand",
          sections: [{ id: "rain", title: "Rain", text: "Wet asphalt reflects neon." }],
        },
      ],
    }
    const packPath = join(dir, "noir.pack.json")
    writeFileSync(packPath, JSON.stringify(validPack, null, 2))

    const badPackPath = join(dir, "bad.pack.json")
    writeFileSync(badPackPath, JSON.stringify({ id: "bad", name: "Bad", entries: [{ id: "a/b", text: "" }] }))

    // 1. pack check (valid & invalid)
    const okCheck = await runCli(["pack", "check", packPath, "--json"], dir, data)
    assert.equal(okCheck.code, 0)
    assert.equal(JSON.parse(okCheck.out).id, "noir")

    const badCheck = await runCli(["pack", "check", badPackPath, "--json"], dir, data)
    assert.equal(badCheck.code, 1)
    assert.ok(JSON.parse(badCheck.out).diagnostics.some((d: { level: string }) => d.level === "error"))

    // 2. pack install --default, list, export, remove
    const badInstall = await runCli(["pack", "install", badPackPath], dir, data)
    assert.equal(badInstall.code, 1)

    const inst = await runCli(["pack", "install", packPath, "--default", "--json"], dir, data)
    assert.equal(inst.code, 0)
    assert.deepEqual(JSON.parse(inst.out), { id: "noir", installed: true, default: true })

    const listed = await runCli(["pack", "list", "--json"], dir, data)
    assert.equal(listed.code, 0)
    const packs = JSON.parse(listed.out) as { id: string; default?: true }[]
    assert.ok(packs.some((p) => p.id === "noir" && p.default === true))

    const exportedPath = join(dir, "out.yaml")
    const exp = await runCli(["pack", "export", "noir", "-o", exportedPath], dir, data)
    assert.equal(exp.code, 0)
    assert.ok(readFileSync(exportedPath, "utf8").includes("Noir Style"))

    // 3. card install + pack use (bind, none, revert, and typed CLI error codes)
    const cardPath = join(dir, "dock.yaml")
    writeFileSync(
      cardPath,
      `
id: dock
title: Dock
persona:
  text: Traveler
fiction:
  - id: setting
    text: Rain on the pier.
greetings:
  - text: The fog lifts.
lore: []
guard:
  - Never control the player.
views:
  - id: hud
    residency: latest
    html: "<div>OK</div>"
`,
    )
    const cardInst = await runCli(["card", "install", cardPath], dir, data)
    assert.equal(cardInst.code, 0)

    const made = await runCli(["story", "new", "dock", "--json"], dir, data)
    const { id } = JSON.parse(made.out) as { id: number }
    const bind = await runCli(["story", "pack", String(id), "noir", "--json"], dir, data)
    assert.equal(bind.code, 0)
    assert.deepEqual(JSON.parse(bind.out), { id, pack: "noir" })

    const shown = await runCli(["story", "pack", String(id), "--json"], dir, data)
    assert.deepEqual(JSON.parse(shown.out), { id, pack: "noir" })

    const unbind = await runCli(["story", "pack", String(id), "--none", "--json"], dir, data)
    assert.equal(unbind.code, 0)
    assert.deepEqual(JSON.parse(unbind.out), { id, pack: null })

    const missingExport = await runCli(["pack", "export", "nope", "--json"], dir, data)
    assert.equal(missingExport.code, 1)
    assert.equal(JSON.parse(missingExport.err).error.code, "not-found")

    const useConflict = await runCli(["story", "pack", String(id), "noir", "--none", "--json"], dir, data)
    assert.equal(useConflict.code, 1)
    assert.equal(JSON.parse(useConflict.err).error.code, "rejected")

    const rem = await runCli(["pack", "remove", "noir", "--json"], dir, data)
    assert.equal(rem.code, 0)
    assert.deepEqual(JSON.parse(rem.out), { id: "noir", removed: true })

    // 4. card view with --pack, --plain, excess property rejection, --stage polish, --input/--note
    const typoPackPath = join(dir, "typo.pack.json")
    writeFileSync(typoPackPath, JSON.stringify({ id: "typo", name: "Typo", entrys: [] }))
    const typoView = await runCli(["card", "view", cardPath, "--pack", typoPackPath], dir, data)
    assert.equal(typoView.code, 1)
    const viewed = await runCli(
      ["card", "view", cardPath, "--pack", packPath, "--stage", "polish", "--prose", "Draft line.", "--json"],
      dir,
      data,
    )
    assert.equal(viewed.code, 0)
    const vJson = JSON.parse(viewed.out) as { text: string; omitted: unknown[]; holes: string[] }
    assert.ok(vJson.text.includes("Keep sentences crisp."))
    assert.ok(vJson.text.includes("Draft line."))
    assert.match(vJson.text, /polish document: none/)
    assert.ok(Array.isArray(vJson.omitted))
    assert.ok(Array.isArray(vJson.holes))

    const conflict = await runCli(["card", "view", cardPath, "--pack", packPath, "--plain"], dir, data)
    assert.equal(conflict.code, 1)

    // 5. card test with scenario.yaml pack + expect.delivered
    const scenarioPath = join(dir, "dock.scenario.yaml")
    writeFileSync(
      scenarioPath,
      `
pack: noir.pack.json
steps:
  - text: Look at rain shot
    invoke: ["pack:noir/shots"]
    replies:
      lookup:
        - read: ["pack:noir/shots#rain"]
      narrate:
        - "Neon reflects in the puddles."
    expect:
      delivered: ["pack:noir/shots", "pack:noir/shots#rain"]
      proseStatus: generated
`,
    )
    const tested = await runCli(["card", "test", cardPath, scenarioPath], dir, data)
    assert.equal(tested.code, 0, tested.err)
    assert.ok(tested.out.includes("PASS 1 step(s)"))

    // 6. card view --views --scenario uses the same scenario pack loader
    const viewsPreview = await runCli(["card", "view", cardPath, "--views", "--scenario", scenarioPath], dir, data)
    assert.equal(viewsPreview.code, 0, viewsPreview.err)
    assert.ok(viewsPreview.out.includes("hud"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
