import { CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { FileInput } from "@ui-sdk/solid/file-input"
import { ImportDropStage } from "./empty-art.tsx"
import { t } from "./i18n.ts"
import { coarse } from "./viewport.ts"

const STRUCTURED_ACCEPT = [".yaml", ".yml", ".json"] as const
export const STRUCTURED_MB = CARD_BYTES / (1024 * 1024)
const isAndroid = () => typeof navigator !== "undefined" && /\bAndroid\b/i.test(navigator.userAgent)
/** Touch/Android native pickers filter by OS MIME tables where `.yaml` is often unknown or `application/octet-stream`,
 *  greying out `.yaml` files when `accept` lists `.json`. Validate by filename here so every `.yaml`/`.yml`/`.json` can be picked. */
const validStructuredFile = (f: File) => (/\.(?:ya?ml|json)$/i.test(f.name) ? null : "file-type")

export const StructuredFileDrop = (props: {
  disabled?: boolean
  label?: string
  invalidMessage: string
  onFile: (file: File) => void
  onReject: (message: string) => void
}) => (
  <FileInput
    accept={coarse() || isAndroid() ? undefined : [...STRUCTURED_ACCEPT]}
    validate={validStructuredFile}
    maxSize={CARD_BYTES}
    disabled={props.disabled}
    onValueChange={(_files, details) => {
      const f = details.added[0]
      details.cancel()
      if (f) props.onFile(f)
    }}
    onReject={(rejected) => {
      props.onReject(
        rejected[0]?.reasons.includes("file-too-large")
          ? t("cards.tooLarge", { n: STRUCTURED_MB })
          : props.invalidMessage,
      )
    }}
  >
    <ImportDropStage accept={STRUCTURED_ACCEPT} label={props.label} />
  </FileInput>
)
