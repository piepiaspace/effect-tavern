// The manual the catalog's docs.search reads (tools/docs-index.ts): the shipped module is what the docs compile to now,
// and it stays a size a phone's WebView fetches on first search without noticing.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { buildCorpus, CORPUS_MODULE, renderCorpus } from "../../tools/docs-index.ts"

const root = fileURLToPath(new URL("../../", import.meta.url))

test("the shipped corpus is the docs as they stand: `bun run docs:index` after a docs change", async () => {
  const pages = await buildCorpus(root)
  const shipped = await readFile(`${root}${CORPUS_MODULE}`, "utf8")
  assert.ok(shipped === renderCorpus(pages), `${CORPUS_MODULE} is stale: run \`bun run docs:index\``)
  const ids = pages.map((p) => p.id)
  assert.equal(new Set(ids).size, ids.length)
  assert.deepEqual(
    ids.filter((id) => id.startsWith("handbook/")),
    [
      "handbook/codemode-and-mcp",
      "handbook/config-and-writes",
      "handbook/context-engine",
      "handbook/diagnostics",
      "handbook/models-and-hats",
      "handbook/runtime",
      "handbook/storage",
    ],
  )
  assert.deepEqual(
    ids.filter((id) => id.startsWith("skill/")),
    [
      "skill/card-author",
      "skill/card-author/prose-craft",
      "skill/card-author/schema",
      "skill/card-author/views",
      "skill/card-author/workshop-and-testing",
    ],
  )
  for (const id of ids) assert.match(id, /^(handbook\/|skill\/card-author(?:\/|$))/)
  for (const page of pages.filter((p) => p.id.startsWith("handbook/")))
    for (const section of page.sections)
      for (const [, id] of section.text.matchAll(/`((?:handbook|skill)\/[^\s`]+)`/g))
        assert.ok(ids.includes(id), `${page.id} refers to missing page ${id}`)
  const author = pages.find((p) => p.id === "skill/card-author")!
  const rootLinks = new Set(
    author.sections.flatMap((s) => Array.from(s.text.matchAll(/\]\((skill\/[^)]+)\)/g), (m) => m[1])),
  )
  for (const ref of [
    "skill/card-author/prose-craft",
    "skill/card-author/schema",
    "skill/card-author/views",
    "skill/card-author/workshop-and-testing",
  ]) {
    assert.ok(rootLinks.has(ref), `SKILL.md should link to ${ref}`)
  }
  // Every markdown link across all skill pages was rewritten to a resolvable page id (including any #anchor).
  for (const page of pages.filter((p) => p.id.startsWith("skill/"))) {
    for (const section of page.sections) {
      for (const [, target] of section.text.matchAll(/\]\(([^)\s]+)\)/g)) {
        assert.doesNotMatch(target, /\.md(?:#|$)/, `${page.id} left an unrewritten markdown link: ${target}`)
        if (/^(?:skill|handbook)\//.test(target)) {
          const [pageId, anchor] = target.split("#")
          const dest = pages.find((p) => p.id === pageId)
          assert.ok(dest, `${page.id} links to missing page ${target}`)
          if (anchor !== undefined)
            assert.ok(
              dest.sections.some((s) => s.anchor === anchor),
              `${page.id} links to missing section ${target}`,
            )
        }
      }
    }
  }
  const skillWhole = author.sections.map((s) => (s.anchor ? `## ${s.heading}\n\n${s.text}` : s.text)).join("\n\n")
  assert.ok(skillWhole.length <= 12_000, `skill/card-author is ${skillWhole.length} chars (> 12_000 READ_CHARS)`)
  for (const p of pages)
    assert.ok(
      p.sections.some((s) => s.text.trim()),
      `${p.id} has no text`,
    )
  // a lazy entry beside server.js in the app; past this it wants its own index format
  assert.ok(shipped.length < 320 * 1024, `${(shipped.length / 1024).toFixed(0)} kB`)
})
