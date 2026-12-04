// Deterministic seeded story corpus for reader benchmarks (micro + browser E2E).
// Generates realistic long RP timelines with mixed CJK/English prose, single- and double-newline paragraphs,
// emphasis beside CJK punctuation, occasional lists/quotes/rules, varied player bubbles + notes,
// sibling branches (~15% of turns), change summaries (~40%), and theater products.
import { CardId, NodeId, ProductId, StoryId } from "@effect-tavern/runtime/src/ids.ts"
import type { TimelineNode } from "@effect-tavern/runtime/src/projection.ts"
import type { Snapshot } from "@effect-tavern/runtime/src/log.ts"
import type { CardView, StoryRow } from "../src/store.ts"

const mulberry32 = (seed: number) => {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const PROSE_PARAGRAPHS = [
  "雾气从渡口石阶的缝隙里漫上来，潮得像刚拧过的布。**“你确定还要等下一班船？”**她把领口往上拉了半寸，指节被江风吹得发白，眼神却始终没离开灯塔下那块已经剥落的木牌。",
  "柜台后的煤油灯晃了一下，火苗拉长成一道细瘦的影子，斜斜扑在账本泛黄的纸页上。*“昨夜三更有人来过，”*掌柜头也不抬，算盘珠子在指尖底下发出干脆的碰撞声，“留了半枚铜钱，说是替旧友捎口信。”",
  "廊下的雨声忽然密了起来，顺着瓦当连成一串浑浊的水帘。远处的钟楼敲了第七下，回音在空巷里兜了个圈，最后散在湿漉漉的青石板上。你摸了摸袖袋里的信封，火漆边缘已经有些发软，却还没裂开。",
  "She sets the brass compass on the map without looking up, letting the needle settle against the faint ink line of the old canal. **“Three miles east, past the salt flats,”** she says, her voice barely rising above the hum of the generator.",
  "石桥另一头亮起一盏孤零零的马灯，光晕在浓雾里晕开一小片浑浊的橘黄。脚步声不紧不慢地靠近，每落一步都像踩在积水的凹坑里，发出清脆又克制的回响。",
  "窗棂外吹进一阵带着松烟味的风，桌面上的茶已经凉透了，杯壁凝着一圈细密的水珠。**“别急着翻最后一页，”**他伸手按住书角，语气平得听不出情绪，*“前面的日期你还没对上。”*",
  "仓库深处堆着十几个未拆封的木箱，漆面印着早年码头转运的编号。手电光扫过去的时候，几只受惊的飞蛾扑棱着撞在铁皮灯罩上，细小的尘埃在光柱里慢慢打着旋儿。",
  "The ledger is half-burned along the spine, yet the margin notes remain legible—dates, tonnage, and a single recurring initial scratched in hard graphite beside every shipment marked *overdue*.",
] as const

const PLAYER_LINES = [
  "我接过那盏马灯，往桥头走了两步。",
  "“先别急着收摊，”我把半枚铜钱推到柜台中央，顺手按住账本一角，“把昨夜来人的模样说清楚，哪怕只记住了一只袖口也行。”",
  "我停在门槛边听了一会儿雨声，没有立刻进屋，而是先回头看了眼巷口那盏晃动的路灯。",
  "继续往前走，顺便留意石阶两侧有没有新留下的泥印。",
  "“如果渡船真停了，我们就走北岸的旧纤道。”我把地图折好塞进外衣内袋，拍了拍肩上的水汽，“趁天还没彻底黑透，现在出发还来得及。”",
  "我点点头，没有接话，只是把信封重新收好。",
] as const

const PLAYER_NOTES = [
  "保持克制、慢节奏的悬疑氛围，不要急着揭晓幕后人物。",
  "下一段多写一点环境细节和人物微表情。",
  "让掌柜稍微松口，但仍保留最关键的那条线索。",
] as const

const EXTRAS = [
  "> 备忘：渡口南侧的栈桥自秋汛后便一直封着，唯有退潮时能露出一截湿滑的木桩。",
  "- 确认渡船班次与最后一次靠岸时间\n- 核对账本里缺失的那三页日期\n- 留意北岸灯塔的信号间隔",
  "---",
] as const

export const BENCH_CARD_ID = CardId.make("bench-card")

/** Deterministic prose for turn `turnIdx`, ~450–950 chars, mixing single- and double-newline cuts. */
const makeProse = (rand: () => number, turnIdx: number): string => {
  const count = 3 + Math.floor(rand() * 3) // 3..5 paragraphs
  const parts: string[] = []
  for (let i = 0; i < count; i++) {
    const base = PROSE_PARAGRAPHS[Math.floor(rand() * PROSE_PARAGRAPHS.length)]
    parts.push(i === 0 ? `${base}` : base)
  }
  // Mix single-newline joins (hits markdown.ts `lines()` double-parse) and blank-line joins
  const sep = turnIdx % 2 === 0 ? "\n" : "\n\n"
  let text = parts.join(sep)
  if (turnIdx % 5 === 0) {
    text += `\n\n${EXTRAS[turnIdx % EXTRAS.length]}`
  }
  return text
}

const makeInput = (rand: () => number, turnIdx: number): TimelineNode["input"] => {
  if (turnIdx === 0) return { text: "" }
  const text = PLAYER_LINES[Math.floor(rand() * PLAYER_LINES.length)]
  const withNote = rand() < 0.25
  return withNote ? { text, note: PLAYER_NOTES[Math.floor(rand() * PLAYER_NOTES.length)] } : { text }
}

export interface BenchStory {
  readonly storyId: StoryId
  readonly turns: number
  readonly snapshot: Snapshot<TimelineNode>
  readonly nextAppendNode: TimelineNode
  readonly altBranchHead: NodeId | null
  readonly mediaCount: number
}

export interface BuildStoryOptions {
  readonly mediaCount?: number
  readonly withAltBranch?: boolean
}

/** Build a deterministic story with `turns` nodes on the main reading line, ~15% sibling branches,
 *  an optional deep alternate branch for checkoutBranch benchmarks, and optional inline illustrations. */
export const buildBenchStory = (
  turns: number,
  storyNum = turns,
  seed = 290_000 + turns,
  options: BuildStoryOptions = {},
): BenchStory => {
  const rand = mulberry32(seed)
  const nodes: TimelineNode[] = []
  let nextId = 1
  let parent: NodeId | null = null
  const mainLineIds: NodeId[] = []
  const mediaCount = Math.min(options.mediaCount ?? 0, Math.max(0, turns - 1))
  const mediaStep = mediaCount > 0 ? Math.max(1, Math.floor((turns - 1) / mediaCount)) : 0
  let mediaPlaced = 0

  for (let i = 0; i < turns; i++) {
    const id = NodeId.make(nextId++)
    mainLineIds.push(id)
    const input = makeInput(rand, i)
    const prose = makeProse(rand, i)
    const hasChanges = i > 0 && rand() < 0.4
    const hasTheater = i > 0 && rand() < 0.15
    const attachMedia = mediaCount > 0 && i > 0 && mediaPlaced < mediaCount && i % mediaStep === 0
    const node: TimelineNode = {
      id,
      parent,
      input,
      invocations: [],
      prose,
      theater: hasTheater ? { aside: `旁白注记 #${i}：江风转紧，灯影微晃。` } : {},
      ...(attachMedia
        ? {
            media: {
              illustrations: [
                {
                  productId: ProductId.make("illust"),
                  catalog: "scenes",
                  id: `scene-${mediaPlaced++}`,
                  afterParagraph: 2,
                },
              ],
            },
          }
        : {}),
      ...(i % 12 === 0 ? { heading: `第 ${Math.floor(i / 12) + 1} 幕 · 渡口夜雾` } : {}),
      end: "end",
      deliverySummary: [],
      changeSummary: hasChanges
        ? { fields: 1, checks: i % 4 === 0 ? 1 : 0, deliveries: 0, products: 0 }
        : { fields: 0, checks: 0, deliveries: 0, products: 0 },
    }
    nodes.push(node)

    // ~15% of non-root turns carry 1–2 off-line sibling versions to exercise versions() & Popover
    if (i > 0 && rand() < 0.15) {
      const extraSiblings = rand() < 0.5 ? 1 : 2
      for (let s = 0; s < extraSiblings; s++) {
        const sibId = NodeId.make(nextId++)
        nodes.push({
          id: sibId,
          parent,
          input,
          invocations: [],
          prose: makeProse(rand, i * 10 + s + 1),
          theater: {},
          end: "end",
          sibling: s === 0 ? "swipe" : "reword",
          deliverySummary: [],
          changeSummary: { fields: 0, checks: 0, deliveries: 0, products: 0 },
        })
      }
    }

    parent = id
  }

  const head = parent
  // Optional deep alternate branch forked near the first quarter of the story (for checkoutBranch & Timeline tree depth).
  let altBranchHead: NodeId | null = null
  if (options.withAltBranch !== false && turns >= 25) {
    const forkIdx = Math.max(1, Math.floor(turns * 0.25))
    const altLen = Math.min(Math.floor(turns * 0.5), 150)
    let altParent: NodeId | null = mainLineIds[forkIdx] ?? null
    for (let j = 0; j < altLen; j++) {
      const altId = NodeId.make(nextId++)
      nodes.push({
        id: altId,
        parent: altParent,
        input: makeInput(rand, turns + j + 1),
        invocations: [],
        prose: makeProse(rand, turns + j + 1),
        theater: {},
        end: "end",
        ...(j === 0 ? { sibling: "swipe" as const } : {}),
        deliverySummary: [],
        changeSummary: { fields: 0, checks: 0, deliveries: 0, products: 0 },
      })
      altParent = altId
    }
    altBranchHead = altParent
  }

  const appendId = NodeId.make(nextId++)
  const nextAppendNode: TimelineNode = {
    id: appendId,
    parent: head,
    input: { text: PLAYER_LINES[1], note: PLAYER_NOTES[0] },
    invocations: [],
    prose: makeProse(rand, turns + 1),
    theater: {},
    end: "end",
    deliverySummary: [],
    changeSummary: { fields: 1, checks: 0, deliveries: 0, products: 0 },
  }

  return {
    storyId: StoryId.make(storyNum),
    turns,
    snapshot: { nodes, head, next: NodeId.make(nextId) },
    nextAppendNode,
    altBranchHead,
    mediaCount: mediaPlaced,
  }
}

export const benchCardView = (): CardView =>
  ({
    id: BENCH_CARD_ID,
    title: "渡口夜雾（基准卡）",
    summary: "长故事渲染基准测试卡片",
    lore: { entries: 0, layers: 0 },
    tokens: { head: 0 },
    director: false,
    guard: 0,
    input: "act",
    greetings: [],
    pack: null,
    persona: null,
    follows: null,
    origin: { via: "file" },
    local: { id: "local", name: "bench-card", card: BENCH_CARD_ID },
    rules: {
      fields: [{ path: "hp", label: "体力", type: "int", min: 0, max: 100, initial: 80 }],
      actions: [],
    },
    fiction: [],
    catalogs: [
      {
        id: "scenes",
        kind: "illustration",
        baseUrl: "https://bench.invalid/media/",
        items: Array.from({ length: 64 }, (_, i) => ({
          id: `scene-${i}`,
          label: `渡口插画 #${i + 1}`,
          variants: [`scene-${i}.svg`],
          aspect: i % 2 === 0 ? "16 / 9" : "4 / 3",
        })),
      },
    ],
    layer: {
      snippets: [],
      format: [],
      products: [
        {
          id: "aside",
          label: "旁白",
          role: "theater",
          shape: "text",
          fold: "latest",
          feed: "none",
          recall: "none",
        },
      ],
      names: {},
    },
  }) as unknown as CardView

export const benchStoryRows = (counts: readonly number[]): StoryRow[] =>
  counts.map((n, idx) => ({
    id: StoryId.make(idx + 1),
    card: BENCH_CARD_ID,
    title: `基准故事 ${n} 轮`,
    starred: false,
    pack: null,
    persona: null,
    updated: 1_700_000_000_000 + idx * 1000,
    turns: n,
    last: null,
    busy: null,
  }))
