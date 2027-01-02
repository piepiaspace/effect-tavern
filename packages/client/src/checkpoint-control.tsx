import type { CheckpointStatus } from "@effect-tavern/runtime/src/api.ts"
import type { CheckpointKind } from "@effect-tavern/runtime/src/storage.ts"
import { createPopoverController, Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { Show } from "solid-js"
import { formatTime } from "./clock.ts"
import { Milestones } from "./checkpoint-milestones.tsx"
import {
  assetBusy,
  type CheckpointControlProps,
  createCheckpoint,
  retryHeldReload,
  type Step,
} from "./checkpoint-state.ts"
import { unreadAsset } from "./held-assets.ts"
import { t } from "./i18n.ts"
import { Anchor, Pin, Restore, Trash } from "./icons.tsx"

export type { CheckpointSession } from "./checkpoint-state.ts"

/** Persistent warning banner mounted outside `inert` editor regions when a post-restore reload fails. */
export const CheckpointLockout = (props: { kind: CheckpointKind; id: string | undefined; class?: string }) => (
  <Show when={props.id && unreadAsset(props.kind, props.id) ? props.id : undefined}>
    {(id) => (
      <div
        class={[
          "checkpoint-lockout flex flex-none items-center justify-between gap-3 rounded-base bg-warn-soft px-3 py-2 text-footnote leading-body text-warn",
          props.class,
        ]}
        role="alert"
      >
        <span class="min-w-0 flex-1">{t("checkpoint.lockoutNotice")}</span>
        <button
          type="button"
          class="btn sm flex-none"
          disabled={assetBusy(props.kind, id())}
          onClick={() => retryHeldReload(props.kind, id())}
        >
          {t("checkpoint.retryReload")}
        </button>
      </div>
    )}
  </Show>
)

/** The key beside an asset's editor; an asset has one of its own, its panel and its writes with it. */
export const CheckpointControl = (props: CheckpointControlProps) => (
  <Show when={`${props.kind}:${props.id}`} keyed>
    <AssetCheckpoint {...props} />
  </Show>
)

const AssetCheckpoint = (props: CheckpointControlProps) => {
  const pop = createPopoverController()
  const state = createCheckpoint(props, pop)
  const standing = () => state.observed()?.standing
  const badgeStanding = () => state.badge()?.standing
  const statusText = (s?: CheckpointStatus["standing"]) => {
    if (!s) return t("checkpoint.loading")
    if (s.status === "clean") {
      return s.updatedAt === null
        ? t("checkpoint.cleanBaseline")
        : t("checkpoint.cleanAt", { time: formatTime(s.updatedAt) })
    }
    return s.updatedAt === null
      ? t("checkpoint.driftedBaseline")
      : t("checkpoint.driftedAt", { time: formatTime(s.updatedAt) })
  }

  const badgeTitle = () => {
    if (state.reloadPending()) return t("checkpoint.reloadFailed")
    return badgeStanding() ? statusText(badgeStanding()) : t("checkpoint.title")
  }

  const headerDot = () => {
    const p = state.phase()
    if (
      p === "error" ||
      p === "reload-pending" ||
      p === "stale" ||
      (p === "ready" && (state.local() === "behind" || state.local() === "invalid"))
    )
      return "bg-warn"
    return standing()?.status === "drifted" ? "bg-ink" : "bg-ink-3"
  }

  const headerText = () => {
    switch (state.phase()) {
      case "reload-pending":
        return t("checkpoint.title")
      case "loading":
        return t("checkpoint.loading")
      case "error":
        return t("checkpoint.loadFailed")
      case "stale":
        return t("checkpoint.staleTitle")
      case "ready":
        if (state.local() === "invalid") return t("checkpoint.unsaved")
        if (state.local() === "behind") return t("checkpoint.staleTitle")
        return statusText(standing())
    }
  }

  const question = (step: Step) => {
    switch (step.kind) {
      case "revert":
        return t("checkpoint.confirmPrompt")
      case "reread":
        return t("workshop.confirmReread")
      case "restore":
        return t("checkpoint.restorePrompt", { name: state.called(step.anchor) })
      case "delete":
        return t("checkpoint.deletePrompt", { name: state.called(step.anchor) })
    }
  }
  const answer = (step: Step) => {
    switch (step.kind) {
      case "revert":
        return t("checkpoint.confirmRevert")
      case "reread":
        return t("workshop.reread")
      case "restore":
        return t("checkpoint.confirmRestore")
      case "delete":
        return t("checkpoint.confirmDelete")
    }
  }

  return (
    <Popover controller={pop} onOpenChange={state.onOpenChange}>
      <PopoverTrigger
        class={{ icon: true, sm: props.small !== false, "checkpoint-trigger": true }}
        data-status={state.reloadPending() ? "reload-pending" : (badgeStanding()?.status ?? "clean")}
        data-tip={badgeTitle()}
        disabled={!props.id}
        aria-label={t("checkpoint.title")}
      >
        <Anchor aria-hidden="true" />
        <span
          class="checkpoint-dot pointer-events-none absolute size-[5px] rounded-pill shadow-[0_0_0_var(--space-half)_var(--surface-1)]"
          aria-hidden="true"
        />
      </PopoverTrigger>
      <PopoverContent
        class="checkpoint-pop flex max-h-(--available-height) w-72 max-w-[calc(100vw-2*var(--space-4))] flex-col gap-2 overflow-y-auto overscroll-contain p-3"
        align="end"
        sideOffset={6}
        collisionPadding={12}
      >
        <PopoverTitle class="sr-only">{t("checkpoint.title")}</PopoverTitle>
        <Show
          when={state.confirming()}
          fallback={
            <>
              <div
                class="flex flex-none items-center gap-2 text-footnote font-[550] leading-tight text-ink"
                data-status={standing()?.status}
              >
                <span class={["size-[6px] flex-none rounded-pill", headerDot()]} aria-hidden="true" />
                <span>{headerText()}</span>
              </div>
              <Show when={state.phase() === "ready" && standing()?.status === "clean" && state.local() === "clean"}>
                <p class="m-0 flex-none text-caption leading-body text-ink-3">{t("checkpoint.cleanHint")}</p>
              </Show>
              <Show when={state.phase() === "reload-pending"}>
                <div class="checkpoint-actions flex flex-none items-center gap-2">
                  <button type="button" class="btn sm flex-1" disabled={state.busy()} onClick={state.retryReload}>
                    {t("checkpoint.retryReload")}
                  </button>
                </div>
              </Show>
              <Show when={state.phase() === "error"}>
                <div class="checkpoint-actions flex flex-none items-center gap-2">
                  <button type="button" class="btn sm flex-1" disabled={state.busy()} onClick={state.retryLoad}>
                    {t("common.retry")}
                  </button>
                </div>
              </Show>
              <Show
                when={
                  state.phase() === "ready" &&
                  !state.moved() &&
                  (standing()?.status === "drifted" || state.local() === "invalid")
                }
              >
                <div class="checkpoint-actions flex flex-none items-center gap-2">
                  <button
                    type="button"
                    class="btn sm flex-1"
                    disabled={state.busy() || state.local() !== "clean"}
                    onClick={() => state.write({ kind: "pin" })}
                  >
                    <Pin aria-hidden="true" />
                    <span>{t("checkpoint.pin")}</span>
                  </button>
                  <button
                    type="button"
                    class="btn sm ghost flex-1"
                    disabled={state.busy()}
                    onClick={() => state.askFor({ kind: "revert" })}
                  >
                    <Restore aria-hidden="true" />
                    <span>{t("checkpoint.revert")}</span>
                  </button>
                </div>
              </Show>
              <Show when={state.phase() === "stale" || (state.phase() === "ready" && state.local() === "behind")}>
                <div class="checkpoint-actions flex flex-none items-center gap-2">
                  <button
                    type="button"
                    class="btn sm flex-1"
                    disabled={state.busy()}
                    onClick={() => void state.catchUp()}
                  >
                    {t("workshop.reread")}
                  </button>
                </div>
              </Show>
              <Show when={state.phase() === "ready" && state.local() === "invalid"}>
                <p class="checkpoint-hint m-0 flex-none text-caption leading-body text-ink-3">
                  {t("checkpoint.unsavedHint")}
                </p>
              </Show>
              <Show when={state.phase() === "stale" || (state.phase() === "ready" && state.local() === "behind")}>
                <p class="checkpoint-hint m-0 flex-none text-caption leading-body text-ink-3">
                  {t("checkpoint.behindHint")}
                </p>
              </Show>
              <Show when={state.phase() === "ready"}>
                <Milestones
                  anchors={state.anchors()}
                  names={state.names()}
                  name={state.name()}
                  onName={state.setName}
                  busy={state.busy()}
                  savable={state.local() === "clean"}
                  restorable={!state.moved()}
                  onSave={() => state.write({ kind: "save" })}
                  onRestore={(anchor) => state.askFor({ kind: "restore", anchor })}
                  onDelete={(anchor) => state.askFor({ kind: "delete", anchor })}
                />
              </Show>
            </>
          }
        >
          {(step) => (
            <>
              <p class="m-0 min-h-[2lh] overflow-y-auto overscroll-contain text-footnote font-[550] leading-body text-ink [overflow-wrap:anywhere]">
                {question(step())}
              </p>
              <div class="checkpoint-actions flex flex-none items-center gap-2">
                <button
                  type="button"
                  class="btn sm flex-1"
                  disabled={state.busy()}
                  onClick={() => state.setConfirming(null)}
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  class="btn sm danger flex-1"
                  disabled={state.busy()}
                  onClick={() => state.write(step())}
                >
                  <Show when={step().kind === "delete"} fallback={<Restore aria-hidden="true" />}>
                    <Trash aria-hidden="true" />
                  </Show>
                  <span>{answer(step())}</span>
                </button>
              </div>
            </>
          )}
        </Show>
        <Show when={state.alert()}>
          {(message) => (
            <p
              class="checkpoint-alert m-0 flex-none overflow-hidden rounded-base bg-warn-soft px-3 py-2 text-caption leading-body text-warn"
              role="alert"
            >
              {message().text()}
            </p>
          )}
        </Show>
      </PopoverContent>
    </Popover>
  )
}
