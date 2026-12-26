// The texts both sides read. Everything is made from a seeded generator and the repository's own files, so a run on
// another machine or engine reads the same bytes.
export const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const ZH =
  "渡口的雾还没有散，船夫把灯挂在桅杆上，低声说今晚不开船。她抬起头，看见对岸的钟楼亮着一盏灯。你确定要过去吗？没有人回答，只有水声。旧信纸上写着一个名字，墨迹已经洇开了。雨停以后，集市重新热闹起来，卖花的女孩把最后一束白山茶递给他。"
const EN =
  "the ferry waits at the crossing while the lantern burns low and nobody answers the bell twice tonight a letter lies folded under the stone and the keeper counts every name before the tide returns".split(
    " ",
  )
const NAMES = [
  "Misty Pier",
  "雾中渡口",
  "Night Market",
  "夜航船",
  "Clock Tower",
  "钟楼来信",
  "白山茶",
  "Lantern Keeper",
]

export interface Corpus {
  readonly cards: readonly { id: string; title: string; summary: string }[]
  readonly turns: readonly string[]
  readonly log: string
  readonly prose: string
  readonly code: string
}

export const corpus = (code: string): Corpus => {
  const next = random(383)
  const pick = <T>(xs: readonly T[] | string): T => xs[Math.floor(next() * xs.length)] as T
  const zh = (n: number) => {
    const at = Math.floor(next() * ZH.length)
    return (ZH + ZH).slice(at, at + n)
  }
  const en = (n: number) => Array.from({ length: n }, () => pick(EN)).join(" ")
  const sentence = () => (next() < 0.7 ? zh(12 + Math.floor(next() * 50)) : en(6 + Math.floor(next() * 14)))
  const cards = Array.from({ length: 500 }, (_, i) => ({
    id: `c${i}`,
    title: `${pick(NAMES)} ${i}`,
    summary: `${sentence()} ${sentence()}`,
  }))
  const turns = Array.from({ length: 1000 }, () => Array.from({ length: 12 }, sentence).join("\n\n"))
  // one tool's output past the 16 KiB line of #379
  const log = Array.from({ length: 3000 }, (_, i) =>
    next() < 0.02
      ? `[${i}] ERROR upstream connection reset while reading ${pick(EN)}.${pick(EN)}`
      : `[${i}] info ${en(8)} id=${Math.floor(next() * 1e9).toString(16)}`,
  ).join("\n")
  const prose = Array.from({ length: 60 }, (_, i) => {
    if (i % 12 === 0) return `## ${pick(NAMES)}`
    if (i % 15 === 7) return `- ${sentence()}\n- **${zh(6)}** ${en(5)}\n- \`${pick(EN)}\` ${zh(9)}`
    if (i % 20 === 11) return `> ${sentence()}\n> *${zh(8)}*`
    if (i % 30 === 17) return `| 名字 | place |\n| --- | :-: |\n| ${zh(4)} | ${pick(EN)} |\n| ${zh(5)} | ${pick(EN)} |`
    return `“${zh(14)}”*${zh(10)}* ${sentence()} **${zh(5)}**，${sentence()}`
  }).join("\n\n")
  return { cards, turns, log, prose, code }
}
