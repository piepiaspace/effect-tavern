import { installDiagnosticsBridge } from "@solidjs/diagnostics/browser"
import { defects } from "./settle.ts"

const rawFetch = globalThis.fetch.bind(globalThis)

export type FixtureHelpers = {
  readonly failures: string[]
  readonly check: (ok: unknown, why: string) => void
  readonly post: typeof globalThis.fetch
}

export type FixtureRunOptions = {
  readonly endpoint?: string
  readonly snapshot?: () => unknown
}

export function createBrowserFixture(options?: {
  readonly diagnostics?: boolean
  readonly begin?: Parameters<ReturnType<typeof installDiagnosticsBridge>["begin"]>[0]
  readonly prefix?: string
  readonly post?: typeof globalThis.fetch
}) {
  const bridge = options?.diagnostics === false ? undefined : installDiagnosticsBridge()
  bridge?.begin(options?.begin)
  const failures: string[] = []
  const check = (ok: unknown, why: string) => {
    if (!ok) failures.push(options?.prefix ? `${options.prefix}: ${why}` : why)
  }
  const post = options?.post ?? rawFetch
  const run = (body: () => Promise<void> | void, runOptions?: FixtureRunOptions) => {
    void (async () => {
      try {
        await body()
        if (bridge) {
          const found = defects(bridge.end().diagnostics)
          if (found.length > 0) failures.push(`unexpected Solid diagnostics: ${JSON.stringify(found)}`)
        }
      } catch (e) {
        failures.push(e instanceof Error ? (e.stack ?? e.message) : String(e))
      }
      const result = {
        failures,
        snapshot: runOptions?.snapshot ? runOptions.snapshot() : [],
      }
      Object.assign(globalThis, { fixture: { result } })
      if (location.protocol !== "file:") {
        await post(runOptions?.endpoint ?? "/result", { method: "POST", body: JSON.stringify(result) })
      }
    })()
  }
  return { failures, check, post, run }
}

export function runBrowserFixture(
  body: (helpers: FixtureHelpers) => Promise<void> | void,
  options?: FixtureRunOptions & {
    readonly diagnostics?: boolean
    readonly post?: typeof globalThis.fetch
  },
): void {
  const fixture = createBrowserFixture(options)
  fixture.run(() => body(fixture), options)
}
