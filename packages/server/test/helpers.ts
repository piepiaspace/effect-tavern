import { Effect, Stream } from "effect"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Library, PublicEvent } from "../src/library.ts"
import { handle } from "../src/serve.ts"
import { listen } from "../src/listener.ts"

export async function withTempDir<T>(prefix: string, fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function withServer<T>(
  lib: Library,
  fn: (base: string, server: ReturnType<typeof listen>) => T | Promise<T>,
): Promise<T> {
  const server = listen(handle(lib), "127.0.0.1", 0)
  try {
    return await fn(`http://127.0.0.1:${server.port}`, server)
  } finally {
    await server.stop(true)
  }
}

export const parseSse = <T = unknown>(text: string): { event: string; data: T }[] =>
  text
    .split("\n\n")
    .filter((block) => block.includes("\ndata: "))
    .map((block) => {
      const [ev, data] = block.split("\n")
      return { event: ev.slice(7), data: JSON.parse(data.slice(6)) as T }
    })

export const collect = <A = PublicEvent>(stream: Stream.Stream<A>) =>
  Effect.runPromise(Stream.runCollect(stream)).then((es) => [...es])

export const wired = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown
