// The texts sent along the line being read, in a story's and a conversation's head: how many, and in its popover each with
// its turn and size, opened in place or taken off its turn for good (the turn keeps its words).
import type { NodeId, ObjectId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { attachmentBytes, type PromptInput, type TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createMemo, createSignal, For, Show } from "solid-js"
import { registry } from "./atom.ts"
import { chatText, type LoadText, storyText } from "./attachment-wire.ts"
import { read } from "./bridge.ts"
import { formatBytes } from "./bytes.ts"
import { held, line as chatLine, running } from "./chat-state.ts"
import { ask } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Attach, Back, Trash } from "./icons.tsx"
import { stories } from "./library.ts"
import { path } from "./reading-line.ts"
import { req } from "./route.ts"
import { titleOf } from "./text-attachments.ts"
import { TextBody } from "./text-cards.tsx"
import { notify } from "./toast.ts"
import { log, revision, working } from "./turn-state.ts"

export interface Sent {
  readonly node: NodeId
  readonly turn: number
  readonly hash: ObjectId
  readonly item: TextAttachment
}
const keyOf = (s: Sent): string => `${s.node}/${s.hash}/${s.item.name}/${s.turn}`
const createSent = (line: () => readonly { readonly id: NodeId; readonly input: PromptInput }[]) =>
  createMemo(
    () =>
      line().flatMap(({ id, input }, i) =>
        (input.attachments ?? []).flatMap((item): Sent[] =>
          item.hash ? [{ node: id, turn: i + 1, hash: item.hash, item }] : [],
        ),
      ),
    { equals: (a, b) => a.length === b.length && a.every((s, i) => s.turn === b[i].turn && keyOf(s) === keyOf(b[i])) },
  )

export const AttachmentsKey = (props: {
  sent: readonly Sent[]
  /** A run may be reading them. */
  busy: boolean
  small?: boolean
  load: LoadText
  remove: (node: NodeId, hash: ObjectId) => Promise<void>
}) => {
  const [opened, setOpened] = createSignal<Sent>()
  const [removing, setRemoving] = createSignal(false)
  const remove = ({ node, hash }: Sent) => {
    setRemoving(true)
    void props
      .remove(node, hash)
      .catch(() => notify.error(t("common.deleteFailed")))
      .finally(() => setRemoving(false))
  }
  return (
    <Show when={props.sent.length > 0}>
      <Popover presentation="auto" onOpenChange={(open) => open && setOpened(undefined)}>
        <PopoverTrigger
          class={{ "attach-key": true, sm: !!props.small }}
          aria-label={t("attachments.manage", { n: props.sent.length })}
          data-tip={t("attachments.title")}
        >
          <Attach aria-hidden="true" />
          <span class="tabular-nums">{props.sent.length}</span>
        </PopoverTrigger>
        <PopoverContent
          class="attach-pop"
          aria-label={t("attachments.title")}
          side="bottom"
          align="end"
          sideOffset={8}
          collisionPadding={12}
        >
          <Show
            when={opened()}
            fallback={
              <ul class="scroller">
                <For each={props.sent} keyed={keyOf}>
                  {(s) => (
                    <li class="attach-row">
                      <button type="button" class="attach-open" onClick={() => setOpened(s())}>
                        <span class="title">{titleOf(s().item)}</span>
                        <span class="meta">
                          {t("common.turnN", { n: s().turn })} · {formatBytes(attachmentBytes(s().item))}
                        </span>
                      </button>
                      <button
                        type="button"
                        class="icon sm"
                        aria-label={t("attachments.remove", {
                          title: `${titleOf(s().item)} · ${t("common.turnN", { n: s().turn })}`,
                        })}
                        disabled={props.busy || removing()}
                        onClick={() => {
                          const at = s()
                          ask(t("attachments.confirmRemove", { title: titleOf(at.item) }), () => remove(at))
                        }}
                      >
                        <Trash />
                      </button>
                    </li>
                  )}
                </For>
              </ul>
            }
          >
            {(s) => (
              <>
                <div class="attach-row">
                  <button
                    type="button"
                    class="icon sm"
                    aria-label={t("common.back")}
                    onClick={() => setOpened(undefined)}
                  >
                    <Back />
                  </button>
                  <span class="title">{titleOf(s().item)}</span>
                </div>
                <div class="scroller whole" data-selectable>
                  <TextBody item={s().item} load={props.load} />
                </div>
              </>
            )}
          </Show>
        </PopoverContent>
      </Popover>
    </Show>
  )
}

export const StoryAttachmentsKey = (props: { small?: boolean }) => {
  const line = read(path)
  const busy = read(working)
  const sent = createSent(line)
  const remove = async (node: NodeId, hash: ObjectId) => {
    const id = registry.get(stories)!.current!
    const left = await req("DELETE /stories/:id/nodes/:node/attachments/:hash", { params: { id, node, hash } })
    if (registry.get(stories)?.current !== id) return // node ids are each story's own
    registry.update(log, (l) => (l.nodes.has(node) ? L.replace(l, left.node)[0] : l))
    registry.set(revision, left.revision)
  }
  return <AttachmentsKey sent={sent()} busy={busy()} small={props.small} load={storyText} remove={remove} />
}

export const ChatAttachmentsKey = () => {
  const line = read(chatLine)
  const busy = read(running)
  const sent = createSent(line)
  const remove = async (node: NodeId, hash: ObjectId) => {
    const { id } = registry.get(held)!
    const left = await req("DELETE /chats/:id/nodes/:node/attachments/:hash", { params: { id, node, hash } })
    registry.update(held, (h) =>
      h?.id === id && h.log.nodes.has(node)
        ? { ...h, log: L.replace(h.log, left.node)[0], revision: left.revision }
        : h,
    )
  }
  return <AttachmentsKey sent={sent()} busy={busy()} small load={chatText} remove={remove} />
}
