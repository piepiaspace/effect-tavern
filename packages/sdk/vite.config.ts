// The SDK as a library (`vp pack`): one module and its types per public subpath, with the runtime, the provider and
// what they run on (the patched QuickJS among them) bundled in, and `effect` left to the caller, whose Effect values the
// Effect faces share. `build.ts` writes the published package around it.
import { defineConfig } from "vite-plus"
import pkg from "./package.json" with { type: "json" }

/** `effect` and its subpaths stay the caller's. */
const effect = /^effect(?:\/|$)/

export default defineConfig({
  pack: {
    entry: Object.fromEntries(
      Object.entries(pkg.exports).map(([path, source]) => [path === "." ? "index" : path.slice(2), source]),
    ),
    outDir: "dist",
    platform: "browser",
    target: "es2023",
    dts: true,
    tsconfig: "tsconfig.build.json",
    report: false,
    deps: {
      neverBundle: [effect],
      alwaysBundle: (id) => !effect.test(id),
      dts: { neverBundle: [effect], alwaysBundle: (id) => !effect.test(id) },
    },
  },
})
