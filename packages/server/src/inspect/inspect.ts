// `tavern inspect`: one file someone sent, taken apart offline. It stands on node:fs, node:path and node:sqlite alone, so
// the same modules run under the tavern's own command (bin/tavern.ts) and as a small native program
// (bin/tavern-inspect.ts, compiled by scriptc); types come from the runtime and the writers, code does not
// (vite.config.ts holds both to it).
import { blob, blobs } from "./blobs.ts"
import { tree } from "./branches.ts"
import { logAnswer } from "./log.ts"
import { messageOf, Refusal } from "./raw.ts"
import type { Asked, Request } from "./request.ts"
import { search } from "./search.ts"
import { openSource } from "./source.ts"
import { summary } from "./summary.ts"
import { failed, turn } from "./turn.ts"
import { answer } from "./request.ts"
import { factLines, heading } from "./print.ts"

const command = (asked: Asked): string => {
  switch (asked.request.command) {
    case "tree":
      return tree(asked)
    case "turn":
      return turn(asked)
    case "failed":
      return failed(asked)
    case "search":
      return search(asked)
    case "blobs":
      return blobs(asked)
    case "blob":
      return blob(asked)
    default:
      return summary(asked)
  }
}

/** What goes to stdout for `request` on the file at `path`; throws a `Refusal`. */
export const inspect = (path: string, request: Request): string => {
  const { about, tree: source, log } = openSource(path)
  if (log) return logAnswer(request, about, log)
  if (!source) {
    if (request.command !== "summary")
      throw new Refusal("not-in-file", "this JSON holds no tree: only summary reads it")
    const { bytes, facts, notes } = about
    return answer(request, about, { bytes, facts, notes }, () => [
      heading(about),
      ...notes.map((n) => `! ${n}`),
      ...factLines(facts),
    ])
  }
  try {
    return command({ request, about, source })
  } catch (e) {
    if (e instanceof Refusal) throw e
    throw new Refusal("file-unreadable", messageOf(e)) // a damaged page met on the way
  } finally {
    source.close()
  }
}
