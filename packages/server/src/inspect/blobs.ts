// `blobs`, the texts kept by hash with what names them, and `blob`, one of them exactly as it is: nothing added at its
// end and nothing escaped, so `> file` gives the text back.
import { heading, more, size } from "./print.ts"
import { bytesOf, Refusal } from "./raw.ts"
import { answer, chosen, limitOf, type Asked } from "./request.ts"
import { blobLine } from "./summary.ts"

export const blobs = ({ request, about, source }: Asked): string => {
  const named = request.story !== null || request.chat !== null
  const only = named ? chosen(source, request)[0] : undefined
  const found = source.blobs(only, limitOf(request))
  const result = { total: found.total, bytes: found.bytes, shown: found.top.length, blobs: found.top }
  return answer(request, about, result, () => [
    `${found.total} texts, ${size(found.bytes)} · ${heading(about)}`,
    ...found.top.map(blobLine),
    ...more(found.top.length, found.total, "texts"),
  ])
}

export const blob = ({ request, about, source }: Asked): string => {
  const prefix = request.words[0].toLowerCase()
  const hashes = source.hashes(prefix)
  if (!hashes.length) throw new Refusal("not-in-file", `no text's hash starts with ${prefix}`)
  if (hashes.length > 1) {
    const first = hashes.slice(0, 8).join(", ")
    throw new Refusal(
      "inspect-usage",
      `${hashes.length} hashes start with ${prefix}: ${first}${hashes.length > 8 ? ", …" : ""}`,
    )
  }
  const text = source.body(hashes[0])
  if (text === undefined) throw new Refusal("file-unreadable", `the text of ${hashes[0]} is damaged`)
  if (!request.json) return text
  return answer(request, about, { hash: hashes[0], bytes: bytesOf(text), text }, () => [])
}
