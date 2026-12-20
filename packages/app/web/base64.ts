// Bytes as base64 and back, the way Go's []byte crosses MyGo's bridge (JSON) and Android's request bodies cross it.
type Native = { toBase64?: () => string }
type NativeFrom = { fromBase64?: (s: string) => Uint8Array }

export const toBase64 = (bytes: Uint8Array): string => {
  const native = (bytes as Native).toBase64
  if (native) return native.call(bytes)
  let s = ""
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => {
  const native = (Uint8Array as NativeFrom).fromBase64
  if (native) return native(text) as Uint8Array<ArrayBuffer>
  const s = atob(text)
  const out = new Uint8Array(s.length)
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
  return out
}
