// The SDK as a library (`vp pack`): one module and its types per public subpath, with the runtime, the provider and
// what they run on (the patched QuickJS among them) bundled in, and `effect` left to the caller, whose Effect values the
// Effect faces share. `build.ts` writes the published package around it.
import { defineConfig } from "vite-plus"
import type { PackUserConfig } from "vite-plus/pack"
import pkg from "./package.json" with { type: "json" }

/** `effect` and its subpaths stay the caller's. */
const effect = /^effect(?:\/|$)/

const shared: PackUserConfig = {
  entry: Object.fromEntries(
    Object.entries(pkg.exports).map(([path, source]) => [path === "." ? "index" : path.slice(2), source]),
  ),
  outDir: "dist",
  platform: "browser",
  target: "es2023",
  tsconfig: "tsconfig.build.json",
  report: false,
  deps: {
    neverBundle: [effect],
    alwaysBundle: (id) => !effect.test(id),
    dts: { neverBundle: [effect], alwaysBundle: (id) => !effect.test(id) },
  },
}

// The modules and their types are two builds. In one, an entry's types are emitted only if the bundler already knows it
// as an entry when it loads it; one that another entry imports (`context` and `context/effect`) may load first as that
// import, and its `.d.ts` is then missing now and then. On their own, the types are the entries.
export default defineConfig({
  pack: [
    { ...shared, dts: false },
    { ...shared, dts: { dtsOnly: true } },
  ],
})
