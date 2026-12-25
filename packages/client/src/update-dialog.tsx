import type { JSX } from "@solidjs/web"
import { createMemo, Match, Show, Switch } from "solid-js"
import { formatBytes } from "./bytes.ts"
import { ask, Modal } from "./controls.tsx"
import { host } from "./host.ts"
import { t } from "./i18n.ts"
import { Jump } from "./icons.tsx"
import { parse, type PhrasingContent, type RootContent } from "./markdown.ts"
import {
  checkForUpdates,
  closeUpdateDialog,
  downloadLabel,
  downloadPercent,
  downloadUpdate,
  formatVersionTag,
  hasRunningTurn,
  installUpdate,
  markUpdateDialogClosed,
  openInstallPermissionSettings,
  RELEASES_URL,
  updateDialog,
  updateDisabledKey,
  updateErrorKey,
  updateState,
} from "./updater.ts"

const SAFE_LINK = /^(https?:|mailto:)/i

const renderInline = (n: PhrasingContent): JSX.Element => {
  switch (n.type) {
    case "text":
      return n.value
    case "strong":
      return <strong>{n.children.map(renderInline)}</strong>
    case "emphasis":
      return <em>{n.children.map(renderInline)}</em>
    case "delete":
      return <del>{n.children.map(renderInline)}</del>
    case "inlineCode":
      return <code>{n.value}</code>
    case "break":
      return <br />
    case "link":
      return SAFE_LINK.test(n.url) ? (
        <a href={n.url} target="_blank" rel="noopener noreferrer" draggable="false">
          {n.children.map(renderInline)}
        </a>
      ) : (
        n.children.map(renderInline)
      )
    case "image":
    case "imageReference":
      return n.alt ?? ""
    case "html":
      return n.value
    default:
      return ""
  }
}

const renderBlock = (n: RootContent): JSX.Element => {
  switch (n.type) {
    case "paragraph":
      return <p>{n.children.map(renderInline)}</p>
    case "heading":
      return <h3>{n.children.map(renderInline)}</h3>
    case "list":
      return n.ordered ? (
        <ol start={n.start ?? undefined}>{n.children.map(renderBlock)}</ol>
      ) : (
        <ul>{n.children.map(renderBlock)}</ul>
      )
    case "listItem":
      return <li>{n.children.map(renderBlock)}</li>
    case "blockquote":
      return <blockquote>{n.children.map(renderBlock)}</blockquote>
    case "code":
      return (
        <pre>
          <code>{n.value}</code>
        </pre>
      )
    case "thematicBreak":
      return <hr />
    default:
      return null
  }
}

const ReleaseNotes = (props: { markdown: string }) => {
  const ast = createMemo(() => parse(props.markdown.trim()))
  return (
    <Show when={props.markdown.trim()} fallback={<p class="update-notes-empty">{t("updater.noNotes")}</p>}>
      <div class="update-notes">{ast().map(renderBlock)}</div>
    </Show>
  )
}

export const UpdateDialog = () => {
  const state = updateState
  const pct = () => downloadPercent(state())
  const notes = createMemo(() => state().notes ?? "") // held apart: the state moves with every frame of a download
  const isAndroid = () => state().platform === "android"

  const requestInstall = () => {
    if (hasRunningTurn()) {
      ask(t("updater.confirmBusy"), () => void installUpdate(), "updater.installAnyway")
      return
    }
    void installUpdate()
  }

  return (
    <Show when={host()}>
      <Modal controller={updateDialog} title={t("updater.title")} class="update-modal" onClose={markUpdateDialogClosed}>
        <Switch>
          <Match when={state().status === "disabled"}>
            <div class="modal-body">
              <p class="update-dialog-msg">{t(updateDisabledKey(state().disabledReason))}</p>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn ghost" onClick={closeUpdateDialog}>
                {t("common.close")}
              </button>
              <a class="btn primary" href={RELEASES_URL} target="_blank" rel="noopener noreferrer" draggable="false">
                <span>{t("updater.openReleases")}</span>
                <Jump class="update-jump-icon" aria-hidden="true" />
              </a>
            </div>
          </Match>

          <Match when={state().status === "up_to_date"}>
            <div class="modal-body">
              <p class="update-dialog-msg">{t("updater.upToDate")}</p>
            </div>
            <div class="modal-foot">
              <button
                type="button"
                class="btn ghost"
                disabled={state().checking}
                onClick={() => void checkForUpdates()}
              >
                {t("updater.checkAgain")}
              </button>
              <button type="button" class="btn primary" onClick={closeUpdateDialog}>
                {t("common.close")}
              </button>
            </div>
          </Match>

          <Match when={state().status === "error"}>
            <div class="modal-body">
              <p class="update-dialog-msg err">{t(updateErrorKey(state().errorCode))}</p>
            </div>
            <div class="modal-foot">
              <a class="btn ghost" href={RELEASES_URL} target="_blank" rel="noopener noreferrer" draggable="false">
                <span>{t("updater.openReleases")}</span>
                <Jump class="update-jump-icon" aria-hidden="true" />
              </a>
              <button
                type="button"
                class="btn primary"
                disabled={state().checking}
                onClick={() => void checkForUpdates()}
              >
                {t("updater.checkAgain")}
              </button>
            </div>
          </Match>

          <Match
            when={state().status === "available" || state().status === "downloading" || state().status === "downloaded"}
          >
            <div class="modal-body">
              <div class="update-version-bar">
                <span class="tabular-nums update-version-span">
                  {t("updater.currentToNew", {
                    current: formatVersionTag(state().currentVersion),
                    next: formatVersionTag(state().version),
                  })}
                </span>
              </div>

              <div class="update-notes-scroll scroller">
                <ReleaseNotes markdown={notes()} />
              </div>

              <Show when={state().status === "downloading"}>
                <div class="update-progress">
                  <div
                    class="update-progress-track"
                    role="progressbar"
                    aria-label={t("updater.downloading")}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct() ?? undefined}
                  >
                    <div
                      class="update-progress-fill"
                      data-indeterminate={pct() === null ? "" : undefined}
                      style={{
                        width: pct() !== null ? `${((state().downloaded ?? 0) / state().total!) * 100}%` : "35%",
                      }}
                    />
                  </div>
                  <div class="update-progress-meta">
                    <span class="tabular-nums">{downloadLabel(state())}</span>
                    <Show when={(state().total ?? 0) > 0}>
                      <span class="tabular-nums">
                        {formatBytes(state().downloaded ?? 0)} / {formatBytes(state().total ?? 0)}
                      </span>
                    </Show>
                  </div>
                  <p class="update-progress-hint">{t("updater.downloadingBackground")}</p>
                </div>
              </Show>

              <Show when={state().status === "downloaded" && state().needsInstallPermission}>
                <div class="update-permission-notice">
                  <p>{t("updater.permissionHint")}</p>
                  <button type="button" class="btn ghost" onClick={() => void openInstallPermissionSettings()}>
                    {t("updater.openPermissionSettings")}
                  </button>
                </div>
              </Show>
            </div>

            <div class="modal-foot">
              <button type="button" class="btn ghost" onClick={closeUpdateDialog}>
                {t("common.close")}
              </button>
              <Show when={state().status === "available"}>
                <button type="button" class="btn primary" onClick={() => void downloadUpdate()}>
                  {t("updater.download")}
                </button>
              </Show>
              <Show when={state().status === "downloaded"}>
                <button type="button" class="btn primary" onClick={requestInstall}>
                  {isAndroid() ? t("updater.install") : t("updater.restartToUpdate")}
                </button>
              </Show>
            </div>
          </Match>

          <Match when={true}>
            <div class="modal-foot">
              <button type="button" class="btn ghost" onClick={closeUpdateDialog}>
                {t("common.close")}
              </button>
              <button
                type="button"
                class="btn primary"
                disabled={state().checking}
                onClick={() => void checkForUpdates()}
              >
                {t("updater.check")}
              </button>
            </div>
          </Match>
        </Switch>
      </Modal>
    </Show>
  )
}
