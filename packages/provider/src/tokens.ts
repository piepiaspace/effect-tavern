// What a text costs the model, estimated from its characters: a readout a card page or a composer can show with no
// tokenizer in the loop. The weights are Claude's, measured once with Anthropic's count_tokens on the fixture cards (test/cards)
// (Haiku 5.5, 2026-10-24): Chinese prose 1.21 tokens per character (理's opening 1129 for 932, 盐道's fiction 339 for
// 280, 伴星's opening 692 for 580), English prose 0.30 (390 for 1284); so a Han character or CJK punctuation counts
// 1.25 and anything else, spaces included, 0.3 (理's half-YAML fragment, 1154 Han and 693 other: 1650 estimated,
// 1616 counted). An exact count is a connection's capability (Anthropic and Gemini have an endpoint), to stand in for
// this where it exists.
// Equivalent to `/\p{Script=Han}|[\u3000-\u303F\uFF00-\uFFEF]/u`: Han script + CJK punctuation + fullwidth forms.
const isCjk = (cp: number): boolean => {
  if (cp < 0x2e80) return false
  if (cp <= 0xffff) {
    if (cp >= 0x4e00 && cp <= 0x9fff) return true
    if (cp >= 0x3000 && cp <= 0x303f) return true
    if (cp >= 0xff00 && cp <= 0xffef) return true
    if (cp >= 0x3400 && cp <= 0x4dbf) return true
    if (cp <= 0x2fd5) return (cp >= 0x2e80 && cp <= 0x2e99) || (cp >= 0x2e9b && cp <= 0x2ef3) || cp >= 0x2f00
    return (cp >= 0xf900 && cp <= 0xfa6d) || (cp >= 0xfa70 && cp <= 0xfad9)
  }
  return (
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0x2a700 && cp <= 0x2b81d) ||
    (cp >= 0x2b820 && cp <= 0x2cead) ||
    (cp >= 0x2ceb0 && cp <= 0x2ebe0) ||
    (cp >= 0x2ebf0 && cp <= 0x2ee5d) ||
    (cp >= 0x2f800 && cp <= 0x2fa1d) ||
    (cp >= 0x30000 && cp <= 0x3134a) ||
    (cp >= 0x31350 && cp <= 0x33479) ||
    (cp >= 0x16fe2 && cp <= 0x16fe3) ||
    (cp >= 0x16ff0 && cp <= 0x16ff6)
  )
}

/** Exact rational token count in twentieths (25 per CJK code point = 1.25, 6 per other = 0.3).
 *  Integer accumulation eliminates IEEE-754 float-sum drift (e.g., 135 ASCII chars is exact 810/20 = 40.5 → 41 rather
 *  than legacy per-char `+= 0.3` drifting below 40.5 to 40) and makes per-message sums strictly associative. */
export const tokenUnits = (text: string): number => {
  let units = 0
  for (let i = 0; i < text.length; i++) {
    const cp = text.codePointAt(i)!
    if (cp > 0xffff) i++
    units += isCjk(cp) ? 25 : 6
  }
  return units
}

export const rawTokens = (text: string): number => tokenUnits(text) / 20

export const tokens = (text: string): number => Math.round(rawTokens(text))
