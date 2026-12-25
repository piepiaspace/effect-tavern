// Settings -> General storage usage and reclamation card (.general-group).
import type { StorageStats } from "@effect-tavern/runtime/src/api.ts"
import { createSignal, onSettled, Show } from "solid-js"
import { fetchStorageStats, reclaimStorage } from "./attachment-wire.ts"
import { ask } from "./controls.tsx"
import { t } from "./i18n.ts"
import { Refresh } from "./icons.tsx"
import { formatBytes } from "./text-attachments.ts"
import { notify } from "./toast.ts"
import { Tip } from "./tooltip.tsx"

export const StoragePrefs = () => {
  const [stats, setStats] = createSignal<StorageStats | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [working, setWorking] = createSignal(false)

  const refresh = () => {
    setLoading(true)
    void fetchStorageStats()
      .then((next) => setStats(next))
      .catch(() => {})
      .finally(() => setLoading(false))
  }

  onSettled(() => refresh())

  const runReclaim = (stripDays?: number) => {
    if (working()) return
    setWorking(true)
    void reclaimStorage(stripDays ? { stripAttachmentsOlderThanDays: stripDays } : {})
      .then(
        (res) => {
          setStats(res.stats)
          if (res.reclaimedBytes > 0 || res.strippedAttachments > 0 || res.removedBlobs > 0) {
            notify.info(
              res.strippedAttachments > 0
                ? t("storage.reclaimedWithStripped", {
                    count: res.strippedAttachments,
                    size: formatBytes(res.reclaimedBytes),
                  })
                : t("storage.reclaimed", { size: formatBytes(res.reclaimedBytes) }),
              "storage-reclaim",
            )
          } else {
            notify.info(t("storage.nothingToReclaim"), "storage-reclaim")
          }
        },
        () => notify.error(t("storage.reclaimFailed"), "storage-reclaim"),
      )
      .finally(() => setWorking(false))
  }

  return (
    <div class="general-group">
      <div class="general-pref-row">
        <div class="general-pref-line">
          <span class="text-body font-medium text-ink">{t("storage.title")}</span>
          <div class="flex items-center gap-2">
            <Show when={stats()}>
              {(s) => <span class="text-caption text-ink-3 tabular-nums">{formatBytes(s().dbBytes)}</span>}
            </Show>
            <Tip class="icon sm" label={t("storage.refresh")} disabled={loading() || working()} onClick={refresh}>
              <Refresh />
            </Tip>
          </div>
        </div>
        <Show when={stats()}>
          {(s) => (
            <div class="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-caption text-ink-3 tabular-nums">
              <span>
                {t("storage.attachments", { size: formatBytes(s().attachmentBytes), count: s().attachmentCount })}
              </span>
              <span>{t("storage.media", { size: formatBytes(s().mediaBytes) })}</span>
              <Show when={s().freeBytes > 0}>
                <span>{t("storage.freePages", { size: formatBytes(s().freeBytes) })}</span>
              </Show>
            </div>
          )}
        </Show>
      </div>
      <div class="general-pref-row">
        <div class="general-pref-line">
          <div class="flex flex-col min-w-0">
            <span class="text-body font-medium text-ink">{t("storage.stripOld")}</span>
            <Show when={(stats()?.oldLargeAttachmentCount ?? 0) > 0}>
              <span class="text-caption text-ink-3 tabular-nums">
                {t("storage.stripOldCount", {
                  count: stats()!.oldLargeAttachmentCount,
                  size: formatBytes(stats()!.oldLargeAttachmentBytes),
                })}
              </span>
            </Show>
          </div>
          <button
            type="button"
            class="btn sm"
            disabled={working() || (stats()?.oldLargeAttachmentCount ?? 0) === 0}
            onClick={() =>
              ask(
                t("storage.confirmStripOld", {
                  count: stats()?.oldLargeAttachmentCount ?? 0,
                  size: formatBytes(stats()?.oldLargeAttachmentBytes ?? 0),
                }),
                () => runReclaim(30),
              )
            }
          >
            {t("storage.stripOldAction")}
          </button>
        </div>
      </div>
      <div class="general-pref-row">
        <div class="general-pref-line">
          <span class="text-body font-medium text-ink">{t("storage.compact")}</span>
          <button type="button" class="btn sm" disabled={working()} onClick={() => runReclaim()}>
            {t("storage.compactAction")}
          </button>
        </div>
      </div>
    </div>
  )
}
