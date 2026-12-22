// Build the browser fixtures without starting or touching a dev server: all that a run needs in one Vite build (two
// when it has fixtures under Solid's dev checks), or, from the command line, one as a page that opens on its own.
import { build, type InlineConfig } from "vite-plus"
import solid from "@solidjs/vite-plugin"
import tailwindcss from "@tailwindcss/vite"
import Icons from "unplugin-icons/vite"
import { FileSystemIconLoader } from "unplugin-icons/loaders"
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

const clientRoot = resolve(import.meta.dirname, "..")
const lobeIconsDir = join(clientRoot, "node_modules/@lobehub/icons-static-svg/icons")
const DEV = new Set(["test/gallery-dev.tsx", "test/inspector.tsx", "test/workshop.tsx"])
/** Where the runner serves what a build wrote (its chunks, fonts and style sheets). */
export const BUILT = "/__build/"

const config = (dev: boolean): InlineConfig => ({
  configFile: false,
  root: clientRoot,
  plugins: [
    tailwindcss(),
    solid(dev ? { dev: true } : { observe: true }),
    Icons({
      compiler: "solid",
      customCollections: {
        lobe: FileSystemIconLoader(lobeIconsDir),
      },
    }),
  ],
  logLevel: "error",
})
// A fixture runs in the source locale whatever language the machine's browser speaks (its assertions are the Chinese
// words): the pick is the device's (src/i18n.ts reads localStorage before the browser's language), made here before
// the fixture's script loads. The dev gallery is for a person and keeps the browser's.
const html = (entry: string, head: string, script: string) =>
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${head}<div id="root"></div>${
    entry === "test/gallery-dev.tsx" ? "" : `<script>try{localStorage.setItem("locale","zh-CN")}catch{}</script>`
  }${script}`

type Chunk = { file: string; css?: string[]; imports?: string[]; dynamicImports?: string[] }

/** Each fixture's page by its path, and the directory behind `BUILT`. One build shares the app's chunks between them:
 *  a build apiece took ten times as long, on the thread that also answers the pages already running. */
export async function buildBrowserFixtures(
  entries: readonly string[],
): Promise<{ dir: string; pages: Map<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), "tavern-ui-"))
  const pages = new Map<string, string>()
  for (const dev of [false, true]) {
    const inputs = entries.filter((entry) => DEV.has(entry) === dev)
    if (inputs.length === 0) continue
    const name = dev ? "dev" : "observe"
    await build({
      ...config(dev),
      base: `${BUILT}${name}/`,
      build: {
        outDir: join(dir, name),
        minify: false,
        manifest: "manifest.json",
        rollupOptions: {
          input: Object.fromEntries(inputs.map((entry) => [basename(entry, ".tsx"), entry])),
          // a fixture's stand-ins are imported first so they run first; chunks alone would run the app's modules before
          output: { strictExecutionOrder: true },
        },
      },
    })
    const manifest = JSON.parse(await readFile(join(dir, name, "manifest.json"), "utf8")) as Record<string, Chunk>
    for (const entry of inputs) {
      // everything the fixture can reach, the pages it opens lazily too, is fetched up front: a page's chunk on its way
      // is nothing `quiet` could see
      const reached = new Set<Chunk>()
      const reach = (key: string) => {
        const chunk = manifest[key]
        if (!chunk || reached.has(chunk)) return
        reached.add(chunk)
        for (const next of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) reach(next)
      }
      reach(entry)
      const url = (file: string) => `${BUILT}${name}/${file}`
      const css = new Set([...reached].flatMap((chunk) => chunk.css ?? []))
      const head = [
        ...[...css].map((file) => `<link rel="stylesheet" href="${url(file)}">`),
        ...[...reached].map((chunk) => `<link rel="modulepreload" href="${url(chunk.file)}">`),
      ].join("")
      pages.set(entry, html(entry, head, `<script type="module" src="${url(manifest[entry].file)}"></script>`))
    }
  }
  return { dir, pages }
}

/** One fixture in one file, script and style inline. */
async function buildStandalone(entry: string): Promise<string> {
  const outDir = await mkdtemp(join(tmpdir(), "tavern-ui-"))
  await build({
    ...config(DEV.has(entry)),
    build: {
      lib: {
        entry,
        name: "Fixture",
        formats: ["iife"],
        fileName: () => "fixture.js",
      },
      outDir,
      minify: false,
    },
  })
  const css = (
    await Promise.all(
      (await readdir(outDir)).filter((f) => f.endsWith(".css")).map((f) => readFile(join(outDir, f), "utf8")),
    )
  ).join("\n")
  const js = (await readFile(join(outDir, "fixture.js"), "utf8")).replaceAll("</script", "<\\/script")
  const page = join(outDir, "index.html")
  await writeFile(page, html(entry, `<style>${css}</style>`, `<script>${js}</script>`))
  return page
}

if (import.meta.main) {
  console.log(await buildStandalone(process.argv[2] ?? "test/controls.tsx"))
}
