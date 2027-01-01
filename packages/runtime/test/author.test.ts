import { test } from "vite-plus/test"
import { CardId, PackId, ProductId } from "../src/ids.ts"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decodeCard, type Card } from "../src/card.ts"
import type { Rows } from "../src/layer.ts"
import { view } from "../src/view.ts"
import { checkCard, printCard, scaffold } from "../support/author.ts"
import { runScenario } from "../support/scenario.ts"
import { bare, full } from "./cards/index.ts"
import { runCard } from "./command.ts"

test("the card commands author, check, preview and run a card", async () => {
  const dir = mkdtempSync(join(tmpdir(), "author-"))
  const run = (...args: string[]) => runCard(args, dir)

  try {
    // Runtime-invalid theaters must become diagnostics, not escape from preview construction.
    for (const theater of [
      { id: "aside", text: "Aside", trigger: "demand", judge: "never" },
      {
        id: "pics",
        text: "Pics",
        inputPhase: "postState",
        schema: { type: "string", "x-catalog": "missing_cat" },
      },
      {
        id: "bad_options",
        text: "Options",
        surface: "composer",
        schema: { type: "string" },
      },
    ]) {
      const card = { ...decodeCard(Bun.YAML.parse(scaffold("invalid"))), theaters: [theater] }
      assert.ok(checkCard(Bun.YAML.stringify(card)).diagnostics.some((d) => d.level === "error"))
    }
    assert.equal((await run("init", "chat")).exitCode, 0)
    const original = readFileSync(join(dir, "chat.yaml"), "utf8")
    // what init writes is the author's to fill: an id and a title, no sentence of the harness's own
    const empty = { fiction: [], greetings: [], lore: [], guard: [] }
    assert.deepEqual(decodeCard(Bun.YAML.parse(original)), { id: "chat", title: "chat", ...empty })
    const unnamedPreview = await run("view", "chat.yaml", "--persona", "河边的旅人")
    assert.equal(unnamedPreview.exitCode, 0)
    assert.match(unnamedPreview.stdout, /河边的旅人/)
    assert.doesNotMatch(unnamedPreview.stdout, /<name>|^\s*你\s*$/m)
    assert.equal((await run("init", "chat")).exitCode, 1)
    assert.equal(readFileSync(join(dir, "chat.yaml"), "utf8"), original)
    assert.equal((await run("test", "chat.yaml")).exitCode, 0)
    // Top-level Card.id rule shared by card init (scaffold) and card check (validateCard).
    for (const id of ["a.b", "竹林", "竹林-2.0_b"]) {
      assert.equal((await run("init", id)).exitCode, 0, id)
      assert.equal((await run("check", `${id}.yaml`)).exitCode, 0, id)
    }
    const chatCard = decodeCard(Bun.YAML.parse(original))
    for (const id of ["a:b", ".", "..", ""]) {
      const init = await run("init", id)
      assert.equal(init.exitCode, 1, JSON.stringify(id))
      assert.match(init.stderr, /card id/i, JSON.stringify(id))
      assert.ok(!existsSync(join(dir, `${id}.yaml`)), JSON.stringify(id))
      const yaml = Bun.YAML.stringify({ ...chatCard, id })
      const checked = checkCard(yaml).diagnostics.filter((d) => d.level === "error")
      assert.ok(
        checked.some((d) => d.rule === "schema" && d.path === "id" && /card id/i.test(d.message)),
        JSON.stringify(id),
      )
      writeFileSync(join(dir, "bad-id.yaml"), yaml)
      const cliCheck = await run("check", "bad-id.yaml", "--json")
      assert.equal(cliCheck.exitCode, 1, JSON.stringify(id))
      const cliDiags = JSON.parse(cliCheck.stdout).diagnostics as {
        rule: string
        level: string
        path: string
        message: string
      }[]
      assert.ok(
        cliDiags.some(
          (d) => d.rule === "schema" && d.level === "error" && d.path === "id" && /card id/i.test(d.message),
        ),
        JSON.stringify(id),
      )
    }
    await runScenario(
      {
        ...decodeCard(Bun.YAML.parse(original)),
        theaters: [
          {
            id: ProductId.make("options"),
            surface: "composer",
            on: true,
            text: "Options.",
          },
          {
            id: ProductId.make("aside"),
            on: true,
            text: "Aside.",
          },
        ],
      },
      {
        steps: [
          {
            text: "continue",
            replies: { record: [{ aside: "arrived", options: ["A", "B"] }] },
            expect: { theaters: { aside: "arrived", options: ["A", "B"] } },
          },
        ],
      },
    )
    for (const source of [
      "foo: [",
      "id: only",
      Bun.YAML.stringify({ ...chatCard, greetings: [{ text: "G", patches: [{ op: "bad", path: "/x" }] }] }),
    ]) {
      writeFileSync(join(dir, "bad.yml"), source)
      const result = await run("check", "bad.yml", "--json")
      assert.equal(result.exitCode, 1)
      // CLI contract: YAML and schema errors are both `schema` (a YAML one says so in its message).
      const [first] = JSON.parse(result.stdout).diagnostics
      assert.equal(first.rule, "schema")
      if (source === "foo: [") assert.match(first.message, /^the file is not valid YAML: /)
    }
    assert.equal(JSON.parse((await run("check", "missing.yml", "--json")).stdout).diagnostics[0].rule, "io")
    const card: Card = {
      ...bare,
      id: CardId.make("contract"),
      state: {
        schema: {
          type: "object",
          properties: { hp: { type: "integer", minimum: 0, maximum: 2 } },
          required: ["hp"],
        },
        initial: { hp: 1 },
      },
      over: { path: "hp", is: 2 },
      lore: [
        {
          id: "secret",
          layers: ["Public.", "Secret."],
          unlock: { all: [] },
          offer: { all: [{ event: "won" }, { path: "hp", is: 2 }] },
          access: { model: true, player: true },
        },
      ],
    }
    const scenario = {
      greeting: 0,
      steps: [
        {
          text: "win",
          replies: { record: [{ state: { hp: 2 }, events: ["won"] }] },
          expect: {
            state: { hp: 2 },
            events: ["won"],
            lore: [],
            over: true,
          },
        },
      ],
    }
    assert.throws(
      () => view({ ...card, lore: card.lore.map((e) => ({ ...e, access: undefined })) }, {}, { pin: "secret" }),
      /not available/,
    )
    const result = await runScenario(card, scenario)
    assert.deepEqual(await runScenario(card, scenario), result)
    await assert.rejects(
      runScenario(card, { steps: [{ text: "continue", expect: { state: { hp: 9 } } }] }),
      /step 1: state.hp/,
    )
    await assert.rejects(
      runScenario(card, { steps: [{ text: "continue", replies: { narrate: ["one", "unused"] } }] }),
      /unused narrate/,
    )
    const v = view(card, {}, { state: { hp: "2" }, events: ["won"], pin: "secret" })
    assert.deepEqual(v.windows, ["secret→2"])
    assert.match(v.text, /<recalled_context>[\s\S]*Secret\./)
    assert.match(view(card, {}).text, /lore\.secret\.offer\.all\[0\]: false/)
    assert.match(view(card, {}).text, /current hp=1/)
    assert.throws(() => view(card, {}, { pin: "missing" }), /not available/)
    // Pack and card share an id but retain independent identities, text and access.
    const collision: Card = {
      ...card,
      lore: [
        {
          id: "p/secret",
          layers: ["CARD BODY"],
          unlock: { all: [] },
          offer: { any: [] },
          activation: "always",
        },
      ],
    }
    const rows: Rows = {
      pack: {
        id: PackId.make("p"),
        name: "P",
        entries: [
          { id: "secret", text: "PACK BODY" },
          { id: "other", text: "OTHER BODY" },
        ],
      },
    }
    const preview = view(collision, rows, { pin: "pack:p/secret" })
    // narrate reads both bodies, no ids; lookup, which reads by id, keeps them apart
    const blocks = preview.doc.flatMap((m) => (typeof m.content === "string" ? [m.content] : []))
    assert.ok(blocks.some((m) => m.includes("<standing_context>") && m.includes("CARD BODY")))
    assert.ok(
      blocks.some((m) => m.includes("<recalled_context>") && m.includes("PACK BODY") && !m.includes("CARD BODY")),
    )
    // with something left to read, the turn that invokes the pack's entry sends lookup what it already reads
    const document = JSON.stringify(view(collision, rows, { pin: "pack:p/secret", stage: "lookup" }).doc)
    assert.match(document, /<standing_context>.*CARD BODY/)
    assert.match(document, /\[pack:p\/secret revision=.*PACK BODY/)
    assert.throws(() => view(collision, rows, { pin: "card:p/secret" }), /not available/)
    const locked = {
      ...collision,
      lore: collision.lore.map((e) => ({ ...e, unlock: { any: [] }, access: { player: true, model: true } })),
    }
    assert.throws(() => view(locked, rows, { pin: "card:p/secret" }), /not available/)
    assert.doesNotMatch(JSON.stringify(view(locked, rows, { pin: "pack:p/secret" }).doc), /CARD BODY/)
    assert.match(JSON.stringify(view(collision, rows, { stage: "lookup", pin: "pack:p/secret" }).doc), /PACK BODY/)

    const when = { path: "hp", is: 2 }
    const gated: Card = {
      ...card,
      fiction: [
        { id: "conditional", text: "Fiction", when },
        { id: "plain", text: "Plain" },
      ],
      theaters: [
        {
          id: ProductId.make("options"),
          schema: { type: "array", items: { type: "string" }, maxItems: 4 },
          text: "Options",
          on: true,
          inputPhase: "postState",
          when,
        },
      ],
    }
    const gates = view(gated, {}).sections.find((s) => s.name === "gates")!.text
    for (const path of ["fiction.conditional.when", "theaters.options.when", "over"])
      assert.ok(gates.includes(`${path}: false`), path)
    assert.doesNotMatch(gates, /fiction.plain/)

    writeFileSync(join(dir, "contract.yml"), Bun.YAML.stringify(card))
    writeFileSync(join(dir, "scenario.yaml"), Bun.YAML.stringify(scenario))
    writeFileSync(join(dir, "full.yaml"), printCard(full))
    assert.equal((await run("check", "full.yaml")).exitCode, 0)
    const tested = await run("test", "contract.yml", "scenario.yaml")
    assert.equal(tested.exitCode, 0, tested.stderr.toString())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Workshop boundaries: no generated prose, sort copies bytes, mechanical hides authored text", async () => {
  const { applyCompile, applySort, mechanical, CompileOutput, SortOutput, ReviewOutput } =
    await import("../src/workshop.ts")
  const { Schema } = await import("effect")
  const { Theater } = await import("../src/theater.ts")
  const { cardPaths, selectedText } = await import("../src/paths.ts")
  const { lint } = await import("../src/lint.ts")

  const base: Card = { ...bare, fiction: [{ id: "setting", text: "设定占位。" }] }
  const candidate = applyCompile(base, wiring)
  assert.equal(candidate.fiction[0].text, base.fiction[0].text)
  assert.deepEqual(candidate.state, wiring.state)

  const decodeCompile = Schema.decodeUnknownSync(CompileOutput)
  assert.deepEqual(decodeCompile({ bindings: [], text: "injected" }), { bindings: [] })
  assert.throws(() => decodeCompile({ bindings: [], theaters: [{ id: "two words" }] }))

  // Sort copies exact author paragraphs and rejects invalid placements
  assert.equal(
    applySort(
      base,
      ["Author paragraph"],
      Schema.decodeUnknownSync(SortOutput)([{ paragraphs: [0], to: "fiction.new", text: "injected" }]),
    ).fiction.at(-1)!.text,
    "Author paragraph",
  )
  assert.throws(() =>
    Schema.decodeUnknownSync(ReviewOutput)([{ rule: "review:consistency", level: "error", path: "$", message: "x" }]),
  )
  const unsorted = structuredClone(base)
  const sorted = applySort(base, source, [
    { paragraphs: [2, 0], to: "fiction.new" },
    { paragraphs: [1], to: "lore.letter.layers[0]" },
  ])
  assert.equal(sorted.fiction.at(-1)!.text, source[0] + "\n\n" + source[2])
  assert.equal(sorted.lore[0].layers![0], source[1])
  assert.deepEqual(base, unsorted)
  for (const placements of [
    [{ paragraphs: [3], to: "fiction.new" }],
    [{ paragraphs: [0, 0], to: "fiction.new" }],
    [{ paragraphs: [0], to: "fiction.setting" }],
    [{ paragraphs: [0], to: "lore.new.layers[1]" }],
    [{ paragraphs: [0], to: "greetings[0]" }],
  ])
    assert.throws(() => applySort(base, source, placements))
  assert.equal(applySort(base, source, [{ paragraphs: [0], to: "lore.voice.text" }]).lore[0].text, source[0])

  const emptyEverywhere = {
    ...candidate,
    persona: { text: " " },
    fiction: [{ id: "new", text: "" }],
    greetings: [{ text: "" }],
    guard: [""],
    lore: [{ id: "l", layers: [""], unlock: { all: [] }, offer: { any: [] } }],
    theaters: [{ id: "custom", text: "" }],
  }
  assert.equal(
    checkCard(Bun.YAML.stringify(emptyEverywhere)).diagnostics.filter((d) => d.rule === "empty-text").length,
    5,
  )

  // Every binding family and every newly created slot stays on the mechanical side.
  const layered = {
    ...base,
    lore: [{ id: "letter", layers: ["Hook.", "Secret."], unlock: { all: [] }, offer: { any: [] } }],
  }
  const linked = applyCompile(layered, {
    bindings: [
      { to: "lore.letter.unlock[1]", when: { path: "bond", is: 2 } },
      { to: "lore.letter.offer", when: { event: "letter:open" } },
      { to: "greetings[0].patches", patches: [{ op: "replace", path: "/bond", value: 1 }] },
    ],
    slots: ["fiction.unwritten", "greetings[1]", "lore.unwritten.layers[0]"],
    theaters: [{ id: "custom" }],
  })
  assert.deepEqual(linked.lore[0].layers, layered.lore[0].layers)
  assert.deepEqual(linked.lore[0].unlock, [{ all: [] }, { path: "bond", is: 2 }])
  assert.deepEqual(linked.lore[0].offer, { event: "letter:open" })
  assert.deepEqual(linked.greetings[0].patches, [{ op: "replace", path: "/bond", value: 1 }])
  assert.equal(linked.greetings[0].text, base.greetings[0].text)
  assert.equal(linked.fiction.at(-1)!.text, "")
  assert.equal(linked.greetings[1].text, "")
  assert.equal(linked.lore[1].layers![0], "")
  assert.equal(linked.theaters![0].text, "")
  assert.throws(() => applyCompile(base, { bindings: [{ to: "fiction.missing.when", when: { all: [] } }] }))

  // Mechanical theater schema omits author-owned fields (text, label, judge)
  const full = decodeCompile({
    bindings: [],
    theaters: [
      {
        id: "memory",
        on: true,
        trigger: "turn",
        surface: "theater",
        inputPhase: "postState",
        when: { all: [] },
        schema: { type: "string" },
        text: "MODEL PROSE",
        label: "MODEL LABEL",
        judge: "MODEL JUDGE",
      },
    ],
  })
  assert.deepEqual(
    keys(full.theaters![0]),
    keys(Theater.fields).filter((k) => !["text", "label", "judge"].includes(k)),
  )

  const detailed: Card = {
    ...base,
    greetings: [{ note: "PRIVATE OPENING", patches: [] }],
    state: {
      schema: {
        type: "object",
        properties: { mode: { type: "string", enum: ["text"] } },
        required: ["mode"],
      },
      initial: { mode: "text" },
    },
    theaters: [
      {
        id: ProductId.make("memory"),
        text: "PRIVATE QUESTION",
        label: "PRIVATE THEATER",
        judge: "PRIVATE JUDGE",
        schema: { type: "string" },
      },
    ],
    catalogs: [
      {
        id: "images",
        kind: "image",
        baseUrl: "PRIVATE URL",
        items: [
          { id: "a", label: "PRIVATE ITEM LABEL", when: { path: "mode", is: "text" }, variants: ["PRIVATE FILE"] },
        ],
      },
    ],
    media: {
      illustrations: [{ theater: "memory" }],
      portraits: [{ id: "hero", catalog: "images", label: "PRIVATE PORTRAIT LABEL" }],
      gallery: ["images"],
      bgm: { theater: "memory" },
    },
    lore: [
      {
        id: "dotted.id",
        layers: ["PRIVATE LAYER"],
        sections: [{ id: "details", text: "PRIVATE SECTION" }],
        unlock: { path: "mode", is: "text" },
        offer: { any: [] },
      },
    ],
  }
  const projected = mechanical(detailed)
  assert.ok(!JSON.stringify(projected).includes("PRIVATE"))
  assert.deepEqual(projected.lore[0].unlock, { path: "mode", is: "text" })
  assert.deepEqual(projected.catalogs, [
    { id: "images", kind: "image", items: [{ id: "a", when: { path: "mode", is: "text" } }] },
  ])
  assert.deepEqual(projected.media, {
    illustrations: [{ theater: "memory" }],
    portraits: [{ id: "hero", catalog: "images" }],
    gallery: ["images"],
    bgm: { theater: "memory" },
  })
  // Views reach the author model as wiring only (#248): what each reads, never its markup, styles or labels.
  const viewing: Card = {
    ...detailed,
    theaters: [...detailed.theaters!, { id: ProductId.make("inner"), text: "PRIVATE INNER" }],
    views: [
      {
        id: ProductId.make("hud"),
        label: "PRIVATE VIEW LABEL",
        residency: "latest",
        when: { path: "mode", is: "text" },
        html: "<p>PRIVATE HTML</p>",
        css: "p { color: red; } /* PRIVATE CSS */",
      },
      { id: ProductId.make("thought"), consumes: [ProductId.make("inner")], html: "<p>PRIVATE</p>" },
    ],
  }
  const seen = mechanical(viewing)
  assert.ok(!JSON.stringify(seen).includes("PRIVATE"))
  assert.deepEqual(seen.views, [
    {
      id: "hud",
      frame: { surface: "inline", height: 240 },
      residency: "latest",
      consumes: [],
      when: { path: "mode", is: "text" },
    },
    { id: "thought", frame: { surface: "inline", height: 240 }, residency: "turn", consumes: ["inner"] },
  ])
  assert.equal("views" in projected, false)
  assert.deepEqual(applyCompile(viewing, full).views, viewing.views)
  assert.deepEqual(applySort(viewing, ["Sorted."], [{ paragraphs: [0], to: "fiction.sorted" }]).views, viewing.views)

  const revised = applyCompile(detailed, full)
  assert.equal(revised.theaters![0].text, "PRIVATE QUESTION")
  assert.equal(revised.theaters![0].label, "PRIVATE THEATER")
  assert.equal(revised.theaters![0].judge, "PRIVATE JUDGE")
  assert.deepEqual(revised.catalogs, detailed.catalogs)
  assert.deepEqual(revised.media, detailed.media)
  const sortedMedia = applySort(detailed, ["Sorted chapter."], [{ paragraphs: [0], to: "fiction.sorted" }])
  assert.deepEqual(sortedMedia.catalogs, detailed.catalogs)
  assert.deepEqual(sortedMedia.media, detailed.media)
  assert.equal(selectedText(detailed, "greetings[0]"), "PRIVATE OPENING")
  assert.equal(selectedText(detailed, "lore.dotted.id.layers[0]"), "PRIVATE LAYER")
  assert.deepEqual(
    applyCompile(detailed, decodeCompile({ bindings: [{ to: "lore.dotted.id.unlock", when: { all: [] } }] })).lore[0]
      .unlock,
    { all: [] },
  )

  // Preview addresses and catalog diagnostics are real card paths, also accepted by workshop review.
  const addresses: Card = {
    ...detailed,
    theaters: [
      {
        id: ProductId.make("memory"),
        on: false,
        text: "Q",
        schema: {
          type: "object",
          properties: { id: { type: "string", "x-catalog": "missing" } },
          required: ["id"],
        },
      },
    ],
  }
  const paths = cardPaths(addresses)
  const gates = view(detailed, {}, { lore: true })
    .sections.find((s) => s.name === "gates")!
    .text.split("\n")
  for (const line of gates) assert.ok(paths.has(line.slice(0, line.indexOf(": "))), line)
  assert.ok(gates.some((x) => x.startsWith("lore.dotted.id.unlock:")))
  const catalogError = lint(addresses).find((d) => d.rule === "unknown-catalog")!
  assert.ok(paths.has(catalogError.path))
})

const wiring = {
  state: {
    schema: {
      type: "object",
      properties: { bond: { type: "integer", minimum: 0, maximum: 10 } },
      required: ["bond"],
    },
    initial: { bond: 0 },
  },
  bindings: [{ to: "fiction.setting.when", when: { path: "bond", op: "gte" as const, value: 1 } }],
}

const source = ["  First paragraph.\nSame paragraph.  ", "第二段。", "Third."]

const keys = (o: object) => Object.keys(o).sort()

// Scenario `expect.state` & `expect.theaters`: nested partial match on state, and schema/catalog vetting on theaters.
test("Scenario `expect.state` and catalog-backed theater validation", async () => {
  const card = decodeCard({
    id: "state-and-theater",
    fiction: [{ id: "s", text: "门外。" }],
    greetings: [{ text: "开场。" }],
    state: {
      schema: {
        type: "object",
        properties: {
          boat: {
            type: "object",
            properties: {
              aboard: { type: "boolean" },
              moor: { type: "string" },
            },
            required: ["aboard", "moor"],
          },
        },
        required: ["boat"],
      },
      initial: { boat: { aboard: false, moor: "岸" } },
    },
    lore: [],
    guard: [],
    catalogs: [{ id: "faces", items: [{ id: "smile" }, { id: "frown" }] }],
    theaters: [
      { id: "aside", text: "Aside", on: true, schema: { type: "array", items: { type: "string" } } },
      {
        id: "mood",
        text: "Mood",
        inputPhase: "postState",
        on: true,
        schema: {
          type: "object",
          properties: { face: { type: "string", "x-catalog": "faces" } },
          required: ["face"],
        },
      },
    ],
  })
  const step = (record: Record<string, unknown>, expect: Record<string, unknown> = {}) => ({
    greeting: 0,
    steps: [{ text: "上船", replies: { record: [record] }, expect }],
  })
  const ok = await runScenario(
    card,
    step(
      { state: { boat: { aboard: true, moor: "江心" } }, aside: ["想家"], mood: { face: "smile" } },
      {
        state: { boat: { aboard: true } },
        theaters: { aside: ["想家"], mood: { face: "smile" } },
      },
    ),
  )
  assert.deepEqual(ok[0].theaters.aside, ["想家"])
  assert.deepEqual(ok[0].theaters.mood, { face: "smile" })
  await assert.rejects(
    runScenario(
      card,
      step({ state: { boat: { aboard: true, moor: "江心" } } }, { state: { boat: { aboard: false } } }),
    ),
    /step 1: state\.boat\.aboard/,
  )
  await assert.rejects(runScenario(card, step({ aside: 42 })), /step 1: scripted theater value aside was rejected/)
  await assert.rejects(
    runScenario(card, step({ mood: { face: "smirk" } })),
    /step 1: scripted theater value mood was rejected/,
  )
})
