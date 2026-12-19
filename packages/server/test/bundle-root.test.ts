// The compiled binary's assets sit at its root whichever entry a module is bundled under: `bun build --compile` flattens
// modules into the root, `--compile --aot` keeps each entry's directory (`bin/tavern.ts`, `src/sandbox-worker.ts`).
import assert from "node:assert/strict"
import { test } from "vite-plus/test"
import { bundleRoot } from "../src/cli/config.ts"

test("the bundle root is found from a module flattened or kept under its entry's directory", () => {
  assert.equal(bundleRoot("/$bunfs/root/tavern"), "/$bunfs/root")
  assert.equal(bundleRoot("/$bunfs/root/bin/tavern.ts"), "/$bunfs/root")
  assert.equal(bundleRoot("/$bunfs/root/src/sandbox-worker.ts"), "/$bunfs/root")
  assert.equal(bundleRoot("B:\\~BUN\\root\\bin\\tavern.ts"), "B:\\~BUN\\root")
  assert.equal(bundleRoot("/home/me/effect-tavern/packages/server/bin/tavern.ts"), undefined)
  assert.equal(bundleRoot("/home/me/rooted/$bunfs-ish/root/x.ts"), undefined)
})
