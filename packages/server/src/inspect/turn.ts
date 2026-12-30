// `turn` and `failed`: nodes read in full (detail.ts), laid out for a person.
import type { OmittedItem } from "@effect-tavern/runtime/src/trace.ts"
import { clipOf, detailOf, type CallView, type Detail, type MediaView, type NamedText, type Step } from "./detail.ts"
import { usageLine, type NodeFacts } from "./facts.ts"
import { block, flat, heading, more, named, seconds, size, troubleBlock, troubleLine } from "./print.ts"
import { at, json, Refusal, str, type Cut, type Obj } from "./raw.ts"
import { answer, chosen, chosenOne, limitOf, type Asked } from "./request.ts"
import type { Conversation, RawNode } from "./source.ts"
import { placeText, scan, type Tree } from "./tree.ts"

const said = (title: string, t: Cut | null): string[] => (t?.text ? [title, ...block(t, "  ")] : [])

const namedLines = (what: string, t: NamedText): string[] => [
  `${what} ${flat(t.name)}${t.about ? ` · ${flat(t.about)}` : ""}${t.hash ? ` · ${size(t.bytes)} ${t.hash.slice(0, 16)}` : ""}${t.found ? "" : " · its text is not in the file"}`,
  ...(t.text.text ? block(t.text, "  ") : []),
]

const mediaLine = (m: MediaView): string =>
  `  ${[
    m.kind,
    flat(m.from),
    ...(m.item === null ? [] : [flat(m.item)]),
    ...(m.label ? [flat(m.label)] : []),
    ...(m.bytes === null ? [] : [size(m.bytes)]),
    `${flat(m.mime)} ${m.hash.slice(0, 16)}`,
    ...(m.held === false ? ["not in the library"] : []),
  ].join(" · ")}`

const stepLines = (s: Step): string[] => {
  if (s.kind === "stage") return [`  ${s.name} ${s.status}${s.error ? `  ${troubleLine(s.error, 200)}` : ""}`]
  if (s.kind !== "tool") return [`  ${s.kind}`, ...(s.output ? block(s.output, "    ") : [])]
  return [
    `  tool ${flat(s.name)} ${flat(s.status)}${s.ms === null ? "" : ` ${seconds(s.ms)}`}`,
    ...(s.input?.text ? ["    input", ...block(s.input, "      ")] : []),
    ...(s.error ? [`    ${troubleLine(s.error, 400)}`] : []),
    ...(s.output?.text ? [`    output${s.hash ? ` ${s.hash.slice(0, 16)}` : ""}`, ...block(s.output, "      ")] : []),
  ]
}

const leftOut = (o: Obj): string => {
  const [id, label] = [str(at<OmittedItem>(o, "id")), str(at<OmittedItem>(o, "label"))]
  return `${[label, id].filter(Boolean).join(" ")} · ${str(at<OmittedItem>(o, "reason")) ?? "?"}`
}

const requestLines = (c: CallView): string[] => {
  if (c.prefix) {
    const p = c.prefix
    if (p.diverged) {
      return [
        `    request (prefix diverged at #${p.shared + 1}; step ${p.ofStep} had ${p.prevCount})`,
        ...(p.delta.text ? block(p.delta, "      ") : []),
      ]
    }
    if (p.added === 0) return [`    request (same ${p.shared} messages as step ${p.ofStep})`]
    return [
      `    request (+${p.added} after ${p.shared} carried from step ${p.ofStep})`,
      ...(p.delta.text ? block(p.delta, "      ") : []),
    ]
  }
  return c.request.text ? ["    request", ...block(c.request, "      ")] : []
}

const callLines = (c: CallView, texts: boolean, clip: (s: string) => Cut): string[] => {
  const usage = usageLine(c.usage)
  const facts = [
    `${c.seq} ${flat(c.phase)}`,
    ...(c.task ? [flat(c.task)] : []),
    ...(c.model ? [flat(c.model)] : []),
    ...(c.ms === null ? [] : [seconds(c.ms)]),
    ...(usage ? [usage] : []),
    ...(c.finish ? [flat(c.finish)] : []),
    ...(c.prefix?.diverged ? [`prefix diverged at #${c.prefix.shared + 1}`] : []),
  ]
  return [
    `  ${facts.join(" · ")}`,
    ...c.troubles.flatMap((t) => troubleBlock(t, "    ", clip)),
    ...(texts ? requestLines(c) : []),
    ...(texts ? c.omitted.map((o) => `    left out ${flat(leftOut(o))}`) : []),
    ...(texts && c.reply.text ? ["    reply", ...block(c.reply, "      ")] : []),
  ]
}

/** A call's request and reply are most of what a node weighs: here they are told by their size unless asked for whole. */
const lines = (d: Detail, full: boolean): string[] => {
  const clip = clipOf(full)
  const place = placeText({ turn: d.turn, onHead: d.onHead, leaves: d.leaves })
  const parent = d.parent === null ? "root" : `under #${d.parent}`
  const children = d.children.length ? ` · then ${d.children.map((id) => `#${id}`).join(" ")}` : ""
  const calls = d.calls.flatMap((c) => callLines(c, full, clip))
  const out = [
    `#${d.node} · ${d.status}${d.sibling ? ` · ${d.sibling}` : ""} · ${place} · ${parent}${children} · ${size(d.bytes)}`,
    ...d.troubles.flatMap((t) => troubleBlock(t, "", clip)),
    ...said("input", d.input.text),
    ...said("note", d.input.note),
    ...(d.input.invoke === null ? [] : [`invoke ${flat(json(d.input.invoke))}`]),
    ...(d.input.refs === null ? [] : [`refs ${flat(json(d.input.refs))}`]),
    ...d.attachments.flatMap((a) => namedLines("attachment", a)),
    ...(d.systemPrompt ? namedLines("", d.systemPrompt).map((l, i) => (i ? l : l.trimStart())) : []),
    ...(d.steps.length ? ["steps", ...d.steps.flatMap(stepLines)] : []),
    ...d.notes.flatMap((n) => namedLines("note", n)),
    ...(d.media.length ? ["media", ...d.media.map(mediaLine)] : []),
    ...(calls.length ? [`calls${full ? "" : " (--full: with their requests and replies)"}`, ...calls] : []),
  ]
  const fields = d.fields.filter((f) => !["[]", "{}", "null"].includes(f.value.text))
  if (fields.length) out.push("other fields")
  for (const f of fields)
    if (f.value.text.length <= 100) out.push(`  ${flat(f.key)} ${flat(f.value.text)}`)
    else out.push(`  ${flat(f.key)} · ${size(f.bytes)}`, ...(full ? block(f.value, "    ") : []))
  return out
}

export const turn = ({ request, about, source }: Asked): string => {
  const c = chosenOne(source, request)
  const id = Number(request.words[0].replace("#", ""))
  const node = source.node(c, id)
  const tree = scan(source, c)
  const facts = tree.nodes.get(id)
  if (!node || !facts) {
    const ids = [...tree.nodes.keys()]
    const span = ids.length
      ? `its ${ids.length} nodes run from #${Math.min(...ids)} to #${Math.max(...ids)}`
      : "it has none"
    throw new Refusal("not-in-file", `no node #${id} in ${named(c)}: ${span}`)
  }
  const detail = detailOf(source, tree, node, facts, clipOf(request.full))
  return answer(request, about, { kind: c.kind, title: c.title, ...detail }, () => [
    `${named(c)} · ${heading(about)}`,
    ...lines(detail, request.full),
  ])
}

/** A failed node keeps its JSON until its tree is known; only as many as will be shown are kept. */
interface Found {
  conversation: Conversation
  tree: Tree
  nodes: { node: RawNode; facts: NodeFacts }[]
}

export const failed = ({ request, about, source }: Asked): string => {
  const limit = limitOf(request)
  const clip = clipOf(request.full)
  const found: Found[] = []
  let total = 0
  for (const c of chosen(source, request)) {
    const nodes: { node: RawNode; facts: NodeFacts }[] = []
    const tree = scan(source, c, (node, facts) => {
      if (!facts.troubles.length) return
      total++
      nodes.push({ node, facts })
      if (limit && nodes.length > limit) nodes.shift()
    })
    if (nodes.length) found.push({ conversation: c, tree, nodes: nodes.reverse() })
  }
  const shown: { conversation: Conversation; detail: Detail }[] = []
  for (const f of found)
    for (const { node, facts } of f.nodes)
      if (!limit || shown.length < limit)
        shown.push({ conversation: f.conversation, detail: detailOf(source, f.tree, node, facts, clip) })
  const result = {
    total,
    shown: shown.length,
    nodes: shown.map((s) => ({ kind: s.conversation.kind, title: s.conversation.title, ...s.detail })),
  }
  return answer(request, about, result, () => [
    `${total} failed · ${heading(about)}`,
    ...shown.flatMap((s) => ["", named(s.conversation), ...lines(s.detail, request.full)]),
    ...more(shown.length, total, "failed nodes"),
  ])
}
