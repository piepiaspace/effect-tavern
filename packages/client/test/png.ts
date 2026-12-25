// PNG files written by hand, for the runner's pictures (test/ui.ts) and for the character cards a picture carries.
const encoder = new TextEncoder()
export const PNG_SIGNATURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

const crc32 = (bytes: Uint8Array): number => {
  let c = 0xffffffff
  for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

export const pngChunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.byteLength)
  out.set(encoder.encode(type), 4)
  out.set(data, 8)
  view.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)))
  return out
}

export const joinBytes = (parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, c) => n + c.byteLength, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

export const base64 = (bytes: Uint8Array): string => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))
/** A card's JSON as SillyTavern writes it into a picture: base64 of its UTF-8. */
export const cardText = (card: unknown): string => base64(encoder.encode(JSON.stringify(card)))
export const tEXt = (keyword: string, text: string): Uint8Array =>
  pngChunk("tEXt", encoder.encode(`${keyword}\0${text}`))
/** A picture with these chunks between its head and its end; the pixels are left out, nobody decodes them. */
export const pngOf = (...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> =>
  joinBytes([PNG_SIGNATURE, pngChunk("IHDR", new Uint8Array(13)), ...chunks, pngChunk("IEND", new Uint8Array(0))])
