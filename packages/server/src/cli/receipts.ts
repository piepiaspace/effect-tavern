// `tavern receipts`: the writes the catalog left with a receipt (runtime catalog/writes.ts), newest first, on the tavern
// the command reaches, the same as `GET /receipts`: a conversation's (`--chat`), a setting's (`--target kind/id`, or
// `routing`), or every one. `tavern receipts undo <id>` puts the setting back as it was before that write, the same as
// `POST /receipts/:id/undo`: refused when the setting changed since, so a later hand edit is never overwritten. The
// player's own undo, no model needed.
import type { ReceiptView } from "@effect-tavern/runtime/src/catalog/receipt.ts"
import { Effect, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { CliHost } from "../cli-host.ts"
import type { Config, World } from "./config.ts"

type Hosted<R> = (f: (host: CliHost, c: Config) => Promise<void>) => Effect.Effect<void, unknown, R>

const when = (ms: number) => new Date(ms).toISOString().replace("T", " ").slice(0, 16)
const target = (v: ReceiptView) =>
  v.receipt.targetKind === "routing" ? "routing" : `${v.receipt.targetKind}/${v.receipt.targetId}`
/** One receipt as a person reads it: its id, when, what, its standing, then each change on its own line. */
export const receiptLines = (v: ReceiptView): string[] => [
  `${v.receipt.id}  ${when(v.receipt.createdAt)}  ${target(v)}  ${v.standing}  ${v.receipt.summary}`,
  ...v.changes.map(
    (c) =>
      `    ${c.path || "/"}: ${c.before === undefined ? "-" : JSON.stringify(c.before)} -> ${c.after === undefined ? "-" : JSON.stringify(c.after)}`,
  ),
]

export const receiptsCommand = <R>(world: World, hosted: Hosted<R>) => {
  const out = (s: string) => world.out.write(`${s}\n`)
  const undo = Command.make(
    "undo",
    { id: Argument.String("id").pipe(Argument.withDescription("the receipt's id")) },
    ({ id }) =>
      hosted(async (host, c) => {
        const v = await host.undo(id)
        out(c.json ? JSON.stringify(v) : receiptLines(v).join("\n"))
      }),
  ).pipe(Command.withDescription("Put a setting back as it was before the write a receipt names"))
  return Command.make(
    "receipts",
    {
      chat: Flag.Int("chat").pipe(Flag.withDescription("a conversation's receipts"), Flag.optional),
      target: Flag.String("target").pipe(
        Flag.withDescription("a setting's receipts: kind/id (provider, hat, pack, persona, card), or routing"),
        Flag.optional,
      ),
    },
    ({ chat, target: named }) =>
      hosted(async (host, c) => {
        const { receipts } = await host.receipts({
          ...(Option.isSome(chat) && { conversation: String(chat.value) }),
          ...(Option.isSome(named) && { target: named.value }),
        })
        out(
          c.json
            ? JSON.stringify(receipts)
            : receipts.length
              ? receipts.flatMap(receiptLines).join("\n")
              : "No receipts",
        )
      }),
  ).pipe(
    Command.withDescription("List the writes left with a receipt, newest first, and undo one"),
    Command.withSubcommands([undo]),
  )
}
