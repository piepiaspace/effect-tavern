import { prepareBunSandbox } from "../src/sandbox-host.ts"

const sandbox = await prepareBunSandbox()
const result = await sandbox.runCodeMode(
  "return await host.history.search()",
  {
    "history.search": () => "binary-host",
  },
  new AbortController().signal,
  { launcher: "worker" },
)
console.log(result.value)
