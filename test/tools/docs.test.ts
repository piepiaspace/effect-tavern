// The docs site's checks, held to what they promise.
import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { readdir, readFile } from "node:fs/promises"

const root = new URL("../../", import.meta.url)
const read = (path: string) => readFile(new URL(path, root), "utf8")
const pages = async (dir: string) =>
  (await readdir(new URL(dir, root), { recursive: true })).filter((f) => f.endsWith(".mdx")).sort()

test("`docs:check` runs the same site commands as the deploy workflow's build step, in the same order", async () => {
  const pkg = JSON.parse(await read("package.json")) as { scripts: Record<string, string> }
  const script = pkg.scripts["docs:check"].split("&&").map((s) => s.trim())
  assert.equal(script.shift(), "cd site")
  const workflow = await read(".github/workflows/docs.yml")
  const step = /- name: Build & verify Nimbus site\n[\s\S]*?run: \|\n((?: {10}\S.*\n)+)/.exec(workflow)
  assert.ok(step, "docs.yml: the Build & verify step")
  const run = step[1]
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean)
  assert.deepEqual(script, run)
})

test("Everything in site/AGENT.md outside its fenced examples is read as prose: the CJK bold rule is not inside one", async () => {
  let fenced = false
  let found = false
  for (const line of (await read("site/AGENT.md")).split("\n")) {
    if (line.startsWith("```")) fenced = !fenced
    else if (line === "### Bold next to CJK punctuation") found = !fenced
  }
  assert.equal(found, true, "site/AGENT.md: the bold rule sits outside the code fence")
})

// In the Chinese docs every `**` pairs as written under CommonMark's flanking rules: the first of a pair can open
// and the second can close. A pair that cannot is either shown as text or, worse, pairs with a neighbour's marker
// and bolds the wrong words with nothing showing (`**甲（a）**与**乙**`), which the rendered check cannot see.
test("In the Chinese docs every `**` pairs as written under CommonMark's flanking rules", async () => {
  const punct = /[\p{P}\p{S}]/u
  const space = /\s/u
  const flank = (before: string, after: string) => {
    const b = before === "" || space.test(before)
    const a = after === "" || space.test(after)
    return {
      left: !a && (!punct.test(after) || b || punct.test(before)),
      right: !b && (!punct.test(before) || a || punct.test(after)),
    }
  }
  const dir = "site/src/content/zh/"
  const wrong: string[] = []
  for (const file of await pages(dir)) {
    let fenced = false
    for (const [n, line] of (await read(dir + file)).split("\n").entries()) {
      if (/^\s*```/.test(line)) fenced = !fenced
      if (fenced || !line.includes("**")) continue
      const text = line.replace(/`[^`]*`/g, (code) => "c".repeat(code.length))
      const chars = Array.from(new Intl.Segmenter().segment(text), (s) => s.segment)
      let opening = true
      for (let i = 0; i < chars.length - 1; i++) {
        if (chars[i] !== "*" || chars[i + 1] !== "*" || chars[i - 1] === "*" || chars[i + 2] === "*") continue
        const f = flank(chars[i - 1] ?? "", chars[i + 2] ?? "")
        if (opening ? !f.left : !f.right) wrong.push(`${dir}${file}:${n + 1}: ${line.trim()}`)
        opening = !opening
        i++
      }
    }
  }
  assert.deepEqual(wrong, [], "bold that does not pair as written")
})

// English and Chinese are one site in two languages: the same pages, in the same order, with the same heading levels.
// Every listed page has its own order, and a group's index names itself and its group, or the sidebar says "Overview".
test("English and Chinese are one site in two languages: the same pages, in the same order", async () => {
  const outline = async (dir: string) => {
    const out: Record<string, { order: string | undefined; headings: string[] }> = {}
    for (const file of await pages(dir)) {
      const text = await read(dir + file)
      const [, front = "", body = ""] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text) ?? []
      const order = /^  order: (\d+)$/m.exec(front)?.[1]
      if (file !== "index.mdx") assert.ok(order, `${dir}${file}: sidebar.order`)
      if (file.endsWith("/index.mdx")) {
        assert.match(front, /^  label: \S/m, `${dir}${file}: sidebar.label`)
        assert.match(front, /^  group:\n    label: \S/m, `${dir}${file}: sidebar.group.label`)
      }
      const prose = body.replace(/^\s*```[\s\S]*?^\s*```/gm, "")
      out[file] = { order, headings: prose.match(/^#{2,6}(?= )/gm) ?? [] }
    }
    const orders = Object.values(out).flatMap((p) => p.order ?? [])
    assert.equal(new Set(orders).size, orders.length, `${dir}: two pages share a sidebar.order`)
    return out
  }
  assert.deepEqual(await outline("site/src/content/zh/"), await outline("site/src/content/docs/"))
})
