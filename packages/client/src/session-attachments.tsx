// Session-level attachment manager in the topbar: lists persisted attachments across turns with size, turn number,
// on-demand full-text preview, and single-item removal that reclaims its CAS blob without altering turn prose.
import type { NodeId, ObjectId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import * as L from "@effect-tavern/runtime/src/log.ts"
import { attachmentBytes, attachmentExcerpt, type TextAttachment } from "@effect-tavern/runtime/src/prompt-input.ts"
import { Popover, PopoverContent, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createMemo, createSignal, For, Show } from "solid-js"
import { registry } from "./atom.ts"
import { chatAttachment, removeChatAttachment, removeStoryAttachment, storyAttachment } from "./attachment-wire.ts"
import { read } from "./bridge.ts"
import { held, line as chatLine, running as chatRunning } from "./chat-state.ts"
import { t } from "./i18n.ts"
import { Attach, Back, Trash } from "./icons.tsx"
import { stories } from "./library.ts"
import { path as storyPath } from "./reading-line.ts"
import { formatBytes, titleOf } from "./text-attachments.ts"
import { notify } from "./toast.ts"
import { log as storyLog, revision as storyRevision, working as storyWorking } from "./turn-state.ts"

interface Entry {
  readonly key: string
  readonly nodeId: NodeId
  readonly turn: number
  readonly hash: ObjectId
  readonly attachment: TextAttachment
}

const sameEntries = (a: readonly Entry[], b: readonly Entry[]): boolean =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i]
    return x.key === y.key && x.turn === y.turn && x.attachment === y.attachment
  })

const collectEntries = (
  nodes: readonly { readonly id: NodeId; readonly input?: { readonly attachments?: readonly TextAttachment[] } }[],
): Entry[] => {
  const out: Entry[] = []
  let turn = 0
  for (const n of nodes) {
    turn++
    const list = n.input?.attachments
    if (!list?.length) continue
    for (const a of list) {
      if (!a.hash) continue
      out.push({ key: `${n.id}:${a.hash}:${a.name}`, nodeId: n.id, turn, hash: a.hash, attachment: a })
    }
  }
  return out
}

const AttachmentManager = (props: {
  entries: readonly Entry[]
  busy: boolean
  small?: boolean
  load: (hash: ObjectId) => Promise<string>
  remove: (nodeId: NodeId, hash: ObjectId) => Promise<void>
}) => {
  const [preview, setPreview] = createSignal<{
    readonly entry: Entry
    readonly text?: string
    readonly loading: boolean
    readonly failed: boolean
  } | null>(null)
  const [removing, setRemoving] = createSignal<string | null>(null)

  const openPreview = (entry: Entry) => {
    if (entry.attachment.text !== undefined) {
      setPreview({ entry, text: entry.attachment.text, loading: false, failed: false })
      return
    }
    setPreview({ entry, loading: true, failed: false })
    void props.load(entry.hash).then(
      (text) =>
        setPreview((cur) => (cur?.entry.key === entry.key ? { entry, text, loading: false, failed: false } : cur)),
      () => setPreview((cur) => (cur?.entry.key === entry.key ? { entry, loading: false, failed: true } : cur)),
    )
  }

  const doRemove = (entry: Entry) => {
    if (props.busy || removing()) return
    setRemoving(entry.key)
    void props
      .remove(entry.nodeId, entry.hash)
      .then(
        () => {
          if (preview()?.entry.key === entry.key) setPreview(null)
          notify.info(t("attachments.removed"))
        },
        () => notify.error(t("common.deleteFailed")),
      )
      .finally(() => setRemoving(null))
  }

  return (
    <Show when={props.entries.length > 0}>
      <Popover presentation="auto" onOpenChange={(open) => !open && setPreview(null)}>
        <PopoverTrigger
          class={{ "attach-key": true, sm: !!props.small }}
          aria-label={t("attachments.manage", { n: props.entries.length })}
          data-tip={t("attachments.manage", { n: props.entries.length })}
        >
          <Attach aria-hidden="true" />
          <span class="tabular-nums">{props.entries.length}</span>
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
            when={preview()}
            fallback={
              <div class="attach-list scroller">
                <For each={props.entries} keyed={(e) => e.key}>
                  {(entry) => (
                    <div class="attach-row">
                      <button type="button" class="attach-open" onClick={() => openPreview(entry())}>
                        <span class="attach-name truncate">{titleOf(entry().attachment)}</span>
                        <span class="attach-meta tabular-nums">
                          {t("attachments.turnMeta", {
                            turn: entry().turn,
                            size: formatBytes(attachmentBytes(entry().attachment)),
                          })}
                        </span>
                      </button>
                      <button
                        type="button"
                        class="icon sm"
                        aria-label={t("attachments.removeNamed", { title: titleOf(entry().attachment) })}
                        disabled={props.busy || removing() !== null}
                        onClick={() => doRemove(entry())}
                      >
                        <Trash />
                      </button>
                    </div>
                  )}
                </For>
              </div>
            }
          >
            {(p) => (
              <div class="attach-preview">
                <div class="attach-preview-head">
                  <button type="button" class="icon sm" aria-label={t("common.back")} onClick={() => setPreview(null)}>
                    <Back />
                  </button>
                  <span class="attach-name truncate">{titleOf(p().entry.attachment)}</span>
                  <span class="attach-meta tabular-nums">{formatBytes(attachmentBytes(p().entry.attachment))}</span>
                </div>
                <div class="scroller attach-preview-body" data-selectable>
                  <Show
                    when={p().text !== undefined}
                    fallback={
                      p().failed
                        ? t("common.loadFailed")
                        : p().loading
                          ? t("common.loading")
                          : attachmentExcerpt(p().entry.attachment)
                    }
                  >
                    {p().text}
                  </Show>
                </div>
              </div>
            )}
          </Show>
        </PopoverContent>
      </Popover>
    </Show>
  )
}

export const StoryAttachmentsKey = (props: { small?: boolean }) => {
  const lib = read(stories)
  const line = read(storyPath)
  const busy = read(storyWorking)
  const storyId = () => lib()?.current ?? null
  const entries = createMemo(() => collectEntries(line()), { equals: sameEntries })
  const load = (hash: ObjectId) => {
    const id = registry.get(stories)?.current
    return id != null ? storyAttachment(id, hash) : Promise.reject(new Error())
  }
  const remove = (nodeId: NodeId, hash: ObjectId): Promise<void> => {
    const id = registry.get(stories)?.current
    if (id == null) return Promise.resolve()
    return removeStoryAttachment(id, nodeId, hash).then((res) => {
      registry.update(storyLog, (cur) => (cur.nodes.has(res.node.id) ? L.replace(cur, res.node)[0] : cur))
      registry.set(storyRevision, res.revision)
    })
  }
  return (
    <Show when={storyId() !== null && entries().length > 0}>
      <AttachmentManager entries={entries()} busy={busy()} small={props.small} load={load} remove={remove} />
    </Show>
  )
}

export const ChatAttachmentsKey = (props: { chatId: StoryId | undefined }) => {
  const turns = read(chatLine)
  const busy = read(chatRunning)
  const entries = createMemo(() => collectEntries(turns()), { equals: sameEntries })
  const load = (hash: ObjectId) => {
    const id = props.chatId
    return id !== undefined ? chatAttachment(id, hash) : Promise.reject(new Error())
  }
  const remove = (nodeId: NodeId, hash: ObjectId): Promise<void> => {
    const id = props.chatId
    if (id === undefined) return Promise.resolve()
    return removeChatAttachment(id, nodeId, hash).then((res) => {
      registry.update(held, (cur) =>
        cur && cur.id === id && cur.log.nodes.has(res.node.id)
          ? { ...cur, log: L.replace(cur.log, res.node)[0], revision: res.revision }
          : cur,
      )
    })
  }
  return (
    <Show when={props.chatId !== undefined && entries().length > 0}>
      <AttachmentManager entries={entries()} busy={busy()} small load={load} remove={remove} />
    </Show>
  )
}
