import { BUNDLE_UPLOAD_BYTES, CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { Show } from "solid-js"
import { FileInput } from "@ui-sdk/solid/file-input"
import { ImportDropStage } from "./empty-art.tsx"
import { type Key, t, type Words, words } from "./i18n.ts"
import { coarse } from "./viewport.ts"

export type RefusalNote = Words & { lines?: string }
export const Refusal = (props: { note: RefusalNote | null; class?: string }) => (
  <Show when={props.note}>
    {(n) => (
      <div class={props.class ?? "setting-card none refusal"} role="alert">
        <span>{n().text()}</span>
        <Show when={n().lines}>
          {(l) => <pre class="mono mt-2 mb-0 whitespace-pre-wrap wrap-anywhere text-caption">{l()}</pre>}
        </Show>
      </div>
    )}
  </Show>
)

const MiB = 1024 * 1024
const STRUCTURED_ACCEPT = [".yaml", ".yml", ".json"] as const
const BUNDLE_ACCEPT = [...STRUCTURED_ACCEPT, ".zip"] as const
export const STRUCTURED_MB = CARD_BYTES / MiB
const BUNDLE_MB = BUNDLE_UPLOAD_BYTES / MiB
/** A card bundle by its name: the picker's only use of it, the server telling a .zip by its first bytes. */
const isBundleFile = (f: File) => /\.zip$/i.test(f.name)
/** The most a picked file may weigh, in MB: a bundle the upload ceiling, a card's text its own. */
export const fileMb = (f: File) => (isBundleFile(f) ? BUNDLE_MB : STRUCTURED_MB)
const isAndroid = () => typeof navigator !== "undefined" && /\bAndroid\b/i.test(navigator.userAgent)
/** Touch/Android native pickers filter by OS MIME tables where `.yaml` is often unknown or `application/octet-stream`,
 *  greying out `.yaml` files when `accept` lists `.json`. Validate by filename here so every `.yaml`/`.yml`/`.json`
 *  (and, where `bundle` is set, `.zip`) can be picked; the size by the kind the name says. */
const validStructuredFile = (bundle: boolean) => (f: File) =>
  !(/\.(?:ya?ml|json)$/i.test(f.name) || (bundle && isBundleFile(f)))
    ? "file-type"
    : f.size > fileMb(f) * MiB
      ? "file-too-large"
      : null

/** `bundle`: a card's .zip is taken too (the card importer's alone; packs and storybooks are text). */
export const StructuredFileDrop = (props: {
  disabled?: boolean
  label?: string
  bundle?: boolean
  /** What a file of another kind is refused with. */
  invalid: Key
  onFile: (file: File) => void
  onReject: (why: Words) => void
}) => (
  <FileInput
    accept={coarse() || isAndroid() ? undefined : [...(props.bundle ? BUNDLE_ACCEPT : STRUCTURED_ACCEPT)]}
    validate={validStructuredFile(props.bundle === true)}
    disabled={props.disabled}
    onValueChange={(_files, details) => {
      const f = details.added[0]
      details.cancel()
      if (f) props.onFile(f)
    }}
    onReject={(rejected) => {
      const first = rejected[0]
      const { invalid } = props
      const mb = first?.reasons.includes("file-too-large") ? fileMb(first.file) : undefined
      props.onReject(words(() => (mb === undefined ? t(invalid) : t("cards.tooLarge", { n: mb }))))
    }}
  >
    <ImportDropStage accept={props.bundle ? BUNDLE_ACCEPT : STRUCTURED_ACCEPT} label={props.label} />
  </FileInput>
)
