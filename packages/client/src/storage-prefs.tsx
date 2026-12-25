// What the library takes on disk, in the general settings: its size, and what can be given back when there is something:
// the space deletions left in the file, and the large texts sent with lines long ago.
import type { StorageReclaimPayload, StorageStats } from "@effect-tavern/runtime/src/api.ts"
import { createSignal, onSettled, Show } from "solid-js"
import { registry } from "./atom.ts"
import { formatBytes } from "./bytes.ts"
import { held, reread, running } from "./chat-state.ts"
import { ask } from "./controls.tsx"
import { t } from "./i18n.ts"
import { req } from "./route.ts"
import { notify } from "./toast.ts"
import { fetchNodes } from "./wire.ts"

const OLD_DAYS = 30
/** Less free space than this is the file's own slack. */
const WORTH = 1024 * 1024

export const StoragePrefs = () => {
  const [stats, setStats] = createSignal<StorageStats>()
  const [working, setWorking] = createSignal(false)
  onSettled(() => {
    void req("GET /storage").then(setStats, () => {}) // the row stays away
  })
  const reclaim = (payload: StorageReclaimPayload) => {
    setWorking(true)
    void req("POST /storage/reclaim", { payload })
      .then(
        async (done) => {
          setStats(done.stats)
          notify.info(t("storage.reclaimed", { size: formatBytes(done.reclaimedBytes) }), "storage")
          // the story and the conversation on the stage may have been among those cleared
          if (done.strippedAttachments === 0) return
          const chat = registry.get(running) ? undefined : registry.get(held)?.id
          await Promise.allSettled([fetchNodes(), chat !== undefined && reread(chat)])
        },
        () => notify.error(t("storage.reclaimFailed"), "storage"),
      )
      .finally(() => setWorking(false))
  }
  return (
    <Show when={stats()}>
      {(s) => (
        <div class="general-group">
          <div class="general-pref-row">
            <div class="general-pref-line">
              <div class="flex flex-col min-w-0">
                <span class="text-body font-medium text-ink">{t("storage.title")}</span>
                <Show when={s().mediaBytes + s().attachmentBytes > 0}>
                  <span class="text-caption text-ink-3 tabular-nums">
                    {t("storage.of", {
                      media: formatBytes(s().mediaBytes),
                      attachments: formatBytes(s().attachmentBytes),
                    })}
                  </span>
                </Show>
              </div>
              <div class="flex items-center gap-2">
                <span class="text-caption text-ink-3 tabular-nums">{formatBytes(s().dbBytes + s().mediaBytes)}</span>
                <Show when={s().freeBytes >= WORTH}>
                  <button type="button" class="btn sm" disabled={working()} onClick={() => reclaim({})}>
                    {t("storage.compact", { size: formatBytes(s().freeBytes) })}
                  </button>
                </Show>
              </div>
            </div>
          </div>
          <Show when={s().oldLargeAttachmentCount > 0}>
            <div class="general-pref-row">
              <div class="general-pref-line">
                <div class="flex flex-col min-w-0 tabular-nums">
                  <span class="text-body font-medium text-ink">{t("storage.old", { days: OLD_DAYS })}</span>
                  <span class="text-caption text-ink-3">
                    {t("storage.oldCount", {
                      n: s().oldLargeAttachmentCount,
                      size: formatBytes(s().oldLargeAttachmentBytes),
                    })}
                  </span>
                </div>
                <button
                  type="button"
                  class="btn sm"
                  disabled={working()}
                  onClick={() =>
                    ask(t("storage.confirmOld", { n: s().oldLargeAttachmentCount, days: OLD_DAYS }), () =>
                      reclaim({ stripAttachmentsOlderThanDays: OLD_DAYS }),
                    )
                  }
                >
                  {t("storage.clean")}
                </button>
              </div>
            </div>
          </Show>
        </div>
      )}
    </Show>
  )
}
