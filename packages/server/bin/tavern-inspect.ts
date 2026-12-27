#!/usr/bin/env bun
// `tavern inspect` alone, without the tavern: the same command from the same modules (src/inspect/), its own reading of
// the command line. Runs under Bun or Node, and compiles to a native program of a few megabytes:
//   scriptc build packages/server/bin/tavern-inspect.ts --strip --node-islands=off -o tavern-inspect
// Exit codes as the tavern's: 0 done, 1 the file cannot answer, 2 the command line is wrong.
import process from "node:process"
import { inspect } from "../src/inspect/inspect.ts"
import { Refusal } from "../src/inspect/raw.ts"
import { requestOf, USAGE } from "../src/inspect/request.ts"

const count = (flag: string, value: string | undefined): number => {
  if (value === undefined || !/^\d+$/.test(value)) throw new Refusal("inspect-usage", `${flag} takes a number`)
  return Number(value)
}

const answered = (argv: readonly string[]): string => {
  const words: string[] = []
  let json = false
  let full = false
  let head = false
  let failed = false
  let limit: number | null = null
  let story: number | null = null
  let chat: number | null = null
  let plain = false // after `--`, everything is a word
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (plain || !arg.startsWith("-")) {
      words.push(arg)
      continue
    }
    const eq = arg.indexOf("=")
    const flag = eq < 0 ? arg : arg.slice(0, eq)
    const value = (): string | undefined => (eq < 0 ? argv[++i] : arg.slice(eq + 1))
    if (flag === "--") plain = true
    else if (flag === "-h" || flag === "--help") return `${USAGE}\n`
    else if (flag === "--json") json = true
    else if (flag === "--full") full = true
    else if (flag === "--head") head = true
    else if (flag === "--failed") failed = true
    else if (flag === "--limit") limit = count(flag, value())
    else if (flag === "--story") story = count(flag, value())
    else if (flag === "--chat") chat = count(flag, value())
    else throw new Refusal("inspect-usage", `no flag ${flag}`)
  }
  if (!words.length) throw new Refusal("inspect-usage", "no file given")
  return inspect(words[0], requestOf(words.slice(1), { json, full, head, failed, limit, story, chat }))
}

const argv = process.argv.slice(2)
try {
  process.stdout.write(answered(argv))
} catch (e) {
  if (!(e instanceof Refusal)) throw e
  const next = e.code === "inspect-usage" ? "tavern-inspect --help" : ""
  process.stderr.write(
    argv.includes("--json")
      ? `${JSON.stringify({ error: { code: e.code, message: e.message, next } })}\n`
      : `${e.message}${next ? `\n> ${next}` : ""}\n`,
  )
  process.exitCode = e.code === "inspect-usage" ? 2 : 1
}
