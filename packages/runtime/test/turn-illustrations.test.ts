// A committed turn carries the pictures its theaters placed in its prose (protocol.ts `CommittedTurnView.illustrations`):
// each catalog item resolved for the host's page as the reader resolves it, its occurrence in the turn picking its
// variant, after the paragraph it names.
import { it } from "@effect/vitest"
import assert from "node:assert/strict"
import { committedTurn, readerLine } from "../src/frontend/history.ts"
import { NodeId } from "../src/ids.ts"
import type { MediaVariantTarget } from "../src/media.ts"
import type { TimelineNode } from "../src/projection.ts"

const node: TimelineNode = {
  id: NodeId.make(4),
  parent: null,
  input: { text: "" },
  invocations: [],
  prose: "雾起。\n\n船到了。\n\n灯灭了。",
  theater: {},
  proseStatus: "generated",
  deliverySummary: [],
  changeSummary: { patches: 0, deliveries: 0, theaters: 0 },
  media: {
    illustrations: [
      { theaterId: "cg", catalog: "crossings", id: "pier", afterParagraph: 1 },
      { theaterId: "cg", catalog: "crossings", id: "pier", afterParagraph: 3 },
    ],
  },
}
const catalogs = [
  { id: "crossings", items: [{ id: "pier", label: "雾中码头", aspect: "16/9", focus: [0.5, 0.3] as const }] },
]
const at = (t: MediaVariantTarget) =>
  t.kind === "illustration" ? `/media/${t.catalog}/${t.item}/${t.nodeId}/${t.occurrence ?? 0}` : undefined

it("a turn's pictures are resolved for the page, each occurrence its own, after the paragraph it names", () => {
  const turn = committedTurn(node, 1, undefined, { catalogs, resolveTarget: at })
  assert.deepEqual(turn.illustrations, [
    {
      kind: "catalog",
      catalog: "crossings",
      id: "pier",
      afterParagraph: 1,
      label: "雾中码头",
      src: "/media/crossings/pier/4/0",
      aspect: "16/9",
      focus: [0.5, 0.3],
    },
    {
      kind: "catalog",
      catalog: "crossings",
      id: "pier",
      afterParagraph: 3,
      label: "雾中码头",
      src: "/media/crossings/pier/4/1",
      aspect: "16/9",
      focus: [0.5, 0.3],
    },
  ])
  // with nothing to resolve them by, a host still learns where they go and what they are
  assert.deepEqual(
    committedTurn(node, 1).illustrations.map((i) => [i.kind === "catalog" && i.id, i.afterParagraph, i.label, i.src]),
    [
      ["pier", 1, "pier", undefined],
      ["pier", 3, "pier", undefined],
    ],
  )
  const media = { catalogs, resolveTarget: at }
  assert.equal(readerLine([node], undefined, media).line[0], readerLine([node], undefined, media).line[0], "kept")
})

it("a companion's pictures and sounds are told apart from a catalog's, each at its own place", () => {
  const made = { agent: "companion:illustrator", hash: "a".repeat(64), url: "/__media/a.png" }
  const [picked] = node.media!.illustrations!
  const turn = committedTurn(
    {
      ...node,
      media: {
        illustrations: [picked, { ...made, itemId: "i1", afterParagraph: 2, label: "灯", aspect: "3/4" }],
        audio: [{ ...made, itemId: "s1", agent: "companion:voice", url: "/__media/a.mp3" }],
      },
    },
    1,
    undefined,
    { catalogs, address: (path) => `/host${path}` },
  )
  assert.deepEqual(
    turn.illustrations.map((i) => i.kind),
    ["catalog", "generated"],
  )
  const { url: _url, ...of } = made
  assert.deepEqual(turn.illustrations[1], {
    kind: "generated",
    ...of,
    itemId: "i1",
    afterParagraph: 2,
    label: "灯",
    aspect: "3/4",
    src: "/host/__media/a.png",
  })
  assert.deepEqual(turn.audio, [
    { ...of, itemId: "s1", agent: "companion:voice", label: "", src: "/host/__media/a.mp3" },
  ])
})
