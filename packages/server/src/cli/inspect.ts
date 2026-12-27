// `tavern inspect`: a story's or a chat's backup, a turn log or a library someone sent, read offline (../inspect/).
// `tavern doctor` asks how this machine and its tavern are; this asks what one file holds. It opens no library of its
// own, reaches no tavern and writes nothing. What it refuses is worded by the terminal's tables like any failure.
import { Option, type Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { inspect } from "../inspect/inspect.ts"
import { Refusal } from "../inspect/raw.ts"
import { requestOf, USAGE } from "../inspect/request.ts"
import type { Config, World } from "./config.ts"
import { Failed } from "./failed.ts"

type Task<R> = (f: (c: Config) => Promise<void>) => Effect.Effect<void, unknown, R>

const flag = (name: string, what: string) =>
  Flag.Boolean(name).pipe(Flag.withDefault(false), Flag.withDescription(what))
const count = (name: string, what: string) => Flag.Int(name).pipe(Flag.withDescription(what), Flag.optional)

export const inspectCommand = <R>(world: World, task: Task<R>, at: (file: string) => string) =>
  Command.make(
    "inspect",
    {
      file: Argument.String("file").pipe(Argument.withDescription("a backup .json, turns.jsonl or tavern.db")),
      words: Argument.String("command").pipe(
        Argument.withDescription("summary (the default), tree, turn, failed, search, blobs or blob, and its words"),
        Argument.variadic(),
      ),
      head: flag("head", "tree: the head's line alone"),
      failed: flag("failed", "tree: the branches with a failed, cut off or stopped turn"),
      full: flag("full", "texts whole, and every node of a tree"),
      limit: count("limit", "how many a list shows (0: all)"),
      story: count("story", "one story of a library or a log"),
      chat: count("chat", "one free chat of a library or a log"),
    },
    ({ file, words, head, failed, full, limit, story, chat }) =>
      task(async (c) => {
        const path = at(file)
        try {
          const request = requestOf(words, {
            json: c.json,
            head,
            failed,
            full,
            limit: Option.getOrNull(limit),
            story: Option.getOrNull(story),
            chat: Option.getOrNull(chat),
          })
          world.out.write(inspect(path, request))
        } catch (e) {
          throw e instanceof Refusal ? new Failed({ code: e.code, message: e.message, file: path }) : e
        }
      }),
  ).pipe(
    Command.withDescription(USAGE),
    Command.withShortDescription("Read a story or chat backup, a turn log or a library file offline"),
  )
