// The difference between two texts, by line (#352): what a settings change or a card draft replaced, drawn as removed and
// added lines around the ones that stayed. Longest common subsequence over lines; two texts too long for its table are
// said as one whole removal and one whole addition, which is still true.
export interface DiffLine {
  readonly kind: "same" | "del" | "add"
  readonly text: string
}

const CELLS = 400_000

export const lineDiff = (before: string, after: string): readonly DiffLine[] => {
  const a = before.split("\n")
  const b = after.split("\n")
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const x = a.slice(head, a.length - tail)
  const y = b.slice(head, b.length - tail)
  const same = (text: string): DiffLine => ({ kind: "same", text })
  const mid: DiffLine[] = []
  if (x.length * y.length > CELLS) {
    for (const text of x) mid.push({ kind: "del", text })
    for (const text of y) mid.push({ kind: "add", text })
  } else {
    const w = y.length + 1
    const lcs = new Uint32Array((x.length + 1) * w)
    for (let i = x.length - 1; i >= 0; i--)
      for (let j = y.length - 1; j >= 0; j--)
        lcs[i * w + j] =
          x[i] === y[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1])
    let i = 0
    let j = 0
    while (i < x.length && j < y.length) {
      if (x[i] === y[j]) {
        mid.push(same(x[i]))
        i++
        j++
      } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) mid.push({ kind: "del", text: x[i++] })
      else mid.push({ kind: "add", text: y[j++] })
    }
    while (i < x.length) mid.push({ kind: "del", text: x[i++] })
    while (j < y.length) mid.push({ kind: "add", text: y[j++] })
  }
  return [...a.slice(0, head).map(same), ...mid, ...a.slice(a.length - tail).map(same)]
}

/** The lines that changed with `around` unchanged lines each side; a run left out between two changes is a null. */
export const hunks = (lines: readonly DiffLine[], around = 2): readonly (DiffLine | null)[] => {
  const keep = new Uint8Array(lines.length)
  lines.forEach((line, i) => {
    if (line.kind === "same") return
    for (let k = Math.max(0, i - around); k <= Math.min(lines.length - 1, i + around); k++) keep[k] = 1
  })
  const out: (DiffLine | null)[] = []
  lines.forEach((line, i) => {
    if (keep[i]) out.push(line)
    else if (out.length && out.at(-1) !== null) out.push(null)
  })
  if (out.at(-1) === null) out.pop()
  return out
}

export const tally = (lines: readonly DiffLine[]): { add: number; del: number } => ({
  add: lines.filter((l) => l.kind === "add").length,
  del: lines.filter((l) => l.kind === "del").length,
})
