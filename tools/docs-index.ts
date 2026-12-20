// Compiles the tavern's own docs into the module the catalog's `docs.search` / `docs.read` read
// (packages/runtime/src/catalog/docs-corpus.ts), for a player on a phone with no repository: how to play, set up models
// and hats, and write cards (the site's start, play, cards and reference pages, in both languages, and the card-author
// skill with all its references, templates and scenarios). Developer pages (dev/, the SDK) and contributor standards stay
// out. MDX components are reduced to their text, each page split at its `##` / `###` headings. The words are not
// tokenized here: the host segments them with its own Intl.Segmenter at first search, so the index and the query are
// always cut by the same ICU. `bun run docs:index` rewrites the module; test/tools/docs-index.test.ts fails while it is
// stale.
import { readdir, readFile } from "node:fs/promises"
import { join, posix, relative } from "node:path"

export interface CorpusSection {
  readonly anchor: string
  readonly heading: string
  readonly text: string
}
export interface CorpusPage {
  readonly id: string
  readonly lang: "en" | "zh"
  readonly title: string
  readonly description?: string
  readonly sections: readonly CorpusSection[]
}

const SITE_GROUPS = new Set(["start", "play", "cards", "reference"])
const SITE_SKIP = new Set(["reference/sdk.mdx"])
const SKILL = "skills/card-author"
const skillId = (file: string) =>
  file === "SKILL.md"
    ? "skill/card-author"
    : "skill/card-author/" + file.replace(/^references\//, "").replace(/\.(md|yaml)$/, "")

const frontmatter = (src: string): { body: string; title?: string; description?: string } => {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(src)
  if (!m) return { body: src }
  const field = (k: string) =>
    new RegExp(`^${k}:\\s*(.+)$`, "m")
      .exec(m[1])?.[1]
      .trim()
      .replace(/^["']|["']$/g, "")
  const title = field("title")
  const description = field("description")
  return { body: src.slice(m[0].length), ...(title && { title }), ...(description && { description }) }
}

/** MDX to its text: imports and comments dropped, a component's tags dropped around its children, a label or title
 *  it carries kept as a line of its own. Code fences pass untouched. */
const plain = (body: string): string => {
  let fenced = false
  const out: string[] = []
  for (const line of body.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    if (fenced || /^\s*(```|~~~)/.test(line)) {
      out.push(line)
      continue
    }
    if (/^import\s.+from\s/.test(line)) continue
    const label = [...line.matchAll(/<[A-Z][A-Za-z]*\b[^>]*?\b(?:label|title)="([^"]+)"[^>]*>/g)].map(
      (m) => `**${m[1]}**`,
    )
    const text = line
      .replace(
        /\]\(https:\/\/github\.com\/piepiaspace\/effect-tavern\/blob\/main\/skills\/card-author\/([^)#]+)(?:#[^)]*)?\)/g,
        (_, file: string) => `](${skillId(file)})`,
      )
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
      .replace(/<\/?[A-Z][A-Za-z]*(?:\s[^>]*)?\/?>/g, "")
      .trimEnd()
    out.push(...label, ...(text.trim() || !label.length ? [text] : []))
  }
  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-")

/** A page's sections, cut at `##` and `###` outside code fences; what comes before the first is the page's own. */
const sections = (text: string, title: string): CorpusSection[] => {
  const out: { anchor: string; heading: string; lines: string[] }[] = [{ anchor: "", heading: title, lines: [] }]
  let fenced = false
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced
    const h = fenced ? null : /^(#{1,3})\s+(.+)$/.exec(line)
    if (h && h[1].length === 1) continue // a markdown file's own title
    if (h) out.push({ anchor: slug(h[2]), heading: h[2].trim(), lines: [] })
    else out.at(-1)!.lines.push(line)
  }
  const seen = new Map<string, number>()
  return out
    .map((s) => ({ ...s, text: s.lines.join("\n").trim() }))
    .filter((s) => s.text)
    .map(({ anchor, heading, text }) => {
      const n = seen.get(anchor) ?? 0
      seen.set(anchor, n + 1)
      return { anchor: n ? `${anchor}-${n}` : anchor, heading, text }
    })
}

const mdxFiles = async (dir: string) =>
  (await readdir(dir, { recursive: true }))
    .map(String)
    .filter((f) => f.endsWith(".mdx"))
    .sort()

export const buildCorpus = async (root: string): Promise<CorpusPage[]> => {
  const pages: CorpusPage[] = []
  for (const [lang, dir] of [
    ["en", "site/src/content/docs"],
    ["zh", "site/src/content/zh"],
  ] as const) {
    for (const file of await mdxFiles(join(root, dir))) {
      if (!SITE_GROUPS.has(file.split("/")[0]) || SITE_SKIP.has(file)) continue
      const { body, title, description } = frontmatter(await readFile(join(root, dir, file), "utf8"))
      const name = file.replace(/\.mdx$/, "").replace(/\/index$/, "")
      const pageTitle = title ?? name
      pages.push({
        id: `${lang}/${name}`,
        lang,
        title: pageTitle,
        ...(description && { description }),
        sections: sections(plain(body), pageTitle),
      })
    }
  }
  // Resolve relative links to docs.read ids so the model can follow them without a filesystem.
  const examples = new Map<string, string>()
  const skill = async (file: string) => {
    const id = skillId(file)
    const { body, title, description } = frontmatter(await readFile(join(root, SKILL, file), "utf8"))
    if (file === "SKILL.md") {
      for (const [, name, summary] of body.matchAll(/^- \*\*\[examples\/([^\]]+\.yaml)\].*? — (.+)$/gm))
        examples.set(name, summary)
    }
    const linked = body.replace(/\]\(([^)#]+\.(?:md|yaml))(?:#[^)]*)?\)/g, (link, path: string) => {
      const target = posix.join(posix.dirname(file), path)
      return target.startsWith("references/") || target.startsWith("examples/") ? `](${skillId(target)})` : link
    })
    const pageTitle = title ?? /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? id
    pages.push({
      id,
      lang: "en",
      title: pageTitle,
      ...(description && { description }),
      sections: sections(linked, pageTitle),
    })
  }
  await skill("SKILL.md")
  const files = async (dir: string, ext: string) =>
    (await readdir(join(root, SKILL, dir))).filter((f) => f.endsWith(ext)).sort()
  for (const f of await files("references", ".md")) await skill(`references/${f}`)
  for (const f of await files("examples", ".yaml")) {
    const text = await readFile(join(root, SKILL, "examples", f), "utf8")
    const id = skillId(`examples/${f}`)
    const card = f.replace(/\.scenario\.yaml$/, ".yaml")
    const summary = examples.get(card)
    if (!summary) throw new Error(`Describe examples/${card} under Runnable Templates in ${SKILL}/SKILL.md`)
    const title = `${f !== card ? "Test scenario" : "Example card"}: ${f}`
    pages.push({
      id,
      lang: "en",
      title,
      description: f === card ? `Runnable card. ${summary}` : `Test scenario for ${card}. ${summary}`,
      sections: [{ anchor: "", heading: title, text: `\`\`\`yaml\n${text.trim()}\n\`\`\`` }],
    })
  }
  return pages
}

export const CORPUS_MODULE = "packages/runtime/src/catalog/docs-corpus.ts"

/** The module's text: one page a line, so the file stays short and a change reads as the pages it touched. */
export const renderCorpus = (pages: readonly CorpusPage[]): string =>
  [
    "// Generated by tools/docs-index.ts from site/ and skills/card-author (`bun run docs:index`): do not edit.",
    'import type { DocPage } from "./docs.ts"',
    "",
    "export const PAGES: readonly DocPage[] = [",
    ...pages.map((p) => `  ${JSON.stringify(p)},`),
    "]",
    "",
  ].join("\n")

if (import.meta.main) {
  const root = join(import.meta.dirname, "..")
  const text = renderCorpus(await buildCorpus(root))
  await Bun.write(join(root, CORPUS_MODULE), text)
  console.log(`${relative(process.cwd(), join(root, CORPUS_MODULE))}: ${(text.length / 1024).toFixed(0)} kB`)
}
