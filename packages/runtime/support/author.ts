/// <reference types="bun" />
import { CardId } from "../src/ids.ts"
// YAML is a host concern; the value report and workshop transformations also run in the browser.
import { cardIdError, checkValue } from "../src/author.ts"
import { BundleError, type ReadSource } from "../src/bundle.ts"
import { decodeCard, type Card } from "../src/card.ts"
import type { Diagnostic } from "../src/lint.ts"
import { bundleAssetPaths, checkMediaBytes } from "../src/media.ts"
import { starter } from "./rows.ts"
import { bunPreparePure } from "./sandbox.ts"
import { parseCard, printCard } from "./yaml.ts"

export { parseCard, printCard }
/** A card file: YAML, decoded through the Card schema. A missing file fails naming it (ENOENT, with the path). */
export const readCard = async (path: string | URL): Promise<Card> => decodeCard(parseCard(await Bun.file(path).text()))

export const checkCard = (source: string): ReturnType<typeof checkValue> => {
  try {
    return checkValue(parseCard(source), starter, { preparePure: bunPreparePure })
  } catch (e) {
    return {
      ...checkValue(undefined),
      diagnostics: [
        {
          rule: "schema",
          level: "error",
          path: "$",
          message: `the file is not valid YAML: ${(e instanceof Error ? e.message : String(e)).replace(/^YAML Parse error:\s*/, "")}`,
          hint: "the YAML parser names no line: check the indentation under html: | and css: | (every line indented past the key), and any unclosed quote or bracket",
        },
      ],
    }
  }
}

/** A PNG past this is worth a second look: a photo or painting saved as PNG is often many times its WebP or AVIF. */
export const LARGE_PNG_BYTES = 2 * 1024 * 1024

const said = (e: unknown) => (e instanceof Error ? e.message : String(e))
/** A card that could not be read at all, as `check` reports it: one `io` error naming `path`. */
export const unreadable = (path: string, e: unknown): ReturnType<typeof checkCard> => ({
  ...checkValue(undefined),
  diagnostics: [{ rule: "io", level: "error", path, message: said(e) }],
})

/** `checkCard` over what a command was pointed at (runtime bundle.ts `ReadSource`: a card file, its folder, a .zip),
 *  then every bundle file the card names: one missing, or whose name or first bytes are no media file the bundle may
 *  carry (`checkMediaBytes`), is an error under the rules the shelf refuses it by; a PNG past `LARGE_PNG_BYTES` is a
 *  warning. The files that pass come back with their bytes, what `card bundle` and `card install` pack. `name` is
 *  what the command was given: the path of a failure to read the card itself. */
export const checkSource = async (
  source: ReadSource,
  name: string,
): Promise<{
  report: ReturnType<typeof checkCard>
  text?: string
  assets: [path: string, bytes: Uint8Array][]
}> => {
  let text: string
  try {
    text = (await source.readCardText()).text
  } catch (e) {
    return { report: unreadable(name, e), assets: [] }
  }
  const report = checkCard(text)
  const catalogs = (() => {
    try {
      return decodeCard(parseCard(text)).catalogs
    } catch {
      return undefined // the gate has said why
    }
  })()
  const found: Diagnostic[] = []
  const assets: [string, Uint8Array][] = []
  for (const path of bundleAssetPaths(catalogs)) {
    let bytes: Uint8Array
    try {
      bytes = await source.readAsset(path)
    } catch (e) {
      const rule = e instanceof BundleError ? `bundle-${e.reason}` : "io"
      found.push({ rule, level: "error", path: "catalogs", message: said(e) })
      continue
    }
    const format = checkMediaBytes(path, bytes)
    if ("error" in format) {
      found.push({ rule: "bad-media-file", level: "error", path: "catalogs", message: format.error })
      continue
    }
    if (format.ext === "png" && bytes.byteLength > LARGE_PNG_BYTES)
      found.push({
        rule: "large-png",
        level: "warn",
        path: "catalogs",
        message: `${path} is a ${(bytes.byteLength / 1024 / 1024).toFixed(1)} MB PNG`,
        hint: "saved as WebP or AVIF (or JPEG for a photo) it is often a fraction of the size; the card carries the bytes as they are",
      })
    assets.push([path, bytes])
  }
  return { report: found.length ? { ...report, diagnostics: [...report.diagnostics, ...found] } : report, text, assets }
}

export const templates = ["rp", "novel"] as const
export const scaffold = (id: string, template: (typeof templates)[number]) => {
  const idError = cardIdError(id)
  if (idError) throw new Error(idError)
  const card: Card = {
    id: CardId.make(id),
    title: id,
    ...(template === "rp" ? { persona: { text: "你是一名路过此地的旅人。" } } : { hasPlayerCharacter: false }),
    fiction: [{ id: "setting", text: "雨停了，门外传来脚步声。" }],
    greetings: [{ text: "门被轻轻推开。" }],
    lore: [],
    guard: [],
  }
  return `# ${template}\n# fiction: 世界、人物与条件变体；lore: 分层知识；guard: 叙事约束。\n# greetings[].patches 可设置开场状态。使用 card check / view / test 验证。\n${Bun.YAML.stringify(card)}`
}
