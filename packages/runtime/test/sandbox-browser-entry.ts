import { prepareSandbox } from "../src/sandbox/index.ts"

async function smoke() {
  const bytes = await (await fetch("/quickjs.wasm")).arrayBuffer()
  const sandbox = await prepareSandbox(bytes, { worker: () => new Worker("/worker.js", { type: "module" }) })
  const pure = sandbox.preparePure("let n=0; export function derive(x:number){return [x, ++n, Math.random()]}")
  const fold = () => pure("derive", [20], { seed: 42 })
  const one = fold()
  pure("derive", [40], { seed: 9 })
  const result = []
  for (const launcher of ["inline", "worker"] as const) {
    const run = (source: string) =>
      sandbox.runCodeMode(
        source,
        {
          "history.search": () => document.title,
        },
        new AbortController().signal,
        { launcher, cpuMs: 200 },
      )
    const { value } = await run(
      "const title: string = await host.history.search(); return [title, typeof document, typeof fetch];",
    )
    let stalled = ""
    try {
      await run("await new Promise(() => {})")
    } catch (e) {
      stalled = String(e)
    }
    result.push({ value, stalled })
  }
  return { one, again: fold(), result }
}

void smoke().then(
  (data) => fetch("/result", { method: "POST", body: JSON.stringify(data) }),
  (cause) => fetch("/result", { method: "POST", body: JSON.stringify({ error: String(cause) }) }),
)
