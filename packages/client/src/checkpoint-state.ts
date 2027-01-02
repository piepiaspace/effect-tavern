// The state behind the checkpoint's key (checkpoint-control.tsx): what the open panel has read of the working asset, and
// its writes, one at a time on an asset. A write goes by the revision the editor shows: where the shelf has moved on,
// nothing is kept or put back until the editor has read it.
import type { CheckpointStatus } from "@effect-tavern/runtime/src/api.ts"
import type { CheckpointConflict, CheckpointKind, NamedAnchor } from "@effect-tavern/runtime/src/storage.ts"
import { createEffect, createMemo, createSignal, onSettled, untrack } from "solid-js"
import * as Atom from "./atom.ts"
import { registry } from "./atom.ts"
import { formatTime } from "./clock.ts"
import {
  createAnchor,
  deleteAnchor,
  fetchAnchors,
  fetchCheckpoint,
  mutateCheckpoint,
  restoreAnchor,
  shownRevision,
} from "./checkpoint-wire.ts"
import { blurField } from "./controls.tsx"
import { heldNow, hold, release, unreadAsset } from "./held-assets.ts"
import { t, type Words, words } from "./i18n.ts"
import { milestoneNames, withMilestone } from "./milestone-names.ts"
import { errorText } from "./response.ts"
import { notify } from "./toast.ts"
import { pendingAssetWrite, reloadAsset, settleAssetWrites } from "./wire.ts"

export type FlushOutcome = { state: "clean" | "invalid" | "stale" }
export interface CheckpointSession {
  flush(): Promise<FlushOutcome>
  quiesce(): Promise<void>
  disarm(): void
  reload(): Promise<void>
  /** The revision of what the editor shows, once flushed; none when it cannot say. */
  rev(): string | undefined
}

type RowKind = "pack" | "persona"
export type CheckpointControlProps = {
  id: string
  watch: unknown
  small?: boolean
  onReload?: () => void
} & (
  | {
      kind: RowKind
      session?: never
      /** Whether a field still shows words whose save failed: a later save of another field says nothing of them. */
      unsaved: () => boolean
    }
  | { kind: "card" | "hat"; session: CheckpointSession; unsaved?: never }
)

function rowSession(kind: RowKind, id: string, unsaved: () => boolean): CheckpointSession {
  return {
    async flush() {
      blurField()
      return await pendingAssetWrite(kind, id).then(
        () => ({ state: unsaved() ? ("invalid" as const) : ("clean" as const) }),
        () => ({ state: "invalid" as const }),
      )
    },
    quiesce: () => settleAssetWrites(kind),
    disarm() {},
    reload: () => reloadAsset(kind, id),
    rev: () => shownRevision(kind, id),
  }
}

/** What waits for a yes: the working asset put back to its snapshot or to a milestone, a milestone deleted, or the
 *  editor's own unsaved words given up for what is on the shelf. */
type PutBack = { kind: "revert" } | { kind: "restore"; anchor: NamedAnchor }
export type Step = PutBack | { kind: "delete"; anchor: NamedAnchor } | { kind: "reread" }
type Act = Step | { kind: "pin" } | { kind: "save" }
type Asset = { readonly kind: CheckpointKind; readonly id: string }
/** What a flush found, or `behind`: the shelf has moved on from what the editor shows, so nothing is written over it, or
 *  kept of it, until the editor has read it. */
type Local = FlushOutcome["state"] | "behind"
export type PanelPhase = "loading" | "error" | "stale" | "reload-pending" | "ready"
type Job =
  | (Exclude<Act, { kind: "reread" }> & { of: CheckpointStatus })
  | { kind: "reread" }
  | { kind: "reload"; status: CheckpointStatus }
const keyOf = ({ kind, id }: Asset) => `${kind}:${id}`

/** The working asset's hash, by which a write knows the version it was read at. Every kind has one; only a card's
 *  status says it again as `rev`. */
const workingHash = (s: CheckpointStatus["standing"]) => (s.status === "clean" ? s.hash : s.workingHash)
const formatConflict = (conflict: CheckpointConflict) => t("checkpoint.conflictHatName", { name: conflict.name })

/** One write at a time on each asset. A panel opened again meanwhile, or the next one on the same asset, waits for it. */
const flying = new Map<string, Promise<void>>()
const busyKeys = Atom.make<Readonly<Record<string, boolean>>>({}).pipe(Atom.keepAlive)
const reloaders = new Map<string, () => void>()

export const assetBusy = (kind: CheckpointKind, id: string): boolean => Boolean(busyKeys()[keyOf({ kind, id })])
export const retryHeldReload = (kind: CheckpointKind, id: string): void => {
  reloaders.get(keyOf({ kind, id }))?.()
}

/** One asset's, for as long as its control is mounted: another asset has one of its own. */
export const createCheckpoint = (props: CheckpointControlProps, pop: { close: () => void }) => {
  const { kind, id } = untrack((): Asset => ({ kind: props.kind, id: props.id }))
  const key = keyOf({ kind, id })
  const [badge, setBadge] = createSignal<CheckpointStatus | null>(null)
  const [observed, setObserved] = createSignal<CheckpointStatus | null>(null)
  const [local, setLocal] = createSignal<Local>("clean")
  const [anchors, setAnchors] = createSignal<readonly NamedAnchor[]>([])
  const [name, setName] = createSignal("")
  const [confirming, setConfirming] = createSignal<Step | null>(null)
  const [alert, setAlert] = createSignal<Words | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [loadFailed, setLoadFailed] = createSignal(false)
  const [writing, setWriting] = createSignal(false)
  const busy = () => loading() || writing()
  const reloadPending = () => unreadAsset(kind, id) !== undefined
  const phase = (): PanelPhase => {
    if (reloadPending()) return "reload-pending"
    if (loading()) return "loading"
    if (loadFailed()) return "error"
    if (local() === "stale") return "stale"
    return observed() ? "ready" : "loading"
  }
  let badgeRead: AbortController | undefined
  let opening: AbortController | undefined
  let panelOpen = false
  let gone = false
  const session = () => props.session ?? rowSession(kind as RowKind, id, () => props.unsaved?.() ?? false)
  onSettled(() => {
    reloaders.set(key, retryReload)
    retryReload() // put back before and never read: read now that its editor is open again
    return () => {
      gone = true
      opening?.abort()
      if (reloaders.get(key) === retryReload) reloaders.delete(key)
    }
  })

  createEffect(
    () => props.watch,
    () => {
      if (!id || panelOpen) return
      const read = new AbortController()
      badgeRead = read
      void fetchCheckpoint(kind, id, read.signal)
        .then((result) => {
          if (!read.signal.aborted) setBadge(result)
        })
        .catch(() => {})
      return () => read.abort()
    },
  )

  /** In the panel, and over the page when a write's answer comes after the panel was closed. */
  const say = (text: () => string) => {
    setAlert(words(text))
    if (!panelOpen) notify.error(text())
  }
  const behind = () => {
    setLocal("behind")
    say(() => t("checkpoint.conflictChanged"))
  }
  const loadPanel = async () => {
    if (reloadPending() && !busy()) return
    opening?.abort()
    const read = new AbortController()
    opening = read
    badgeRead?.abort()
    setConfirming(null)
    setAlert(null)
    setObserved(null)
    setLoadFailed(false)
    setLoading(true)
    try {
      await flying.get(key)
      if (read.signal.aborted || heldNow(kind, id)) return
      const editor = session()
      const { state } = await editor.flush()
      if (read.signal.aborted) return
      setLocal(state)
      if (state === "stale") {
        setAlert(words(() => t("checkpoint.conflictChanged")))
        return
      }
      const [status, named] = await Promise.all([
        fetchCheckpoint(kind, id, read.signal),
        fetchAnchors(kind, id, read.signal),
      ])
      if (read.signal.aborted) return
      setObserved(status)
      setAnchors(named)
      setBadge(status)
      const shown = editor.rev()
      if (shown !== undefined && shown !== workingHash(status.standing)) behind()
    } catch (error) {
      if (!read.signal.aborted) {
        setLoadFailed(true)
        setAlert(words(() => errorText(error)))
      }
    } finally {
      if (opening === read) setLoading(false)
    }
  }
  const onOpenChange = async (open: boolean) => {
    panelOpen = open
    if (!open) {
      opening?.abort()
      setConfirming(null)
      return
    }
    await loadPanel()
  }
  const retryLoad = () => {
    if (busy() || !panelOpen) return
    void loadPanel()
  }
  /** `job` under the asset's one lock; not at all while another holds it. */
  const alone = (job: Job) => {
    if (flying.has(key)) return
    setWriting(true)
    registry.update(busyKeys, (all) => ({ ...all, [key]: true }))
    flying.set(key, run(job, opening))
  }
  const run = async (job: Job, from: AbortController | undefined) => {
    try {
      await perform(job, from)
    } catch (error) {
      if (!gone) say(() => errorText(error))
    } finally {
      flying.delete(key)
      registry.update(busyKeys, (all) => {
        if (!(key in all)) return all
        const next = { ...all }
        delete next[key]
        return next
      })
      if (!gone) setWriting(false)
    }
  }
  const perform = (job: Job, from: AbortController | undefined): Promise<void> => {
    switch (job.kind) {
      case "reload":
        return reload(job.status, from)
      case "pin":
        return pin(job.of, from)
      case "save":
        return save(job.of, from)
      case "delete":
        return remove(job.anchor)
      case "reread":
        return reread(from)
      case "revert":
      case "restore":
        return putBack(job.of, job, from)
    }
  }
  /** The panel closed, unless it has been closed and opened again since `from`. */
  const closeSince = (from: AbortController | undefined) => {
    if (opening === from) pop.close()
  }

  /** What was put back, read by its editor; until it has been, the editor is held. */
  const reload = async (status: CheckpointStatus, from: AbortController | undefined) => {
    try {
      await (gone ? reloadAsset(kind, id) : session().reload())
    } catch {
      if (!gone) say(() => t("checkpoint.reloadFailed"))
      return
    }
    release(kind, id)
    if (gone) return
    props.onReload?.()
    setBadge(status)
    setLocal("clean")
    setAlert(null)
    closeSince(from)
  }
  const retryReload = () => {
    const status = heldNow(kind, id)
    if (status && status !== "writing") alone({ kind: "reload", status })
  }

  type Refusal = Extract<Awaited<ReturnType<typeof mutateCheckpoint>>, { ok: false }>
  const refused = async (refusal: Refusal, from: AbortController | undefined) => {
    if (refusal.code === "checkpoint-conflict") {
      const { conflict } = refusal
      say(() => formatConflict(conflict))
      return
    }
    // how the shelf stands now is the badge's to say; a write still goes by what the editor shows
    setBadge({ standing: refusal.standing, rev: refusal.rev })
    if (opening !== from) return // opened again since: that reads it all itself
    behind()
    const named = await fetchAnchors(kind, id, from?.signal).catch(() => undefined)
    if (named && opening === from && !gone) setAnchors(named)
  }
  const mutate = ({ standing, rev }: CheckpointStatus, action: "pin" | "revert") =>
    mutateCheckpoint(kind, id, {
      action,
      expectedWorkingHash: workingHash(standing),
      expectedAnchorHash: standing.status === "clean" ? standing.hash : standing.anchorHash,
      ...(rev !== undefined && { rev }),
    })

  const pin = async (seen: CheckpointStatus, from: AbortController | undefined) => {
    const outcome = await mutate(seen, "pin")
    if (gone) return
    if (!outcome.ok) return await refused(outcome, from)
    setBadge({ standing: outcome.standing, rev: outcome.rev })
    closeSince(from)
  }
  /** The working asset replaced on the server: its editor takes no more words and its saves are held first, and it
   *  reads what came back. */
  const putBack = async (seen: CheckpointStatus, step: PutBack, from: AbortController | undefined) => {
    hold(kind, id, "writing")
    try {
      await session().quiesce()
      const outcome = await (step.kind === "revert"
        ? mutate(seen, "revert")
        : restoreAnchor(kind, id, step.anchor.id, { rev: workingHash(seen.standing) }))
      if (!outcome.ok) {
        release(kind, id)
        if (gone) return
        setConfirming(null)
        return await refused(outcome, from)
      }
      const status = { standing: outcome.standing, rev: outcome.rev }
      hold(kind, id, status)
      if (!gone) {
        setConfirming(null)
        session().disarm()
      }
      await reload(status, from)
    } finally {
      if (heldNow(kind, id) === "writing") release(kind, id) // it never reached the shelf, as far as anyone knows
    }
  }
  /** The editor brought up to the shelf; what it shows stays when the read fails. */
  const reread = async (from: AbortController | undefined) => {
    const editor = session()
    hold(kind, id, "writing")
    try {
      await editor.quiesce()
      await editor.reload()
      editor.disarm()
    } finally {
      release(kind, id)
    }
    if (gone) return
    props.onReload?.()
    setLocal("clean")
    setAlert(null)
    closeSince(from)
  }
  const save = async (seen: CheckpointStatus, from: AbortController | undefined) => {
    const typed = name()
    const outcome = await createAnchor(kind, id, {
      name: typed.trim() || formatTime(Date.now()),
      rev: workingHash(seen.standing),
    })
    if (gone) return
    if (!outcome.ok) return await refused(outcome, from)
    const { ok: _ok, ...anchor } = outcome
    setAnchors((all) => withMilestone(all, anchor))
    setName((now) => (now === typed ? "" : now)) // the next one's name may be on its way already
  }
  const remove = async (anchor: NamedAnchor) => {
    await deleteAnchor(kind, id, anchor.id)
    if (gone) return
    setConfirming(null)
    setAnchors((all) => all.filter((a) => a.id !== anchor.id))
  }
  /** One write of the asset on show. What is on the shelf and not in the editor is neither kept nor written over. */
  const write = (act: Act) => {
    if (busy()) return
    if (act.kind === "reread") {
      setAlert(null)
      alone({ kind: "reread" })
      return
    }
    const seen = observed()
    if (!seen) return
    if ((act.kind === "pin" || act.kind === "save") && local() !== "clean") return
    if ((act.kind === "revert" || act.kind === "restore") && moved()) return
    setAlert(null)
    alone({ ...act, of: seen })
  }
  const moved = () => local() === "behind" || local() === "stale"
  const askFor = (step: Step) => {
    setAlert(null)
    setConfirming(step)
  }
  /** What the editor shows let go for what the shelf holds: asked first where it has words no save took. */
  const catchUp = async () => {
    if (busy()) return
    const from = opening
    const { state } = await session().flush()
    if (opening !== from) return
    if (state === "clean") write({ kind: "reread" })
    else askFor({ kind: "reread" })
  }
  const names = createMemo(() => milestoneNames(anchors()))
  const called = (anchor: NamedAnchor) => names().get(anchor.id)?.called ?? anchor.name
  return {
    observed,
    phase,
    anchors,
    names,
    called,
    name,
    setName,
    local,
    moved,
    alert,
    busy,
    reloadPending,
    confirming,
    setConfirming,
    askFor,
    write,
    catchUp,
    retryLoad,
    retryReload,
    onOpenChange,
    badge,
  }
}
