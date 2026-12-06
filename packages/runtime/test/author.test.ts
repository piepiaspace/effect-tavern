import { test } from "vite-plus/test"
import { PackId, ProductId } from "../src/ids.ts"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decodeCard, readoutOptions, rollOf, type Card } from "../src/card.ts"
import type { Rows } from "../src/layer.ts"
import { view } from "../src/view.ts"
import { checkCard, scaffold } from "../support/author.ts"
import { runScenario } from "../support/scenario.ts"
import { runCard } from "./command.ts"

test("the card commands author, check, preview and run a card", async () => {
  const dir = mkdtempSync(join(tmpdir(), "author-"))
  const run = (...args: string[]) => runCard(args, dir)

  try {
    // Runtime-invalid products must become diagnostics, not escape from preview construction.
    for (const product of [
      { id: "aside", role: "theater", text: "Aside", shape: { kind: "text" }, feed: true },
      {
        id: "people",
        role: "world",
        text: "People",
        shape: { kind: "table", columns: [{ key: "name", type: "text" }] },
        initial: { e1: { name: 17 } },
      },
    ]) {
      const card = { ...decodeCard(Bun.YAML.parse(scaffold("invalid", "rp"))), products: [product] }
      assert.ok(checkCard(Bun.YAML.stringify(card)).diagnostics.some((d) => d.level === "error"))
    }
    assert.equal((await run("init", "chat")).exitCode, 0)
    const original = readFileSync(join(dir, "chat.yaml"), "utf8")
    assert.equal(decodeCard(Bun.YAML.parse(original)).persona?.text, "你是一名路过此地的旅人。")
    const unnamedPreview = await run("view", "chat.yaml", "--persona", "河边的旅人")
    assert.equal(unnamedPreview.exitCode, 0)
    assert.match(unnamedPreview.stdout, /河边的旅人/)
    assert.doesNotMatch(unnamedPreview.stdout, /<name>|^\s*你\s*$/m)
    assert.equal((await run("init", "book", "--template", "novel")).exitCode, 0)
    const novel = decodeCard(Bun.YAML.parse(readFileSync(join(dir, "book.yaml"), "utf8")))
    assert.equal(novel.hasPlayerCharacter, false)
    assert.equal(novel.persona, undefined)
    assert.equal((await run("init", "chat")).exitCode, 1)
    assert.equal(readFileSync(join(dir, "chat.yaml"), "utf8"), original)
    assert.equal((await run("test", "chat.yaml")).exitCode, 0)
    // Top-level Card.id rule shared by card init (scaffold) and card check (validateCard).
    for (const id of ["a.b", "竹林", "竹林-2.0_b"]) {
      assert.equal((await run("init", id, "--template", "rp")).exitCode, 0, id)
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
        products: [
          {
            id: ProductId.make("options"),
            role: "theater",
            surface: "composer",
            shape: { kind: "list", max: 4 },
            on: true,
            text: "Options.",
          },
          {
            id: ProductId.make("notes"),
            role: "chronicle",
            shape: { kind: "text" },
            fold: "append",
            feed: true,
            on: true,
            text: "Notes.",
          },
        ],
      },
      {
        steps: [
          {
            text: "continue",
            replies: { record: [{ notes: "arrived", options: ["A", "B"] }] },
            expect: { products: { notes: "arrived", options: ["A", "B"] } },
          },
        ],
      },
    )
    for (const source of [
      "foo: [",
      "id: only",
      scaffold("bad", "rp").replace("fields: []", "fields: [{path: x, type: int, initial: wrong}]"),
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
      ...decodeCard(Bun.YAML.parse(scaffold("contract", "rp"))),
      director: true,
      rules: {
        fields: [{ path: "hp", type: "int", initial: 1, min: 0, max: 2 }],
        actions: [{ id: "win", text: "Win", roll: 1, hit: [{ path: "hp", add: 10 }, { event: "won" }] }],
        over: { path: "hp", is: 2 },
      },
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
      seed: 42,
      greeting: 0,
      steps: [
        {
          text: "win",
          replies: { decide: [{ next: "win" }], check: [{ fired: ["secret"], violated: [] }] },
          expect: {
            state: { hp: 2 },
            events: ["won"],
            windows: ["secret#2"],
            lore: ["secret#1", "secret#2"],
            end: "over",
          },
        },
      ],
    }
    // A nontrivial roll observes the supplied seed, not a hard-coded fake outcome.
    const chanceCard: Card = {
      ...card,
      lore: [],
      rules: {
        ...card.rules,
        actions: [
          {
            id: "win",
            text: "Try",
            roll: 0.5,
            hit: [{ path: "hp", set: 2 }],
            miss: [{ path: "hp", set: 0 }],
          },
        ],
      },
    }
    for (const seed of [0, 42, 123]) {
      const rolled = await runScenario(chanceCard, {
        seed,
        steps: [{ text: "try", replies: { decide: [{ next: "win" }] } }],
      })
      assert.equal(rolled[0].state.hp, rollOf(seed + 1) < 0.5 ? 2 : 0)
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
      runScenario(card, { steps: [{ text: "continue", replies: { decide: [{ next: "end" }, { next: "win" }] } }] }),
      /unused decide/,
    )
    const v = view(card, {}, { state: { hp: "2" }, events: ["won"], stage: "direct", pin: "secret" })
    assert.deepEqual(v.windows, ["secret→2"])
    assert.match(v.text, /Open: secret=Secret/)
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
      pack: { id: PackId.make("p"), name: "P", entries: [{ id: "secret", text: "PACK BODY" }] },
    }
    const preview = view(collision, rows, { pin: "pack:p/secret" })
    // narrate reads both bodies, no ids; lookup, which reads by id, keeps them apart
    const blocks = preview.doc.flatMap((m) => (typeof m.content === "string" ? [m.content] : []))
    assert.ok(blocks.some((m) => m.includes("<standing_context>") && m.includes("CARD BODY")))
    assert.ok(
      blocks.some((m) => m.includes("<recalled_context>") && m.includes("PACK BODY") && !m.includes("CARD BODY")),
    )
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
      rules: {
        ...card.rules,
        actions: [{ id: "act", text: "Act", when }],
        readouts: [{ id: "q", text: "Question", when, options: [{ id: "yes", text: "Yes", do: [] }] }],
      },
      products: [
        {
          id: ProductId.make("options"),
          role: "theater",
          shape: { kind: "list", max: 4 },
          text: "Options",
          on: true,
          when,
        },
      ],
    }
    const gates = view(gated, {}).sections.find((s) => s.name === "gates")!.text
    for (const path of [
      "fiction.conditional.when",
      "actions.act.when",
      "readouts.q.when",
      "products.options.when",
      "rules.over",
    ])
      assert.ok(gates.includes(`${path}: false`), path)
    assert.doesNotMatch(gates, /fiction.plain/)

    writeFileSync(join(dir, "contract.yml"), Bun.YAML.stringify(card))
    writeFileSync(join(dir, "scenario.yaml"), Bun.YAML.stringify(scenario))
    assert.match((await run("check", new URL("./cards/wuxia.yaml", import.meta.url).pathname)).stdout, /hint:/)
    const tested = await run("test", "contract.yml", "scenario.yaml")
    assert.equal(tested.exitCode, 0, tested.stderr.toString())
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Workshop boundaries: no generated prose, existing rubric preserved, sort copies bytes", async () => {
  const { applyCompile, applySort, CompileOutput, SortOutput, ReviewOutput } = await import("../src/workshop.ts")
  const { Schema } = await import("effect")
  const base = decodeCard(Bun.YAML.parse(scaffold("workshop", "rp")))
  const candidate = applyCompile(base, wiring)
  assert.equal(candidate.fiction[0].text, base.fiction[0].text)
  assert.equal(candidate.rules.actions[0].text, "")
  assert.equal(readoutOptions(candidate.rules.readouts![0])[0].text, "")
  assert.ok(
    checkCard(Bun.YAML.stringify(candidate))
      .diagnostics.filter((d) => d.level === "error")
      .every((d) => d.rule === "empty-text"),
  )
  const authored = {
    ...candidate,
    rules: {
      ...candidate.rules,
      actions: [{ ...candidate.rules.actions[0], text: "Author rubric", roll: { judge: "Author odds" } }],
    },
  }
  assert.equal(applyCompile(authored, wiring).rules.actions[0].text, "Author rubric")
  assert.deepEqual(applyCompile(authored, wiring).rules.actions[0].roll, { judge: "Author odds" })
  const decodeCompile = Schema.decodeUnknownSync(CompileOutput)
  assert.equal(
    applyCompile(base, decodeCompile({ ...wiring, actions: [{ ...wiring.actions[0], text: "injected" }] })).rules
      .actions[0].text,
    "",
  )
  assert.throws(() => decodeCompile({ ...wiring, fields: [{ ...wiring.fields[0], path: "two words" }] }))
  assert.deepEqual(decodeCompile({ bindings: [], text: "injected" }), { bindings: [] })
  // The JSON Schema sent to the model must carry identifier `pattern` constraints on every identifier field.
  const doc = Schema.toJsonSchemaDocument(CompileOutput) as {
    schema: Record<string, unknown>
    definitions: Record<string, Record<string, unknown>>
  }
  const deref = (node: unknown): Record<string, unknown> => {
    let cur = node as Record<string, unknown>
    while (typeof cur?.$ref === "string") {
      const key = cur.$ref.replace(/^#\/\$defs\//, "")
      cur = doc.definitions[key]!
    }
    return cur
  }
  const rootProps = doc.schema.properties as Record<string, Record<string, unknown>>
  const fieldProps = (deref(deref(rootProps.fields).items).properties ?? {}) as Record<string, Record<string, unknown>>
  assert.equal(typeof deref(fieldProps.path).pattern, "string", "fields[].path must carry pattern")
  const actionProps = (deref(deref(rootProps.actions).items).properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >
  assert.equal(typeof deref(actionProps.id).pattern, "string", "actions[].id must carry pattern")
  const overBranches = (deref(rootProps.over).anyOf as unknown[]).map(deref)
  const overEvent = overBranches.find((b) => (b.properties as Record<string, unknown> | undefined)?.event)
  assert.ok(overEvent, "over schema must include event branch")
  assert.equal(
    typeof deref((overEvent.properties as Record<string, unknown>).event).pattern,
    "string",
    "over.event must carry pattern",
  )
  const productProps = (deref(deref(rootProps.products).items).properties ?? {}) as Record<
    string,
    Record<string, unknown>
  >
  const shapeBranches = (deref(productProps.shape).anyOf as unknown[]).map(deref)
  const tableShape = shapeBranches.find((b) => (b.properties as Record<string, unknown> | undefined)?.columns)
  assert.ok(tableShape, "products[].shape must include table branch")
  const colProps = (deref(deref((tableShape.properties as Record<string, unknown>).columns).items).properties ??
    {}) as Record<string, Record<string, unknown>>
  assert.equal(typeof deref(colProps.key).pattern, "string", "products[].shape.columns[].key must carry pattern")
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
    products: [{ id: "custom", text: "", shape: { kind: "text" }, role: "theater" }],
    rules: { ...candidate.rules, actions: [{ id: "a", text: "", roll: { judge: "" } }] },
  }
  assert.equal(
    checkCard(Bun.YAML.stringify(emptyEverywhere)).diagnostics.filter((d) => d.rule === "empty-text").length,
    9,
  )
  // Every binding family and every newly created rubric stays on the mechanical side.
  const layered = {
    ...base,
    lore: [{ id: "letter", layers: ["Hook.", "Secret."], unlock: { all: [] }, offer: { any: [] } }],
  }
  const linked = applyCompile(layered, {
    bindings: [
      { to: "lore.letter.unlock[1]", when: { path: "bond", is: 2 } },
      { to: "lore.letter.offer", when: { event: "letter:open" } },
      { to: "greetings[0].do", do: [{ event: "letter:open" }] },
    ],
    slots: ["fiction.unwritten", "greetings[1]", "lore.unwritten.layers[0]"],
    actions: [{ id: "judge", roll: { judged: true } }],
    products: [{ id: "custom", role: "theater", shape: { kind: "text" } }],
  })
  assert.deepEqual(linked.lore[0].layers, layered.lore[0].layers)
  assert.deepEqual(linked.lore[0].unlock, [{ all: [] }, { path: "bond", is: 2 }])
  assert.deepEqual(linked.lore[0].offer, { event: "letter:open" })
  assert.deepEqual(linked.greetings[0].do, [{ event: "letter:open" }])
  assert.equal(linked.greetings[0].text, base.greetings[0].text)
  assert.equal(linked.fiction.at(-1)!.text, "")
  assert.equal(linked.greetings[1].text, "")
  assert.equal(linked.lore[1].layers![0], "")
  assert.equal(linked.products![0].text, "")
  assert.deepEqual(linked.rules.actions[0].roll, { judge: "" })
  assert.throws(() =>
    decodeCompile({
      bindings: [],
      products: [{ id: "p", role: "theater", shape: { kind: "table", columns: [{ key: "two words", type: "text" }] } }],
    }),
  )
  assert.throws(() => applyCompile(base, { bindings: [{ to: "fiction.missing.when", when: { all: [] } }] }))
  // The explicit mechanical vocabulary covers current runtime keys, with author-owned omissions named here.
  const { Field } = await import("../src/card.ts")
  const { Product, Col } = await import("../src/product.ts")
  const { mechanical } = await import("../src/workshop.ts")
  const { cardPaths, selectedText } = await import("../src/paths.ts")
  const { lint } = await import("../src/lint.ts")
  const full = decodeCompile({
    bindings: [],
    fields: [
      {
        path: "mode",
        type: "enum",
        min: 0,
        max: 1,
        initial: "a",
        options: ["a"],
        hidden: false,
        start: true,
        view: "gauge",
        label: "MODEL LABEL",
        group: "MODEL GROUP",
      },
    ],
    products: [
      {
        id: "memory",
        role: "chronicle",
        fold: { key: "id" },
        on: true,
        trigger: "turn",
        feed: true,
        recall: "id",
        surface: "theater",
        when: { all: [] },
        text: "MODEL PROSE",
        label: "MODEL LABEL",
        initial: { note: "MODEL INITIAL" },
        shape: { kind: "table", columns: [{ key: "id", type: "enum", options: ["a"], catalog: "images" }] },
      },
    ],
  })
  assert.deepEqual(
    keys(full.fields![0]),
    keys(Field.fields).filter((k) => !["label", "group", "bands"].includes(k)),
  )
  assert.deepEqual(
    keys(full.products![0]),
    keys(Product.fields).filter((k) => !["text", "label", "initial", "judge"].includes(k)),
  )
  const shape = full.products![0].shape
  assert.ok(shape.kind === "table")
  assert.deepEqual(
    keys(shape.columns[0]),
    keys(Col.fields).filter((k) => k !== "label"),
  )
  for (const patch of [{ fold: { key: "two words" } }, { recall: "two words" }])
    assert.throws(() => decodeCompile({ bindings: [], products: [{ ...full.products![0], ...patch }] }))
  const detailed: Card = {
    ...base,
    greetings: [{ note: "PRIVATE OPENING", do: [] }],
    rules: {
      fields: [
        {
          path: "mode",
          type: "enum",
          initial: "text",
          options: ["text"],
          label: "PRIVATE LABEL",
          group: "PRIVATE GROUP",
        },
      ],
      actions: [],
    },
    products: [
      {
        id: ProductId.make("memory"),
        role: "chronicle",
        text: "PRIVATE QUESTION",
        label: "PRIVATE PRODUCT",
        shape: { kind: "text" },
        initial: "PRIVATE INITIAL",
      },
      {
        id: ProductId.make("scene"),
        role: "world",
        text: "PRIVATE SCENE",
        label: "PRIVATE SCENE LABEL",
        shape: {
          kind: "record",
          keys: [
            { key: "place", label: "PRIVATE PLACE", type: "text" },
            {
              key: "bag",
              label: "PRIVATE BAG",
              shape: { kind: "table", columns: [{ key: "item", label: "PRIVATE ITEM", type: "text" }] },
            },
          ],
        },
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
      illustrations: [{ product: "memory" }],
      portraits: [{ id: "hero", catalog: "images", label: "PRIVATE PORTRAIT LABEL" }],
      gallery: ["images"],
      bgm: { product: "memory" },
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
  // Recompiling an existing product preserves author-written column and record-key labels by key path.
  const recompiled = applyCompile(detailed, {
    bindings: [],
    products: [
      {
        id: "scene",
        role: "world",
        shape: {
          kind: "record",
          keys: [
            { key: "place", type: "text" },
            { key: "time", type: "text" },
            {
              key: "bag",
              shape: {
                kind: "table",
                columns: [
                  { key: "item", type: "text" },
                  { key: "count", type: "int" },
                ],
              },
            },
          ],
        },
      },
    ],
  })
  const recompiledScene = recompiled.products?.find((p) => p.id === "scene")
  assert.ok(recompiledScene?.shape.kind === "record")
  assert.equal(recompiledScene.shape.keys[0].label, "PRIVATE PLACE")
  assert.equal(recompiledScene.shape.keys[1].label, undefined)
  assert.equal(recompiledScene.shape.keys[2].label, "PRIVATE BAG")
  assert.ok("shape" in recompiledScene.shape.keys[2] && recompiledScene.shape.keys[2].shape.kind === "table")
  assert.equal(recompiledScene.shape.keys[2].shape.columns[0].label, "PRIVATE ITEM")
  assert.equal(recompiledScene.shape.keys[2].shape.columns[1].label, undefined)
  assert.deepEqual(projected.rules.fields[0].options, ["text"])
  assert.deepEqual(projected.lore[0].unlock, { path: "mode", is: "text" })
  assert.deepEqual(projected.catalogs, [
    { id: "images", kind: "image", items: [{ id: "a", when: { path: "mode", is: "text" } }] },
  ])
  assert.deepEqual(projected.media, {
    illustrations: [{ product: "memory" }],
    portraits: [{ id: "hero", catalog: "images" }],
    gallery: ["images"],
    bgm: { product: "memory" },
  })
  // Views reach the author model as wiring only (#248): what each reads, never its markup, styles or labels; a candidate
  // carries them through untouched.
  const viewing: Card = {
    ...detailed,
    products: [
      ...detailed.products!,
      { id: ProductId.make("inner"), role: "theater", text: "PRIVATE INNER", shape: { kind: "text" } },
    ],
    views: [
      {
        id: "hud",
        label: "PRIVATE VIEW LABEL",
        residency: "latest",
        when: { path: "mode", is: "text" },
        media: [{ id: "hero", catalog: "images", label: "PRIVATE SLOT LABEL" }],
        html: "<p>PRIVATE HTML</p>",
        css: "p { color: red; } /* PRIVATE CSS */",
      },
      { id: "thought", consumes: ["inner"], html: "<p data-text='value'>PRIVATE</p>" },
    ],
  }
  const seen = mechanical(viewing)
  assert.ok(!JSON.stringify(seen).includes("PRIVATE"))
  assert.deepEqual(seen.views, [
    {
      id: "hud",
      consumes: [],
      residency: "latest",
      when: { path: "mode", is: "text" },
      media: [{ id: "hero", catalog: "images" }],
    },
    { id: "thought", consumes: ["inner"], residency: "turn" },
  ])
  assert.equal("views" in projected, false)
  assert.deepEqual(applyCompile(viewing, full).views, viewing.views)
  assert.deepEqual(applySort(viewing, ["Sorted."], [{ paragraphs: [0], to: "fiction.sorted" }]).views, viewing.views)
  const revised = applyCompile(detailed, full)
  assert.equal(revised.rules.fields[0].start, true)
  assert.equal(revised.rules.fields[0].label, "PRIVATE LABEL")
  assert.equal(revised.rules.fields[0].group, "PRIVATE GROUP")
  assert.equal(revised.products![0].initial, "PRIVATE INITIAL")
  assert.equal(revised.products![0].text, "PRIVATE QUESTION")
  assert.equal(revised.products![0].recall, "id")
  assert.deepEqual(revised.products![0].fold, { key: "id" })
  assert.deepEqual(revised.products![0].shape, full.products![0].shape)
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
  // Preview addresses and nested catalog diagnostics are real card paths, also accepted by workshop review.
  const addresses: Card = {
    ...detailed,
    rules: {
      ...detailed.rules,
      actions: [
        {
          id: "a.dot",
          text: "A",
          when: { all: [{ path: "mode", is: "text" }, { not: { path: "mode", is: "other" } }] },
        },
      ],
      readouts: [
        { id: "r.dot", text: "R", when: { path: "mode", is: "text" }, options: [{ id: "yes", text: "Yes", do: [] }] },
      ],
    },
    products: [
      {
        id: ProductId.make("memory"),
        role: "chronicle",
        on: false,
        text: "Q",
        shape: {
          kind: "record",
          keys: [
            { key: "inner", shape: { kind: "table", columns: [{ key: "id", type: "enum", catalog: "missing" }] } },
          ],
        },
      },
    ],
  }
  const paths = cardPaths(addresses)
  const gates = view(addresses, {}, { lore: true })
    .sections.find((s) => s.name === "gates")!
    .text.split("\n")
  for (const line of gates) assert.ok(paths.has(line.slice(0, line.indexOf(": "))), line)
  assert.ok(gates.some((x) => x.startsWith("rules.actions.a.dot.when.all[1].not:")))
  assert.ok(gates.some((x) => x.startsWith("lore.dotted.id.unlock:")))
  const catalogError = lint(addresses).find((d) => d.rule === "unknown-catalog")!
  assert.equal(catalogError.path, "products.memory.shape.keys[0].shape.columns[0].catalog")
  assert.ok(paths.has(catalogError.path))
})

const wiring = {
  fields: [{ path: "bond", type: "int" as const, initial: 0, min: 0, max: 10 }],
  actions: [{ id: "close", do: [{ path: "bond", add: 1 }] }],
  readouts: [{ id: "warmth", options: [{ id: "yes", do: [{ path: "bond", add: 1 }] }] }],
  bindings: [{ to: "fiction.setting.when", when: { path: "bond", op: "gte" as const, value: 1 } }],
}

const source = ["  First paragraph.\nSame paragraph.  ", "第二段。", "Third."]

const keys = (o: object) => Object.keys(o).sort()

// Scenario `expect.world`: a record compares the keys given, a table its rows matched by the columns given in any
// order (entity ids are the host's), the same count. A scripted value its product's shape refuses is named, with why.
test("Scenario `expect.world`: a record compares the keys given", async () => {
  const worldCard = decodeCard({
    id: "world",
    fiction: [{ id: "s", text: "门外。" }],
    greetings: [{ text: "开场。" }],
    rules: { fields: [], actions: [] },
    lore: [],
    guard: [],
    products: [
      {
        id: "boat",
        role: "world",
        text: "Boat",
        on: true,
        shape: {
          kind: "record",
          keys: [
            { key: "aboard", type: "boolean" },
            { key: "moor", type: "text" },
          ],
        },
        initial: { aboard: false, moor: "岸" },
      },
      {
        id: "crew",
        role: "world",
        text: "Crew",
        on: true,
        shape: {
          kind: "table",
          columns: [
            { key: "name", type: "text" },
            { key: "role", type: "text" },
          ],
        },
      },
      { id: "aside", role: "theater", text: "Aside", on: true, shape: { kind: "list" } },
    ],
  })
  const step = (record: Record<string, unknown>, world: Record<string, unknown>) => ({
    greeting: 0,
    steps: [{ text: "上船", replies: { record: [record] }, expect: { world } }],
  })
  const crew = [
    { name: "陈", role: "艄公" },
    { name: "沈", role: "客" },
  ]
  const boarded = { boat: { aboard: true, moor: "江心" }, crew }
  await runScenario(worldCard, step(boarded, { boat: { aboard: true } }))
  await runScenario(worldCard, step(boarded, { crew: [{ name: "沈" }, { role: "艄公" }] }))
  await assert.rejects(
    runScenario(worldCard, step(boarded, { boat: { aboard: false } })),
    /step 1: world\.boat\.aboard/,
  )
  await assert.rejects(
    runScenario(worldCard, step(boarded, { crew: [{ name: "沈" }] })),
    /world\.crew: expected 1 row\(s\), actual 2/,
  )
  await assert.rejects(
    runScenario(worldCard, step(boarded, { crew: [{ name: "沈" }, { name: "沈" }] })),
    /world\.crew\[1\]: no row matches \{"name":"沈"\}/,
  )
  await assert.rejects(
    runScenario(worldCard, step(boarded, { nope: {} })),
    /world\.nope: the card has no world product nope/,
  )
  // a rejected scripted value: a world product's tool and a theater call would each refuse it far from the script
  await assert.rejects(
    runScenario(worldCard, step({ boat: { aboard: "yes", moor: "江心" } }, {})),
    /step 1: scripted record value boat was rejected: Expected boolean[^]*aboard/,
  )
  await assert.rejects(
    runScenario(worldCard, step({ aside: 42 }, {})),
    /step 1: scripted record value aside was rejected/,
  )
  const aside = await runScenario(worldCard, step({ aside: ["想家"] }, {}))
  assert.deepEqual(aside[0].products.aside, ["想家"])

  // a catalog column has no `options` until the run resolves it: a script is held to the catalog's declared items
  const catalogCard = decodeCard({
    id: "faces",
    fiction: [{ id: "s", text: "门外。" }],
    greetings: [{ text: "开场。" }],
    rules: { fields: [], actions: [] },
    lore: [],
    guard: [],
    catalogs: [{ id: "faces", items: [{ id: "smile" }, { id: "frown" }] }],
    products: [
      {
        id: "cast",
        role: "theater",
        text: "Cast",
        on: true,
        shape: {
          kind: "table",
          columns: [
            { key: "name", type: "text" },
            { key: "face", type: "enum", catalog: "faces" },
          ],
        },
      },
      {
        id: "mood",
        role: "theater",
        text: "Mood",
        on: true,
        shape: { kind: "record", keys: [{ key: "face", type: "enum", catalog: "faces" }] },
      },
    ],
  })
  const picked = await runScenario(
    catalogCard,
    step({ cast: [{ name: "陈", face: "frown" }], mood: { face: "smile" } }, {}),
  )
  assert.deepEqual(picked[0].products.cast, [{ name: "陈", face: "frown" }])
  assert.deepEqual(picked[0].products.mood, { face: "smile" })
  await assert.rejects(
    runScenario(catalogCard, step({ cast: [{ name: "陈", face: "smirk" }] }, {})),
    /step 1: scripted record value cast was rejected: \[0\]\.face: "smirk" is no item of catalog faces/,
  )
  await assert.rejects(
    runScenario(catalogCard, step({ mood: { face: "smirk" } }, {})),
    /step 1: scripted record value mood was rejected: face: "smirk" is no item of catalog faces/,
  )

  // A catalog with no item whose `when` holds on the turn: the run drops what it backs (a record's key, a table, a record
  // left with no key), so a script may leave those keys out; one it gives is still held to the catalog.
  const rainy = { path: "天气", is: "雨" }
  const droppedCard = decodeCard({
    id: "drops",
    fiction: [{ id: "s", text: "门外。" }],
    greetings: [{ text: "开场。" }],
    rules: { fields: [{ path: "天气", type: "enum", options: ["晴", "雨"], initial: "晴" }], actions: [] },
    lore: [],
    guard: [],
    catalogs: [
      {
        id: "wet",
        items: [
          { id: "cape", when: rainy },
          { id: "hat", when: rainy },
        ],
      },
      { id: "none", items: [] },
    ],
    products: [
      {
        id: "look",
        role: "theater",
        text: "Look",
        on: true,
        shape: {
          kind: "record",
          keys: [
            { key: "line", type: "text" },
            { key: "wear", type: "enum", catalog: "wet" }, // a column: the key goes
            { key: "cast", shape: { kind: "table", columns: [{ key: "wear", type: "enum", catalog: "wet" }] } }, // a table
            { key: "deep", shape: { kind: "record", keys: [{ key: "wear", type: "enum", catalog: "wet" }] } }, // emptied
            {
              key: "kept",
              shape: {
                kind: "record",
                keys: [
                  { key: "n", type: "int" },
                  { key: "wear", type: "enum", catalog: "wet" },
                ],
              },
            },
          ],
        },
      },
      {
        id: "bare",
        role: "theater",
        text: "Bare",
        on: true,
        shape: {
          kind: "record",
          keys: [
            { key: "line", type: "text" },
            { key: "wear", type: "enum", catalog: "none" },
          ],
        },
      },
    ],
  })
  const dry = await runScenario(droppedCard, step({ look: { line: "晴", kept: { n: 1 } }, bare: { line: "空" } }, {}))
  assert.deepEqual(dry[0].products.look, { line: "晴", kept: { n: 1 } })
  assert.deepEqual(dry[0].products.bare, { line: "空" })
  // what the run never drops is still demanded: a plain key, a nested record that keeps a plain key
  await assert.rejects(
    runScenario(droppedCard, step({ look: { kept: { n: 1 } } }, {})),
    /step 1: scripted record value look was rejected: [^]*line/,
  )
  await assert.rejects(
    runScenario(droppedCard, step({ look: { line: "晴", kept: {} } }, {})),
    /step 1: scripted record value look was rejected: [^]*n/,
  )
  // a key given is checked against the catalog's items, in a row or a nested record too
  await assert.rejects(
    runScenario(droppedCard, step({ look: { line: "晴", cast: [{ wear: "boot" }] } }, {})),
    /step 1: scripted record value look was rejected: cast\.\[0\]\.wear: "boot" is no item of catalog wet/,
  )
  await assert.rejects(
    runScenario(droppedCard, step({ look: { line: "晴", deep: { wear: "boot" } } }, {})),
    /step 1: scripted record value look was rejected: deep\.wear: "boot" is no item of catalog wet/,
  )
  await assert.rejects(
    runScenario(droppedCard, step({ bare: { line: "空", wear: "x" } }, {})),
    /step 1: scripted record value bare was rejected: wear: catalog none has no item, so the run never asks for wear/,
  )
})
