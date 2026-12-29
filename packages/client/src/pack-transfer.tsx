import { Button } from "@ui-sdk/solid/button"
import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox"
import { Menu as SdkMenu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@ui-sdk/solid/menu"
import { createPopoverController, Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { type JSX } from "@solidjs/web"
import { createSignal, For, Show } from "solid-js"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { PackItems, PackTransferSection, RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import { blurField, dialogHandle, DialogFoot, Field, Menu, Modal } from "./controls.tsx"
import { Change, Copy, Export, Import, More } from "./icons.tsx"
import { t, type Key, type Words, words } from "./i18n.ts"
import type { PackNotice } from "./pack-workbench.tsx"
import { isPackTransferError } from "./response.ts"
import { pendingPackWrite, saveFile, transferPackItems } from "./wire.ts"

const sectionNames: Record<PackTransferSection, Key> = {
  entries: "prompts.tab",
  theaters: "packs.tabProducts",
  lexicon: "packs.lexicon",
  judges: "polish.judges",
  snippets: "writing.snippets",
  format: "composer.formatKeys",
}

/** Accept either a standard `.pack.json` object or a legacy `lexicon.json` Entry array. */
const normalizeImportedPack = (body: unknown): unknown => (Array.isArray(body) ? { lexicon: body } : body)

const safeFileBase = (raw: string, fallback: string) => (raw.trim() || fallback).replace(/[/\\:*?"<>|]+/g, "-")

function failure(error: unknown) {
  if (!isPackTransferError(error)) return t("packs.transferFailed")
  if (
    (error.reason === "invalid-item" || error.reason === "duplicate-id") &&
    error.section &&
    error.index !== undefined
  )
    return t(error.reason === "duplicate-id" ? "packs.duplicateItem" : "packs.invalidItem", {
      section: t(sectionNames[error.section]),
      n: error.index + 1,
    })
  switch (error.reason) {
    case "palette-full":
      return error.index === undefined ? t("packs.paletteFull") : t("packs.paletteFullItem", { n: error.index + 1 })
    case "empty-selection":
      return t("packs.chooseItems")
    case "missing-item":
    case "missing-pack":
      return t("packs.selectionChanged")
    case "same-pack":
      return t("packs.differentDestination")
    case "invalid-file":
    case "invalid-item":
    case "duplicate-id":
      return t("packs.invalidFile")
    default:
      return t("packs.transferFailed")
  }
}

export function slotNotice(renamed: readonly RenamedItem[]): Words | null {
  const slots = renamed.filter((item) => item.section === "theaters").map(({ before, after }) => before + " → " + after)
  return slots.length ? words(() => t("packs.newSlots", { slots: slots.join(", ") })) : null
}

export const PackImport = (props: {
  packs: readonly Layer[]
  onImported: (id: string, renamed: readonly RenamedItem[]) => void
}) => {
  const modal = dialogHandle()
  const [file, setFile] = createSignal<{ body: unknown; name: string }>()
  const [error, setError] = createSignal<Words | null>(null)
  const [fileError, setFileError] = createSignal(false)
  const [target, setTarget] = createSignal("")
  let input!: HTMLInputElement
  const openFile = async (f: File) => {
    setFileError(false)
    try {
      const parsed: unknown = JSON.parse(await f.text())
      const body = normalizeImportedPack(parsed)
      const name =
        body !== null && typeof body === "object" && "name" in body && typeof body.name === "string"
          ? body.name.trim()
          : ""
      setFile({ body, name: name || f.name.replace(/(?:\.pack)?\.json$/i, "").trim() })
      setTarget("")
      setError(null)
      void modal.open()
    } catch {
      setFileError(true)
    }
  }
  const apply = async () => {
    const imported = file()
    if (!imported) return
    setError(null)
    try {
      await pendingPackWrite()
      const result = await transferPackItems({
        action: "import",
        file: imported.body,
        name: imported.name || t("packs.newPack"),
        target: target() || null,
      })
      modal.close()
      props.onImported(result.id, result.renamed)
    } catch (e) {
      setError(words(() => failure(e)))
    }
  }
  return (
    <>
      <Button
        class="btn"
        onClick={() => {
          blurField()
          input.click()
        }}
      >
        {t("writing.import")}
      </Button>
      <input
        type="file"
        ref={(el) => (input = el)}
        hidden
        accept=".json,application/json"
        onChange={(e) => {
          const f = e.currentTarget.files?.[0]
          e.currentTarget.value = ""
          if (f) void openFile(f)
        }}
      />
      <Show when={fileError()}>
        <p class="warn order-first basis-full" role="alert">
          {t("packs.invalidFile")}
        </p>
      </Show>
      <Modal controller={modal} title={t("writing.import")}>
        <div class="modal-body">
          <Field label={t("packs.destination")}>
            <Menu
              value={target()}
              label={t("packs.destination")}
              onPick={setTarget}
              options={[
                { value: "", label: t("packs.newPack") },
                ...props.packs.map((p) => ({ value: p.id, label: p.name || t("prompts.untitled") })),
              ]}
            />
          </Field>
          <Show when={error()}>
            {(why) => (
              <p class="warn" role="alert">
                {why().text()}
              </p>
            )}
          </Show>
        </div>
        <DialogFoot onCancel={() => modal.close()}>
          <Button class="btn primary" aria-label={t("packs.confirmImport")} onClick={apply}>
            {t("writing.import")}
          </Button>
        </DialogFoot>
      </Modal>
    </>
  )
}

export const TabTransferMenu = (props: {
  pack: Layer
  sections: readonly PackTransferSection[]
  canExport: boolean
  fileTag: string
  extra?: JSX.Element
  beforeTransfer?: () => void
  onImported?: (id: string, renamed: readonly RenamedItem[]) => void
  onNotice?: (notice: PackNotice) => void
}) => {
  let fileInput!: HTMLInputElement
  const [busy, setBusy] = createSignal(false)

  const importFile = async (f: File) => {
    if (busy()) return
    setBusy(true)
    try {
      const parsed: unknown = JSON.parse(await f.text())
      const body = normalizeImportedPack(parsed)
      props.beforeTransfer?.()
      await pendingPackWrite()
      const result = await transferPackItems({
        action: "import",
        file: body,
        name: props.pack.name,
        target: props.pack.id,
      })
      props.onImported?.(result.id, result.renamed)
      if (!props.onImported) {
        const slots = slotNotice(result.renamed)
        if (slots) props.onNotice?.(slots)
      }
    } catch (e) {
      props.onNotice?.({
        text: () => (e instanceof SyntaxError ? t("packs.invalidFile") : failure(e)),
        error: true,
      })
    } finally {
      setBusy(false)
    }
  }

  const exportTab = async () => {
    if (busy()) return
    setBusy(true)
    try {
      props.beforeTransfer?.()
      await pendingPackWrite()
      const contents: PackItems = {}
      for (const section of props.sections) {
        if (section === "judges") {
          const judges = props.pack.polish?.judges
          const echo = props.pack.polish?.echo
          if (judges?.length || echo !== undefined) {
            Object.assign(contents, {
              polish: {
                ...(echo !== undefined && { echo }),
                ...(judges?.length ? { judges } : {}),
              },
            })
          }
        } else {
          const items = props.pack[section]
          if (items?.length) Object.assign(contents, { [section]: items })
        }
      }
      const base = safeFileBase(props.pack.name, "pack")
      await saveFile(
        new Blob([JSON.stringify(contents, null, 2) + "\n"], { type: "application/json" }),
        `${base}-${props.fileTag}.pack.json`,
      )
    } catch {
      props.onNotice?.({ text: () => t("packs.exportFailed"), error: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <SdkMenu
        presentation="auto"
        onAction={(id) => {
          blurField()
          if (id === "import") fileInput.click()
          if (id === "export") void exportTab()
        }}
      >
        <MenuTrigger class="icon polish-more-btn" aria-label={t("polish.more")} disabled={busy()}>
          <More aria-hidden="true" />
        </MenuTrigger>
        <MenuContent class="popup-list framed" side="bottom" align="end" sideOffset={4}>
          <Show when={props.extra}>
            {props.extra}
            <MenuSeparator class="popup-sep" />
          </Show>
          <MenuItem class="item" value="import">
            <span class="name">
              <Import aria-hidden="true" />
              <span class="text">{t("writing.import")}</span>
            </span>
          </MenuItem>
          <MenuItem class="item" value="export" disabled={!props.canExport}>
            <span class="name">
              <Export aria-hidden="true" />
              <span class="text">{t("common.export")}</span>
            </span>
          </MenuItem>
        </MenuContent>
      </SdkMenu>
      <input
        type="file"
        accept=".json,application/json"
        hidden
        ref={(el) => (fileInput = el)}
        onChange={(e) => {
          const f = e.currentTarget.files?.[0]
          e.currentTarget.value = ""
          if (f) void importFile(f)
        }}
      />
    </>
  )
}

export const ItemTransferActions = (props: {
  pack: Layer
  packs: readonly Layer[]
  section: PackTransferSection
  itemId: string
  itemName?: string
  beforeTransfer?: () => boolean | void | Promise<boolean | void>
  onCopied?: (targetId: string, renamed: readonly RenamedItem[]) => void
  onMoved?: (targetId: string, renamed: readonly RenamedItem[]) => void
  onError?: (why: Words) => void
}) => {
  const copyPop = createPopoverController()
  const movePop = createPopoverController()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<Words | null>(null)
  const targets = () => props.packs.filter((p) => p.id !== props.pack.id)

  const exportItem = async () => {
    if (busy()) return
    blurField()
    setBusy(true)
    setError(null)
    try {
      if ((await props.beforeTransfer?.()) === false) return
      await pendingPackWrite()
      let contents: PackItems
      if (props.section === "judges") {
        const item = (props.pack.polish?.judges ?? []).find((entry) => entry.id === props.itemId)
        if (!item) {
          throw Object.assign(new Error("Missing selected item in judges"), {
            _tag: "tavern/PackTransferError" as const,
            code: "pack-transfer" as const,
            reason: "missing-item" as const,
            section: "judges" as const,
            index: 0,
          })
        }
        contents = { polish: { judges: [item] } }
      } else {
        const item = (props.pack[props.section] ?? []).find((entry) => entry.id === props.itemId)
        if (!item) {
          throw Object.assign(new Error(`Missing selected item in ${props.section}`), {
            _tag: "tavern/PackTransferError" as const,
            code: "pack-transfer" as const,
            reason: "missing-item" as const,
            section: props.section,
            index: 0,
          })
        }
        contents = { [props.section]: [item] }
      }
      const base = safeFileBase(props.itemName ?? "", props.pack.name || "item")
      await saveFile(
        new Blob([JSON.stringify(contents, null, 2) + "\n"], { type: "application/json" }),
        `${base}.pack.json`,
      )
    } catch (e) {
      const msg = words(() => failure(e))
      setError(msg)
      props.onError?.(msg)
    } finally {
      setBusy(false)
    }
  }

  const transfer = async (action: "copy" | "move", targetId: string) => {
    if (busy()) return
    blurField()
    setBusy(true)
    setError(null)
    try {
      if ((await props.beforeTransfer?.()) === false) return
      await pendingPackWrite()
      const result = await transferPackItems({
        action,
        source: props.pack.id,
        target: targetId,
        selection: { [props.section]: [props.itemId] },
      })
      if (action === "copy") {
        copyPop.close()
        props.onCopied?.(targetId, result.renamed)
      } else {
        movePop.close()
        props.onMoved?.(targetId, result.renamed)
      }
    } catch (e) {
      const msg = words(() => failure(e))
      setError(msg)
      props.onError?.(msg)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button
        class="icon sm"
        aria-label={t("packs.exportItem")}
        data-tip={t("packs.exportItem")}
        disabled={busy()}
        onClick={() => void exportItem()}
      >
        <Export aria-hidden="true" />
      </Button>
      <Show when={targets().length > 0}>
        <Popover controller={copyPop} onOpenChange={(open) => open && setError(null)}>
          <PopoverTrigger
            class="icon sm"
            disabled={busy()}
            aria-label={t("packs.copyToPack")}
            data-tip={t("packs.copyToPack")}
          >
            <Copy aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent
            class="pack-transfer-pop flex flex-col gap-1 w-[min(15rem,calc(100vw-2rem))] max-h-[min(18rem,50dvh)] p-2 overflow-x-hidden overflow-y-auto overscroll-contain"
            align="end"
            sideOffset={6}
            collisionPadding={12}
          >
            <PopoverTitle class="m-0 py-1 px-2 text-caption font-semibold text-ink-3">
              {t("packs.copyToPack")}
            </PopoverTitle>
            <Listbox
              class="writing-picks"
              aria-label={t("packs.destination")}
              activation="manual"
              loop
              onValueChange={(id) => id && void transfer("copy", id)}
            >
              <For each={targets()} keyed={(p) => p.id}>
                {(p) => (
                  <ListboxItem class="writing-pick" value={p().id}>
                    <span class="clip">{p().name || t("prompts.untitled")}</span>
                  </ListboxItem>
                )}
              </For>
            </Listbox>
            <Show when={error()}>
              {(msg) => (
                <p class="m-0 py-1 px-2 text-caption text-danger" role="alert">
                  {msg().text()}
                </p>
              )}
            </Show>
          </PopoverContent>
        </Popover>
        <Popover controller={movePop} onOpenChange={(open) => open && setError(null)}>
          <PopoverTrigger
            class="icon sm"
            disabled={busy()}
            aria-label={t("packs.moveToPack")}
            data-tip={t("packs.moveToPack")}
          >
            <Change aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent
            class="pack-transfer-pop flex flex-col gap-1 w-[min(15rem,calc(100vw-2rem))] max-h-[min(18rem,50dvh)] p-2 overflow-x-hidden overflow-y-auto overscroll-contain"
            align="end"
            sideOffset={6}
            collisionPadding={12}
          >
            <PopoverTitle class="m-0 py-1 px-2 text-caption font-semibold text-ink-3">
              {t("packs.moveToPack")}
            </PopoverTitle>
            <Listbox
              class="writing-picks"
              aria-label={t("packs.destination")}
              activation="manual"
              loop
              onValueChange={(id) => id && void transfer("move", id)}
            >
              <For each={targets()} keyed={(p) => p.id}>
                {(p) => (
                  <ListboxItem class="writing-pick" value={p().id}>
                    <span class="clip">{p().name || t("prompts.untitled")}</span>
                  </ListboxItem>
                )}
              </For>
            </Listbox>
            <Show when={error()}>
              {(msg) => (
                <p class="m-0 py-1 px-2 text-caption text-danger" role="alert">
                  {msg().text()}
                </p>
              )}
            </Show>
          </PopoverContent>
        </Popover>
      </Show>
    </>
  )
}
