import solid from "@solidjs/vite-plugin"
import tailwindcss from "@tailwindcss/vite"
import { readFile, stat } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import { extname, normalize, resolve, sep } from "node:path"
import { FileSystemIconLoader } from "unplugin-icons/loaders"
import Icons from "unplugin-icons/vite"
import { defineConfig, type Plugin, type RunnableDevEnvironment } from "vite-plus"

const DEV_MEDIA_SW = `self.addEventListener("install", () => {
  self.skipWaiting()
})
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim())
})
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url)
  if (
    url.protocol === "https:" &&
    (url.hostname === "tavern.example" || url.hostname.endsWith(".tavern.example"))
  ) {
    const mapped = new URL("/__dev-media/" + url.host + url.pathname + url.search, self.location.origin)
    const headers = new Headers()
    const range = event.request.headers.get("range")
    if (range) headers.set("range", range)
    event.respondWith(fetch(mapped, { method: event.request.method, headers }))
  }
})
`

const MEDIA_MIME: Record<string, string> = {
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".avif": "image/avif",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
}

// `vp dev` is the whole stack: the session (packages/server/src/dev.ts) runs inside this process through Vite's module
// runner, mounted at /api. An edit under runtime or server re-evaluates it on the next request; the journal file keeps
// the story across that. A backend that fails to load answers 500 with the reason instead of hanging the client.
// Once Vite listens, the session says its address beside the library's lock (dev.ts `announce`), so `bun run tavern …`
// on the dev library reaches this process by itself; Vite's close takes it back.
interface Session {
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
  announce: (at: AddressInfo, scheme: "http" | "https") => Promise<() => void>
}
const WASM_FILE_PREFIX = "\0quickjs-wasi-file:"

const api = (): Plugin => ({
  name: "tavern-api",
  enforce: "pre",
  // Vite's SSR runner ignores Bun's `with { type: "file" }` and parses `.wasm` as an ESM WebAssembly module
  // (failing on its `env` import). Emulate Bun's file import by returning the resolved filesystem path.
  resolveId(id, importer, options) {
    if ((this.environment?.name === "ssr" || options?.ssr) && id === "quickjs-wasi/quickjs.wasm") {
      const from =
        importer && !importer.startsWith("\0") ? importer : resolve(import.meta.dirname, "../runtime/package.json")
      return WASM_FILE_PREFIX + createRequire(from).resolve(id)
    }
    return null
  },
  load(id) {
    if (id.startsWith(WASM_FILE_PREFIX)) {
      return `export default ${JSON.stringify(id.slice(WASM_FILE_PREFIX.length))}`
    }
    return null
  },
  configureServer(server) {
    const entry = resolve(import.meta.dirname, "../server/src/dev.ts")
    const dataRoot = resolve(
      process.cwd(),
      process.env["TAVERN_DATA"] || process.env["DATA"] || resolve(import.meta.dirname, "../../.dev"),
    )
    const mediaRoot = resolve(dataRoot, "media")
    const session = () => (server.environments["ssr"] as RunnableDevEnvironment).runner.import<Session>(entry)
    const http = server.httpServer
    let withdraw: (() => void) | undefined
    let closed = false
    http?.once("listening", () => {
      const at = http.address()
      if (!at || typeof at === "string") return
      void session()
        .then(async ({ announce }) => {
          if (closed) return
          withdraw = await announce(at, server.config.server.https ? "https" : "http")
          if (closed) withdraw()
        })
        .catch((e: unknown) =>
          server.config.logger.warn(
            `tavern: the dev session did not load, so it is not announced: ${e instanceof Error ? e.message : String(e)}`,
          ),
        )
    })
    http?.once("close", () => {
      closed = true
      withdraw?.()
    })
    server.middlewares.use("/__dev-media-sw.js", (_req, res) => {
      res
        .writeHead(200, {
          "content-type": "application/javascript; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(DEV_MEDIA_SW)
    })
    server.middlewares.use("/__dev-media", async (req, res) => {
      const rawUrl = req.url ?? "/"
      const q = rawUrl.indexOf("?")
      const rawPath = q >= 0 ? rawUrl.slice(0, q) : rawUrl
      let decoded: string
      try {
        decoded = decodeURIComponent(rawPath)
      } catch {
        res.writeHead(400).end()
        return
      }
      const rel = normalize(decoded).replace(/^[/\\]+/, "")
      const target = resolve(mediaRoot, rel)
      if (target !== mediaRoot && !target.startsWith(mediaRoot + sep)) {
        res.writeHead(403).end()
        return
      }
      try {
        const info = await stat(target)
        if (!info.isFile()) {
          res.writeHead(404).end()
          return
        }
        const etag = `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`
        if (req.headers["if-none-match"] === etag) {
          res.writeHead(304, { etag, "cache-control": "public, max-age=3600" }).end()
          return
        }
        const bytes = await readFile(target)
        const mime = MEDIA_MIME[extname(target).toLowerCase()] ?? "application/octet-stream"
        res
          .writeHead(200, {
            "content-type": mime,
            "content-length": bytes.byteLength,
            "cache-control": "public, max-age=3600",
            etag,
          })
          .end(bytes)
      } catch {
        res.writeHead(404).end()
      }
    })
    server.middlewares.use("/api", async (req, res) => {
      try {
        const { handler } = await session()
        await handler(req, res)
      } catch (e) {
        res
          .writeHead(500, { "content-type": "text/plain" })
          .end(e instanceof Error ? (e.stack ?? e.message) : String(e))
      }
    })
  },
})

// Brand glyphs: `~icons/lobe/<slug>` is one mono LobeHub brand SVG (MIT, @lobehub/icons-static-svg), read from disk
// per named import (src/family.tsx). UI chrome icons come from `kubai-icons/line` + `src/icons-custom.ts` (src/icons.tsx).
const lobe = FileSystemIconLoader(resolve(import.meta.dirname, "node_modules/@lobehub/icons-static-svg/icons"))
// A shared helper may pull host codecs into the browser even when the client itself uses only type imports.
const browserIdModules = new Set(
  ["runtime", "provider"].map((pkg) => resolve(import.meta.dirname, "../", pkg, "src/ids.ts")),
)
const typeOnlyIds = (): Plugin => ({
  name: "tavern-type-only-ids",
  apply: "build",
  generateBundle(_, output) {
    for (const chunk of Object.values(output)) {
      if (chunk.type !== "chunk") continue
      for (const [id, module] of Object.entries(chunk.modules)) {
        if (browserIdModules.has(id) && module.renderedLength > 0)
          this.error(`Browser bundle includes ${module.renderedLength} bytes from ${id}`)
      }
    }
  },
})

// Browser chunks never validate schemas at runtime (the server owns validation). Wrapping top-level
// `const X = Schema.*` declarations in a pure IIFE lets Rolldown tree-shake unused schemas out of
// runtime/provider helpers while preserving identical runtime semantics for any schema that is used.
const wrapPureSchemas = (code: string): string | null => {
  const wrapRange = (
    src: string,
    re: RegExp,
    isClass: boolean,
    build: (match: RegExpExecArray, expr: string) => { start: number; replacement: string },
  ): string | null => {
    let out = ""
    let i = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(src))) {
      const exprStart = m.index + m[0].length - m[2].length
      let p = exprStart
      let depth = 0
      let quote = ""
      let escaped = false
      let sawClassBody = false
      const regexAllowedBefore = (idx: number): boolean => {
        let j = idx - 1
        while (j >= 0 && /\s/.test(src[j])) j--
        if (j < 0) return true
        const prev = src[j]
        if ("([{:;,=!?&|^~+-*%<>".includes(prev)) return true
        let k = j
        while (k >= 0 && /[A-Za-z0-9_$]/.test(src[k])) k--
        const word = src.slice(k + 1, j + 1)
        return (
          word === "return" || word === "case" || word === "typeof" || word === "void" || word === "in" || word === "of"
        )
      }
      while (p < src.length) {
        const ch = src[p]
        if (quote) {
          if (escaped) escaped = false
          else if (ch === "\\") escaped = true
          else if (ch === quote) quote = ""
        } else if (ch === "/" && src[p + 1] === "/") {
          p = src.indexOf("\n", p + 2)
          if (p < 0) {
            p = src.length
            break
          }
          if (!isClass && depth === 0) break
        } else if (ch === "/" && src[p + 1] === "*") {
          const end = src.indexOf("*/", p + 2)
          p = end < 0 ? src.length : end + 1
        } else if (ch === "/" && regexAllowedBefore(p)) {
          // Skip regex literal so quotes/brackets inside `/.../` do not corrupt brace/paren balancing.
          p++
          let inClass = false
          while (p < src.length) {
            const rc = src[p]
            if (rc === "\\") {
              p += 2
              continue
            }
            if (rc === "[") inClass = true
            else if (rc === "]") inClass = false
            else if (rc === "/" && !inClass) break
            else if (rc === "\n") break
            p++
          }
        } else if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch
        } else if (ch === "(" || ch === "[" || ch === "{") {
          if (isClass && ch === "{" && depth === 0) sawClassBody = true
          depth++
        } else if (ch === ")" || ch === "]" || ch === "}") {
          depth--
          if (isClass && sawClassBody && depth === 0) {
            p++
            break
          }
        } else if (!isClass && depth === 0 && (ch === ";" || ch === "\n")) {
          break
        }
        p++
      }
      const expr = src.slice(exprStart, p)
      const { start, replacement } = build(m, expr)
      out += src.slice(i, start) + replacement
      i = p
      re.lastIndex = p
    }
    return i === 0 ? null : out + src.slice(i)
  }
  const constWrapped = wrapRange(
    code,
    /(?:^|\n)((?:export\s+)?const\s+[A-Za-z0-9_$]+\s*=\s*)(Schema\.|\{)/g,
    false,
    (m, expr) => {
      if (m[2] === "{" && !expr.includes("Schema.")) {
        return { start: m.index + m[0].length - m[2].length, replacement: expr }
      }
      return {
        start: m.index + m[0].length - m[2].length,
        replacement: `/*#__PURE__*/ (() => (${expr}))()`,
      }
    },
  )
  const mid = constWrapped ?? code
  const classWrapped = wrapRange(
    mid,
    /(?:^|\n)(export\s+)?(class\s+([A-Za-z0-9_$]+)\s+extends\s+Schema\.)/g,
    true,
    (m, expr) => ({
      start: m.index + (m[0].startsWith("\n") ? 1 : 0),
      replacement: `${m[1] ?? ""}const ${m[3]} = /*#__PURE__*/ (() => (${expr}))()`,
    }),
  )
  return classWrapped ?? constWrapped
}
const pureSchemas = (): Plugin => ({
  name: "tavern-pure-schemas",
  apply: "build",
  transform(code, id) {
    if (!/\/(?:runtime|provider)\/src\/[^/]+\.ts$/.test(id) || !code.includes("Schema.")) return null
    const next = wrapPureSchemas(code)
    return next ? { code: next, map: null } : null
  },
})

export default defineConfig({
  plugins: [
    tailwindcss(),
    solid(),
    Icons({ compiler: "solid", scale: 1, customCollections: { lobe } }),
    api(),
    typeOnlyIds(),
    pureSchemas(),
  ],
  // The reader receives a checked tree. Authoring parsers only run when a host compiles a template.
  build: {
    rolldownOptions: {
      treeshake: {
        moduleSideEffects: [
          {
            test: /\/(?:runtime|provider)\/src\/(?:ids|card|layer|theater|state(?:-[a-z-]+)?|storage|context|fragment|providers|decision|decision-thresholds|fault|preview|view-template|view-shell|request|projection|lore|names|media|cond|canonical-json|pack-assets|pack-check|polish|starter-pack|workshop|rejected|sse|sse-stream|proxy|url|stage|stage-tool|decide|compat-schema|stage-state|session|api)\.ts$/,
            sideEffects: false,
          },
        ],
      },
    },
  },
  // one copy of the core in dev, shared by the app and @ui-sdk/solid
  optimizeDeps: { exclude: ["@ui-sdk/core"] },
})
