import { Button } from "@ui-sdk/solid/button"
import { Listbox, ListboxItem } from "@ui-sdk/solid/listbox"
import { createPopoverController, Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@ui-sdk/solid/popover"
import { createSignal, For, Show } from "solid-js"
import type { Layer } from "@effect-tavern/runtime/src/layer.ts"
import type { PackItems, PackSection, RenamedItem } from "@effect-tavern/runtime/src/pack-assets.ts"
import { blurField, dialogHandle, Menu, Modal } from "./controls.tsx"
import { Change, Copy, Export } from "./icons.tsx"
import { t, type Key } from "./i18n.ts"
import { isPackTransferError } from "./response.ts"
import { pendingPackWrite, saveFile, transferPackItems } from "./wire.ts"

const sectionNames: Record<PackSection, Key> = {
  entries: "prompts.tab",
  products: "packs.tabProducts",
  lexicon: "packs.lexicon",
  snippets: "writing.snippets",
  format: "composer.formatKeys",
}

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

export function slotNotice(renamed: readonly RenamedItem[]) {
  const slots = renamed.filter((item) => item.section === "products").map(({ before, after }) => before + " → " + after)
  return slots.length ? t("packs.newSlots", { slots: slots.join(", ") }) : ""
}

export const PackImport = (props: {
  packs: readonly Layer[]
  onImported: (id: string, renamed: readonly RenamedItem[]) => void
}) => {
  const modal = dialogHandle()
  const [file, setFile] = createSignal<{ body: unknown; name: string }>()
  const [error, setError] = createSignal("")
  const [fileError, setFileError] = createSignal(false)
  const [target, setTarget] = createSignal("")
  let input!: HTMLInputElement
  const openFile = async (f: File) => {
    setFileError(false)
    try {
      const body: unknown = JSON.parse(await f.text())
      const name =
        body !== null && typeof body === "object" && "name" in body && typeof body.name === "string"
          ? body.name.trim()
          : ""
      setFile({ body, name: name || f.name.replace(/(?:\.pack)?\.json$/i, "").trim() || t("packs.newPack") })
      setTarget("")
      setError("")
      void modal.open()
    } catch {
      setFileError(true)
    }
  }
  const apply = async () => {
    const imported = file()
    if (!imported) return
    setError("")
    try {
      await pendingPackWrite()
      const result = await transferPackItems({
        action: "import",
        file: imported.body,
        name: imported.name,
        target: target() || null,
      })
      modal.close()
      props.onImported(result.id, result.renamed)
    } catch (e) {
      setError(failure(e))
    }
  }
  return (
    <>
      <Button
        class="btn sm"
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
        <span class="tag warn" role="alert">
          {t("packs.invalidFile")}
        </span>
      </Show>
      <Modal controller={modal} title={t("writing.import")}>
        <div class="modal-body">
          <Menu
            value={target()}
            label={t("packs.destination")}
            onPick={setTarget}
            options={[
              { value: "", label: t("packs.newPack") },
              ...props.packs.map((p) => ({ value: p.id, label: p.name || t("prompts.untitled") })),
            ]}
          />
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
        </div>
        <div class="modal-foot">
          <Button class="btn" aria-label={t("packs.confirmImport")} onClick={apply}>
            {t("writing.import")}
          </Button>
        </div>
      </Modal>
    </>
  )
}

export const ItemTransferActions = (props: {
  pack: Layer
  packs: readonly Layer[]
  section: PackSection
  itemId: string
  itemName?: string
  beforeTransfer?: () => void
  onCopied?: (targetId: string, renamed: readonly RenamedItem[]) => void
  onMoved?: (targetId: string, renamed: readonly RenamedItem[]) => void
  onError?: (message: string) => void
}) => {
  const copyPop = createPopoverController()
  const movePop = createPopoverController()
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal("")
  const targets = () => props.packs.filter((p) => p.id !== props.pack.id)

  const exportItem = async () => {
    if (busy()) return
    blurField()
    setBusy(true)
    setError("")
    try {
      props.beforeTransfer?.()
      await pendingPackWrite()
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
      const contents: PackItems = { [props.section]: [item] }
      const base = (props.itemName?.trim() || props.pack.name || "item").replace(/[/\\:*?"<>|]+/g, "-")
      await saveFile(
        new Blob([JSON.stringify(contents, null, 2) + "\n"], { type: "application/json" }),
        `${base}.pack.json`,
      )
    } catch (e) {
      const msg = failure(e)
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
    setError("")
    try {
      props.beforeTransfer?.()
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
      const msg = failure(e)
      setError(msg)
      props.onError?.(msg)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Button
        type="button"
        class="icon sm"
        disabled={busy()}
        aria-label={t("packs.exportItem")}
        title={t("packs.exportItem")}
        onClick={() => void exportItem()}
      >
        <Export aria-hidden="true" />
      </Button>
      <Show when={targets().length > 0}>
        <Popover controller={copyPop} onOpenChange={(open) => open && setError("")}>
          <PopoverTrigger
            class="icon sm"
            disabled={busy()}
            aria-label={t("packs.copyToPack")}
            title={t("packs.copyToPack")}
          >
            <Copy aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent class="pack-transfer-pop" align="end" sideOffset={6} collisionPadding={12}>
            <PopoverTitle class="pack-transfer-pop-title">{t("packs.copyToPack")}</PopoverTitle>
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
                <p class="pack-transfer-error" role="alert">
                  {msg()}
                </p>
              )}
            </Show>
          </PopoverContent>
        </Popover>
        <Popover controller={movePop} onOpenChange={(open) => open && setError("")}>
          <PopoverTrigger
            class="icon sm"
            disabled={busy()}
            aria-label={t("packs.moveToPack")}
            title={t("packs.moveToPack")}
          >
            <Change aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent class="pack-transfer-pop" align="end" sideOffset={6} collisionPadding={12}>
            <PopoverTitle class="pack-transfer-pop-title">{t("packs.moveToPack")}</PopoverTitle>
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
                <p class="pack-transfer-error" role="alert">
                  {msg()}
                </p>
              )}
            </Show>
          </PopoverContent>
        </Popover>
      </Show>
    </>
  )
}
