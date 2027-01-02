// src/polish.ts: the sentence splitter, the wildcard, the dialogue skip, the floor, density ceiling, switch, and splice.
import { laid } from "../support/perform.ts"
import { IN_PROCESS } from "../src/catalog/op.ts"
import { test } from "vite-plus/test"
import { Effect, Schema, Stream } from "effect"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { fake } from "@effect-tavern/provider"
import type { Card } from "../src/card.ts"
import { PackId } from "../src/ids.ts"
import { makeSession, outcome, type Event } from "../src/session.ts"
import { defaultAnswer, readStage, safetyBlocked } from "../support/script.ts"
import { chat, full } from "./cards/index.ts"
import { fieldLexicon } from "../src/lint.ts"
import { compileState, pointerToTokens } from "../src/state.ts"
import {
  Entry,
  type Rule,
  FLOOR,
  guideOf,
  isValidPattern,
  MAX_PATTERN_LENGTH,
  marked,
  mergeTargets,
  patternProblem,
  PolishConfig,
  scan,
  scanEcho,
  scanPreview,
  selectTargets,
  sentences,
  splice,
} from "../src/polish.ts"
import { createStarterPack } from "../src/starter-pack.ts"
import {
  polishGateFilter,
  polishGateQuestions,
  polishParagraphQuestions,
  polishParagraphTargets,
  polishTailQuestions,
  polishTailTargets,
} from "../src/decision.ts"
import { planPolish, polishOp } from "../src/capabilities/polish.ts"
import { routed } from "../src/capabilities/router.ts"

const spans = (t: string) => sentences(t).map(([a, b]) => t.slice(a, b))
test("Sentence bounds: CJK and ASCII terminators (a run counts once), the closing quote after a terminator", async () => {
  // Sentence bounds: CJK and ASCII terminators (a run counts once), the closing quote after a terminator, a line break.
  // A terminator inside dialogue does not end the sentence; leading blanks are not part of one; 3.5 stays whole.
  assert.deepEqual(spans("他走了。她没说话！真的吗？？"), ["他走了。", "她没说话！", "真的吗？？"])
  assert.deepEqual(spans("他说：「好。我走了。」她点头。"), ["他说：「好。我走了。」", "她点头。"])
  assert.deepEqual(spans("他把「江湖」二字写下。"), ["他把「江湖」二字写下。"])
  assert.deepEqual(spans("雨停了\n\n  风起了。"), ["雨停了", "风起了。"])
  assert.deepEqual(spans("It is 3.5 miles. Go on"), ["It is 3.5 miles.", "Go on"])
  const pad = "。".padStart(FLOOR, "雨") // filler: one long sentence of no slop
  // The wildcard: `*` is a short run, so 指节发白 and 指节攥得发白 hit and a run past the ceiling does not.
  const t1 = scan(`${pad}他的指节攥得发白。指节${"长".repeat(20)}白。这不是怕，而是恨。`, lex)
  assert.deepEqual(
    t1.map((t) => [t.id, t.hits, t.tags]),
    [
      ["hit-1", ["指节攥得发白"], ["cliche"]],
      ["hit-2", ["不是怕，而是"], ["cliche"]],
    ],
  )
  const text = `${pad}他的指节攥得发白。`
  const [t] = scan(text, lex)
  assert.equal(text.slice(t.start, t.end), "他的指节攥得发白。") // exact coordinates: the whole sentence
  // Dialogue is skipped: a hit inside 「」 or “” is how people talk; the narration around it still counts.
  assert.deepEqual(scan(`${pad}他说：「我指节都发白了。」`, lex), [])
  assert.deepEqual(scan(`${pad}他说：“不是我，而是他。”`, lex), [])
  assert.equal(scan(`${pad}「走。」他指节发白。`, lex).length, 1)
  // 『』 on its own (心声, 传音) and ‘’ are dialogue too (#63); nested 『』 inside 「」 already was, by depth
  assert.deepEqual(scan(`${pad}他想：『我指节都发白了。』`, lex), [])
  assert.deepEqual(scan(`${pad}她低声道：‘不是我，而是他。’`, lex), [])
  assert.deepEqual(scan(`${pad}他说：「她说过『不是我，而是他』。」`, lex), [])
  assert.equal(scan(`${pad}『走。』他指节发白。`, lex).length, 1)
  assert.deepEqual(spans("他想：『好。我走了。』她点头。"), ["他想：『好。我走了。』", "她点头。"])
  // an apostrophe (’ before a letter) is not a closing quote: outside dialogue it neither ends a sentence nor hides what
  // follows, inside “…” it does not end the speech early
  assert.equal(scan(`${pad}He said don’t. 他指节发白。`, lex).length, 1)
  assert.deepEqual(scan(`${pad}“Don’t say 不是我，而是他.” 她说。`, lex), [])
  assert.deepEqual(spans("“Don’t!” 他走了。"), ["“Don’t!”", "他走了。"])
  // The floor: short prose is never worth a call; an empty lexicon finds nothing.
  assert.deepEqual(scan("他的指节发白。", lex), [])
  assert.deepEqual(scan(text, []), [])
  // The marks the call reads, and the splice: an echoed sentence is a pass-through, a changed one replaces its span only.
  assert.equal(
    marked(text, [t]),
    `${pad}<target id="hit-1" tags="cliche" hits="指节攥得发白">他的指节攥得发白。</target>`,
  )
  assert.equal(splice(text, [t], { "hit-1": "他的指节攥得发白。" }), text)
  assert.equal(splice(text, [t], { "hit-1": "他握紧了拳。" }), `${pad}他握紧了拳。`)
  // Safe deletion (#267): blank answer deletes a sentence or whole paragraph when the turn retains other prose,
  // collapsing orphaned blank lines, and keeps the original only if deleting would empty the entire turn.
  assert.equal(splice(text, [t], { "hit-1": "" }), pad)
  assert.equal(splice(text, [t], { "hit-1": "  \n" }), pad)
  assert.equal(splice(text, [t], { "hit-1": "" }, { allowDelete: false }), text)
  const soloTail = `${pad}\n\n他的指节攥得发白。`
  const [soloTailT] = scan(soloTail, lex)
  assert.equal(splice(soloTail, [soloTailT], { "hit-1": "" }), pad)
  const soloMid = `${pad}\n\n他的指节攥得发白。\n\n窗外起风了。`
  const [soloMidT] = scan(soloMid, lex)
  assert.equal(splice(soloMid, [soloMidT], { "hit-1": "" }), `${pad}\n\n窗外起风了。`)
  const soloHead = `他的指节攥得发白。\n\n${pad}`
  const [soloHeadT] = scan(soloHead, lex)
  assert.equal(splice(soloHead, [soloHeadT], { "hit-1": "" }), pad)
  const allTarget = "他的指节攥得发白。"
  assert.equal(
    splice(allTarget, [{ id: "hit-1", start: 0, end: allTarget.length, hits: ["指节攥得发白"], tags: ["cliche"] }], {
      "hit-1": "",
    }),
    allTarget,
  )
  // Entry schema: tag (closed enum), max (non-negative finite number) and enabled (boolean) are optional; negative/non-finite max fails.
  const decodeEntry = Schema.decodeUnknownSync(Entry)
  assert.deepEqual(decodeEntry({ id: "rule", pattern: "生理性" }), { id: "rule", pattern: "生理性" })
  assert.deepEqual(decodeEntry({ id: "rule", pattern: "像", tag: "density", max: 3, enabled: true }), {
    id: "rule",
    pattern: "像",
    tag: "density",
    max: 3,
    enabled: true,
  })
  assert.deepEqual(decodeEntry({ id: "rule", pattern: "微微", max: 0, enabled: false }), {
    id: "rule",
    pattern: "微微",
    max: 0,
    enabled: false,
  })
  assert.deepEqual(decodeEntry({ id: "rule", pattern: "缓缓", max: 2.5 }), { id: "rule", pattern: "缓缓", max: 2.5 })
  assert.throws(() => decodeEntry({ id: "rule", pattern: "像", tag: "custom" }))
  for (const bad of [-1, -0.1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
    assert.throws(() => decodeEntry({ id: "rule", pattern: "像", max: bad }))
  // enabled: false disables an entry directly in scan; enabled: true or absent still scans.
  assert.deepEqual(scan(text, [{ pattern: "指节.{0,18}?白", tag: "cliche", enabled: false }]), [])
  assert.equal(scan(text, [{ pattern: "指节.{0,18}?白", tag: "cliche", enabled: true }]).length, 1)
  {
    const simile: Rule = { pattern: "像", tag: "density", max: 3 }
    // 1000 chars: 3 hits -> 3 / 1.0 = 3 (at ceiling, not over); 4 hits -> keeps first 3, marks only excess (4th).
    const three = padTo("风像刀。雨像针。雪像盐。", 1000)
    assert.equal(three.length, 1000)
    assert.deepEqual(scan(three, [simile]), [])

    const four = padTo("风像刀，也像刃。雨像针。雪像盐。", 1000)
    assert.equal(four.length, 1000)
    const hits4 = scan(four, [simile])
    assert.deepEqual(
      hits4.map((h) => [h.id, four.slice(h.start, h.end), h.hits, h.tags]),
      [["hit-1", "雪像盐。", ["像"], ["density"]]],
    )

    // Non-1000 length (500 chars, max: 4): allowed = floor(4 * 500 / 1000) = 2; 2 hits = ok, 3 hits marks only the 3rd.
    const half2 = padTo("风像刀。雨像针。", 500)
    assert.equal(half2.length, 500)
    assert.deepEqual(scan(half2, [{ pattern: "像", max: 4 }]), [])
    const half3 = padTo("风像刀。雨像针。雪像盐。", 500)
    assert.equal(half3.length, 500)
    const half3Hits = scan(half3, [{ pattern: "像", max: 4 }])
    assert.equal(half3Hits.length, 1)
    assert.equal(half3.slice(half3Hits[0].start, half3Hits[0].end), "雪像盐。")
    assert.deepEqual(half3Hits[0].tags, ["density"])

    // Dialogue matches do not count toward max: 3 narration hits + 4 dialogue hits in 1000 chars stays at ceiling.
    const quoted = padTo("风像刀。雨像针。雪像盐。她说：「像风像雨像雾像云。」", 1000)
    assert.equal(quoted.length, 1000)
    assert.deepEqual(scan(quoted, [simile]), [])

    // Mixed lexicon: an under-ceiling entry does not pollute a sentence marked by a zero-tolerance entry.
    const mixed = padTo("风像刀，他指节发白。", 1000)
    assert.deepEqual(
      scan(mixed, [simile, { pattern: "指节.{0,18}?白", tag: "cliche" }]).map((h) => [h.hits, h.tags]),
      [[["指节发白"], ["cliche"]]],
    )

    // max: 0 behaves like absent max (zero tolerance); floor 0 handles short and empty prose cleanly.
    assert.equal(scan(text, [{ pattern: "指节.{0,18}?白", max: 0 }]).length, 1)
    assert.deepEqual(scan("", [{ pattern: "像", max: 3 }], 0), [])
    assert.equal(scan("风像刀。", [{ pattern: "像", max: 3 }], 0).length, 1)

    // High-frequency matches in a single sentence must not overflow the call stack.
    const huge = "像".repeat(250_000)
    const hugeHits = scan(huge, [{ pattern: "像" }], 0)
    assert.equal(hugeHits.length, 1)
    assert.equal(hugeHits[0].hits.length, 250_000)
  }
  // The corpus (#254): what scan finds in paragraphs as a turn runs them and in prose written to trip it, under a slop
  // lexicon (wildcards, `max`, an apostrophe) and a card's field-in-prose lexicon as lint builds it, is pinned in polish-corpus.json, so a change to how scan works cannot change what it finds. A line is
  // `<text>:<start>-<end> <hits> # <hints>`. `GOLDEN_WRITE=1 bun run test polish` writes the file anew.
  {
    const fieldsOf = (card: Card) =>
      fieldLexicon(
        compileState(card.state)
          .listFields()
          .map((f) => pointerToTokens(f.pointer).join(".")),
      ) // the very lexicon `field-in-prose` scans with
    const 他你 = fieldLexicon(["他", "你"]) // fields named so that prose is full of them
    const slop: Rule[] = [
      { pattern: "指节.{0,18}?白", tag: "cliche" },
      { pattern: "喉结.{0,18}?滚动", tag: "cliche" },
      { pattern: "嘴角.{0,18}?勾起", tag: "cliche" },
      { pattern: "眼底.{0,18}?闪过一丝", tag: "cliche" },
      { pattern: "不易察觉", tag: "filler" },
      { pattern: "深吸一口气", tag: "filler" },
      { pattern: "绷紧的弦", tag: "cliche" },
      { pattern: "石子.{0,18}?湖", tag: "cliche" },
      { pattern: "空气.{0,18}?凝固", tag: "cliche" },
      { pattern: "漏了一拍", tag: "cliche" },
      { pattern: "仿佛.{0,18}?静止", tag: "cliche" },
      { pattern: "不是.{0,18}?而是", tag: "cliche" },
      { pattern: "像", tag: "density", max: 3 },
      { pattern: "仿佛", max: 1 },
      { pattern: "的", tag: "density", max: 40 },
      { pattern: "了", max: 1000 }, // never over: counted, never marked
      { pattern: "他.{0,18}?她" },
      { pattern: ".{0,18}?的眼" },
      { pattern: "[" }, // invalid regex: safely skipped
      { pattern: "状态栏", enabled: false },
      { pattern: "don’t" },
      { pattern: "a.{0,18}?e" },
      { pattern: "。」" },
      { pattern: "1.{0,18}?2" },
    ]
    const tricky = [
      "他说：「她说过『不是我，而是他』。」然后他的指节发白。“外‘内不是，而是’外”像刀。他看她。",
      "He don’t know. 她说：“Don’t 像 that, rock ’n’ roll.” 他像风。rock ’n’ roll 像 a game. don’t",
      "」像刀。』指节发白。”他不是你，而是我。’像。",
      "「没关上的引号\n他的指节发白。「又一个『嵌套\n像风像雨像雾。",
      "他指节发白像风不是我而是他的的的".repeat(300), // no sentence punctuation at all
      "😀指节发白。𝒜像风，像雨，像雾，像云。👩‍👩‍👧不是你而是我。🀄他的她。\r\n像。",
      "It is 3.5 miles. 像 a.b. 1 2 1、2。hp 3。hp超过3。「hp大于2」。",
      `${"雨".repeat(400)}。风像刀，也像刃。雨像针。雪像盐。${"雨".repeat(400)}。仿佛，仿佛。`,
      "你有3点体力，他超过你2倍，不到1刻钟他就≥你了；「你大于3」，他说。5个你，7他。",
      "",
    ]
    // mostly speech (the mask's other branch): runs of masked code units of every length, nested, with emoji, ended by a
    // closing quote, a line break or the end of the text, with narration hits between them
    const dialogue = [
      "他说：「山川异域。」".repeat(40) + "他的指节发白。",
      Array.from(
        { length: 60 },
        (_, i) => `他说：「${"像风".repeat(i % 7)}不是你，而是我。」${i % 5 ? "" : "她的指节发白。"}`,
      ).join(""),
      "「外『内「三层像刀」内』外」像风。『他不是你』而是我。「「「」」」指节发白。」』”’像雨。",
      "「😀不是你，而是我😀」指节发白。“👩‍👩‍👧像风，像雨”他像雾。‘𝒜’仿佛，仿佛。「🀄",
      "「未完的话像刀\n指节发白像风。“又一句没关上\r\n不是你而是我。『心声\n\n他的她。",
      "“Don’t 像 that,” he said. ‘rock ’n’ roll 像 a game’ 他像风。don’t",
      "你说：「我有3点体力，你超过他2倍」。你有3点体力。他说：「你大于3」，他超过你。「5个你」，7他。",
      "「他说：「她说：「这是第三层像刀」」」".repeat(30) + "他的指节发白，不是你，而是我。「没关上",
    ]
    // passages long enough for the floor and the `max` counts to bite: paragraphs of several sentences, narration and
    // speech by turns, a hit in the middle of a long sentence and one across a comma, and a text with nothing to find
    const passages = [
      [
        "门外的雨下得很大，屋檐的水顺着旧的木柱往下淌，台阶上的青苔被冲得发亮。他放下手里的灯，看了看窗外的天色，没有说话。",
        "桌上的茶凉了。她的手搭在杯沿上，杯里的水面映着灯的影子，影子随着风的起落晃动，又慢慢停住。",
        "「你的伞呢？」她问。「路上的人都走了，只有你的脚步声还在巷子里。」他摇了摇头，把湿的外衣挂在门后的钉子上。",
        "他夸奖了她的手艺，又说起镇上的事：桥头的铺子关了，码头的船也少了，河边的人家都把门板上得早。",
        "屋里的炉火渐渐小了，墙上的钟走得很慢。她起身添了一块柴，火光照亮了她的侧脸和墙角的旧箱子，箱子上的铜锁还是去年的那一把。",
        "「明天的船还开吗？」他问。她没有回答，只是看着窗纸上的水痕，那双带着倦意的眼，像在等另一个人的脚步。",
      ].join("\n\n"),
      `他们沿着河走了很久。${"天色一点点暗下去，对岸的灯一盏一盏亮起来。".repeat(12)}这不是偶然，而是早就说好的事。走到桥头时，他的指节因为攥得太久而发白，她却仿佛什么也没看见，仿佛那只手从来不在那里。\n\n${"风从水面上吹过来，带着一点潮气。".repeat(8)}空气似乎在这一刻凝固了，他深吸一口气，嘴角微微勾起。`,
      "第一段像风，像雨，像雾。\n第二段像雪。\n\n第三段没有比喻。第四句像灯。".repeat(6),
      "灯灭了。有人在门外站了一会儿，又走了。桌上留着一张纸条，字迹很淡。",
      "他的体力是40点，hp为40；你的疑心有3分，bond上升到8。「hp只剩10」，他说。place是3，present。他加了5点，你减了2点。",
    ]
    const cases: [string, string[], Rule[], number][] = [
      ["passages slop", passages, slop, 0],
      ["passages slop floor", passages, slop, FLOOR], // as the polish stage scans a turn
      ["passages fields", passages, fieldsOf(full), 0],
      ["passages fields 他 你", passages, 他你, 0],
      ["tricky slop", tricky, slop, 0],
      ["dialogue slop", dialogue, slop, 0],
      ["dialogue slop floor", dialogue, slop, FLOOR],
      ["dialogue fields 他 你", dialogue, 他你, 0],
      ["tricky fields", tricky, fieldsOf(full), 0],
      ["tricky fields 他 你", tricky, 他你, 0],
    ]
    const found = Object.fromEntries(
      cases.map(([name, texts, lexicon, floor]) => [
        name,
        texts.flatMap((t, i) =>
          scan(t, lexicon, floor).map((x) => `${i}:${x.start}-${x.end} ${x.hits.join("|")} # ${x.tags.join("|")}`),
        ),
      ]),
    )
    const golden = new URL("polish-corpus.json", import.meta.url)
    if (process.env["GOLDEN_WRITE"] === "1") writeFileSync(golden, `${JSON.stringify(found, null, 2)}\n`)
    const pinned = JSON.parse(readFileSync(golden, "utf8")) as Record<string, string[]>
    for (const [name] of cases) assert.deepEqual(found[name], pinned[name], name)
  }
  // An emoji inside dialogue is two code units: the hit after it belongs to the sentence it is in. (Before #254 the mask
  // counted code points, and this hit was laid on the first sentence; the one result the fix changed.)
  {
    const t = "「😀😀😀😀😀😀」第一句没事。状态栏在第二句。"
    assert.deepEqual(
      scan(t, [{ pattern: "状态栏" }], 0).map((x) => [t.slice(x.start, x.end), x.hits]),
      [["状态栏在第二句。", ["状态栏"]]],
    )
  }
})

test("Polish v2: alternation, widened wildcard, inline scare-quotes, mergeTargets, scanEcho, and compact fieldLexicon", () => {
  const pad = "。".padStart(FLOOR, "雨")
  // 1. Standard RegExp patterns (alternation, quantifiers, character classes)
  const altRules: Rule[] = [
    { pattern: "嘴角.{0,18}?(勾起|挂着).{0,18}?弧度", tag: "cliche" },
    { pattern: "不是.{0,18}?而是", tag: "cliche" },
  ]
  const s1 = `${pad}她嘴角挂着一抹似笑非笑的弧度。这不是那种急切的、粗暴的套弄，而是慢慢逼近。`
  const h1 = scan(s1, altRules)
  assert.equal(h1.length, 2)
  assert.deepEqual(h1[0].hits, ["嘴角挂着一抹似笑非笑的弧度"])
  assert.deepEqual(h1[1].hits, ["不是那种急切的、粗暴的套弄，而是"])

  // 1b. Per-sentence & dialogue isolation: `.*` never crosses sentence terminators or bridges across dialogue
  assert.deepEqual(scan(`${pad}不是明天。而是今天。`, [{ pattern: "不是.*而是" }]), [])
  assert.deepEqual(scan(`${pad}他指节「不要」发白。`, [{ pattern: "指节.*发白" }]), [])
  assert.deepEqual(scan(`${pad}他只回了一句“深吸一口气”便走了。`, [{ pattern: "深吸了?一口气" }]), [])

  // 2. Short mid-sentence inline scare-quotes (“异常”, “被包裹”) remain visible to the scanner while real speech stays masked
  const scare = `${pad}那位“异常”的少女停在灯下，这感觉不是“被包裹”，而是被锁死。她说：“不是我，而是他。”`
  const hScare = scan(scare, [{ pattern: "不是.{0,18}?而是" }, { pattern: "“异常”" }])
  assert.equal(hScare.length, 1)
  assert.deepEqual(hScare[0].hits, ["不是“被包裹”，而是", "“异常”"])

  // 3. mergeTargets: merges adjacent hit sentences in the same paragraph, not across paragraphs or clean sentences
  const multi = `${pad}\n\n他眼底闪过一丝慌乱。他的指节捏得发白。\n\n她深吸一口气。窗外下着雨。空气仿佛凝固了。`
  const rawTargets = scan(multi, [
    { pattern: "眼底.{0,18}?闪过一丝", tag: "cliche" },
    { pattern: "指节.{0,18}?白", tag: "cliche" },
    { pattern: "深吸.{0,4}?一口气", tag: "filler" },
    { pattern: "空气.{0,18}?凝固", tag: "cliche" },
  ])
  assert.equal(rawTargets.length, 4)
  const merged = mergeTargets(multi, rawTargets)
  assert.equal(merged.length, 3)
  assert.equal(multi.slice(merged[0].start, merged[0].end), "他眼底闪过一丝慌乱。他的指节捏得发白。")
  assert.deepEqual(merged[0].tags, ["cliche"])
  assert.equal(multi.slice(merged[1].start, merged[1].end), "她深吸一口气。")
  assert.equal(multi.slice(merged[2].start, merged[2].end), "空气仿佛凝固了。")

  // 4. scanEcho: detects repeated descriptive phrases across recent turns, ignores whitelisted entity names & dialogue
  const hist = [
    "浅见诗织转过身，银紫色的竖瞳在灯下微亮，动作严丝合缝。",
    "浅见诗织没有说话，那双银紫色的竖瞳静静看着你，配合得严丝合缝。",
    "浅见诗织抬起眼，银紫色的竖瞳毫无波澜，神情严丝合缝。",
  ]
  const cur = `${pad}浅见诗织走进来，银紫色的竖瞳扫过桌面。她说：「银紫色的竖瞳和严丝合缝。」`
  const echo = scanEcho(cur, hist, { whitelist: ["浅见诗织"] })
  assert.equal(echo.length, 1)
  assert.equal(cur.slice(echo[0].start, echo[0].end), "浅见诗织走进来，银紫色的竖瞳扫过桌面。")
  assert.ok(echo[0].hits.some((h) => h.includes("银紫色的竖瞳")))
  assert.ok(!echo[0].hits.some((h) => h.includes("浅见诗织")))

  // 4b. Echo never fabricates a contiguous substring that never appeared contiguously in history
  const splitHist = ["银紫竖瞳。紫竖瞳光。", "银紫竖瞳。紫竖瞳光。", "银紫竖瞳。紫竖瞳光。"]
  const splitEcho = scanEcho(`${pad}银紫竖瞳光。`, splitHist)
  assert.ok(!splitEcho.some((x) => x.hits.includes("银紫竖瞳光")))

  // 5. Compact fieldLexicon (#320): 2 patterns per field instead of 34
  const fl = fieldLexicon(["hp", "gold"])
  assert.equal(fl.length, 4)

  // 6. PolishConfig schema
  const decodeConfig = Schema.decodeUnknownSync(PolishConfig)
  assert.deepEqual(
    decodeConfig({
      echo: true,
      judges: [{ id: "j1", label: "结尾钩子", judge: "结尾是否有反问？", scope: "tail" }],
    }),
    {
      echo: true,
      judges: [{ id: "j1", label: "结尾钩子", judge: "结尾是否有反问？", scope: "tail" }],
    },
  )

  // 7. Decision polish helpers: false-positive gate, tail judge, paragraph judge
  const gateText = `${pad}她深吸一口气，扎进水里。他指节捏得发白。`
  const gateTargets = scan(gateText, [{ pattern: "深吸.{0,4}?一口气" }, { pattern: "指节.{0,18}?白" }])
  assert.equal(gateTargets.length, 2)
  const gq = polishGateQuestions({ prose: gateText, targets: gateTargets })
  assert.deepEqual(Object.keys(gq.questions), ["t0", "t1"])
  const filtered = polishGateFilter({ t0: { probability: 0.05 }, t1: { probability: 0.65 } }, gateTargets)
  assert.equal(filtered.value.length, 1)
  assert.deepEqual(filtered.value[0].hits, ["指节捏得发白"])

  // only the hits' paragraphs are sent, each with its place; a target across a break keeps both of its paragraphs
  const at = (text: string, hit: string, through = hit) => ({
    id: hit,
    start: text.indexOf(hit),
    end: text.indexOf(through) + through.length,
    hits: [hit],
    tags: [],
  })
  const scattered = "一段甲。\n\n二段乙乙。\n三段丙。\n\n四段丁。\n五段戊。"
  assert.equal(
    polishGateQuestions({
      prose: scattered,
      targets: [at(scattered, "二段"), at(scattered, "乙。"), at(scattered, "丁", "五段")],
    }).state,
    [
      "<draft>",
      '<p index="2">',
      '<t id="t0">二段</t>乙<t id="t1">乙。</t>',
      "</p>",
      "",
      '<p index="4">',
      '四段<t id="t2">丁。\n五段</t>戊。',
      "</p>",
      "</draft>",
    ].join("\n"),
  )

  const multiPara = "第一段很干净。\n\n第二段也没问题。\n\n第三段：不知道下次会是谁呢？"
  const tailJudges = [{ id: "j-hook", label: "迎合钩子", judge: "结尾是否有互动反问？", scope: "tail" as const }]
  const tq = polishTailQuestions({ prose: multiPara, judges: tailJudges })
  assert.ok(!tq.state.includes("第一段"))
  assert.ok(tq.state.includes("第三段"))
  const tOut = polishTailTargets({ j0: { probability: 0.95 } }, tailJudges, tq.lastPara)
  assert.equal(tOut.value?.length, 1)
  assert.equal(multiPara.slice(tOut.value[0].start, tOut.value[0].end), "第三段：不知道下次会是谁呢？")
  assert.equal(polishTailTargets({ j0: { type: "refusal" } }, tailJudges, tq.lastPara).value, undefined)

  const paraJudges = [{ id: "j-mind", label: "越权心理", judge: "是否替玩家下心理结论？", scope: "paragraph" as const }]
  const pq = polishParagraphQuestions({ prose: multiPara, judges: paraJudges })
  assert.equal(Object.keys(pq.questions).length, 3)
  const pOut = polishParagraphTargets(
    { j0_p0: { probability: 0.02 }, j0_p1: { probability: 0.92 }, j0_p2: { probability: 0.05 } },
    paraJudges,
    pq.paras,
  )
  assert.equal(pOut.value?.length, 1)
  assert.equal(multiPara.slice(pOut.value[0].start, pOut.value[0].end), "第二段也没问题。")
  assert.equal(
    polishParagraphTargets(
      { j0_p0: { type: "refusal" }, j0_p1: { type: "refusal" }, j0_p2: { type: "refusal" } },
      paraJudges,
      pq.paras,
    ).value,
    undefined,
  )

  // 7b. >12 paragraphs are chunked into 12 contiguous blocks so trailing paragraphs are never dropped
  const longProse = Array.from({ length: 15 }, (_, i) => `第${i + 1}段正文。`).join("\n\n")
  const longQ = polishParagraphQuestions({ prose: longProse, judges: paraJudges })
  assert.equal(longQ.paras.length, 12)
  assert.equal(longQ.paras[longQ.paras.length - 1].end, longProse.length)
  assert.ok(longQ.state.includes("第15段正文。"))

  // 8. Regressions: nested quotes sentence split, wildcard inside alternation, blank pattern, English cross-sentence,
  //    adjacent whitelist masking & particle prefix in scanEcho, XML attribute escaping, and gate hint forwarding.
  assert.deepEqual(spans("他说：「她说：『走！』」他指节发白。"), ["他说：「她说：『走！』」", "他指节发白。"])
  assert.equal(scan(`${pad}她倒吸了一口凉气。`, [{ pattern: "(深吸.{0,4}?一口气|倒吸.{0,4}?一口凉气)" }]).length, 1)
  assert.deepEqual(scan(`${pad}这里 有 空格。`, [{ pattern: "[" }]), [])
  assert.deepEqual(scan(`${pad}First sentence. Second sentence.`, [{ pattern: "sentence.*Second" }]), [])
  const crossRewind = `${pad}Not a. Not b, but c.`
  const crossHits = scan(crossRewind, [{ pattern: "Not.{0,18}?but" }])
  assert.equal(crossHits.length, 1)
  assert.equal(crossRewind.slice(crossHits[0].start, crossHits[0].end), "Not b, but c.")

  // 8b. Pattern validation and token-level scanPreview
  assert.equal(isValidPattern("深吸了?一口气"), true)
  assert.equal(isValidPattern(""), false)
  assert.equal(isValidPattern("[unclosed"), false)
  const preview = scanPreview("他指节泛白，低声说：「我指节发白。」他活动指节。天色泛白。", {
    pattern: "指节.{0,12}?白",
    tag: "cliche",
  })
  assert.equal(preview.map((p) => p.text).join(""), "他指节泛白，低声说：「我指节发白。」他活动指节。天色泛白。")
  assert.deepEqual(
    preview.filter((p) => p.hit).map((p) => p.text),
    ["指节泛白"],
  )

  const crlfTail = `${pad}\r\n\r\n他的指节攥得发白。`
  const [crlfT] = scan(crlfTail, lex)
  assert.equal(splice(crlfTail, [crlfT], { "hit-1": "" }), pad)

  const adjHist = [
    "浅见诗织银紫色的竖瞳看着你，他的那双银紫眼眸很亮。",
    "浅见诗织银紫色的竖瞳微微一缩，他的那双银紫眼眸没移开。",
    "浅见诗织银紫色的竖瞳垂下，他的那双银紫眼眸暗了些。",
  ]
  const adjCur = `${pad}浅见诗织银紫色的竖瞳扫过来，他的那双银紫眼眸静静凝视。`
  const adjEcho = scanEcho(adjCur, adjHist, { whitelist: ["浅见诗织"] })
  assert.equal(adjEcho.length, 1)
  assert.ok(adjEcho[0].hits.some((h) => h.includes("银紫色的竖瞳")))
  assert.ok(adjEcho[0].hits.some((h) => h.includes("银紫眼眸")))
  assert.ok(!adjEcho[0].hits.some((h) => h.includes("浅见诗织")))

  assert.equal(
    marked("a", [{ id: "hit-1", start: 0, end: 1, hits: ['a"b&<c'], tags: [] }]),
    `<target id="hit-1" hits="a&quot;b&amp;&lt;c">a</target>`,
  )

  const hintedGate = polishGateQuestions({
    prose: `${pad}他掏出手机看了一眼。`,
    targets: [{ id: "hit-1", start: pad.length, end: pad.length + 10, hits: ["手机"], tags: ["tone"] }],
  })
  assert.ok((hintedGate.questions["t0"] as { instructions: string }).instructions.includes("时代或画风违和用语"))

  // 9. Echo trims leading/trailing particles (`的`, `地`) so fragments like `严丝合缝地` or `的奶白色` are never emitted raw
  const edgeHist = [
    "她严丝合缝地贴上来，露出纤细的奶白色小腿。",
    "两人严丝合缝地靠在一起，灯光落在大片的奶白色皮肤上。",
    "呼吸严丝合缝地重合，裙摆下的奶白色长腿微颤。",
  ]
  const edgeCur = `${pad}她严丝合缝地贴近，裙摆下露出晃眼的奶白色长腿。`
  const edgeEcho = scanEcho(edgeCur, edgeHist)
  assert.equal(edgeEcho.length, 1)
  assert.deepEqual(edgeEcho[0].hits, ["严丝合缝"])
  assert.deepEqual(edgeEcho[0].tags, ["echo"])

  // 10. guideOf deduplicates repeated tags once and appends unique judge notes
  const guide = guideOf([
    { id: "hit-1", start: 0, end: 5, hits: ["a"], tags: ["echo"] },
    { id: "hit-2", start: 6, end: 10, hits: ["b"], tags: ["density", "echo"] },
    { id: "hit-3", start: 11, end: 15, hits: ["c"], tags: ["echo"] },
    { id: "hit-4", start: 16, end: 20, hits: ["结尾钩子"], tags: [], notes: ["结尾钩子：是否有反问？"] },
  ])
  assert.equal(guide.length, 3)
  assert.ok(guide[0].startsWith("- density: "))
  assert.ok(guide[1].startsWith("- echo: "))
  assert.equal(guide[2], "- 结尾钩子：是否有反问？")

  // 11. selectTargets caps over-budget turns by priority (judge > zero-tolerance > density/multi-echo > isolated echo) in document order
  const many = [
    { id: "hit-1", start: 0, end: 5, hits: ["水磨石地面"], tags: ["echo" as const] },
    { id: "hit-2", start: 6, end: 10, hits: ["风衣", "婚戒", "高跟鞋"], tags: ["echo" as const] },
    { id: "hit-3", start: 11, end: 15, hits: ["成熟人妻"], tags: ["echo" as const] },
    { id: "hit-4", start: 16, end: 20, hits: ["深吸一口气"], tags: ["filler" as const] },
    { id: "hit-5", start: 21, end: 25, hits: ["彻底"], tags: ["density" as const] },
    { id: "hit-6", start: 26, end: 30, hits: ["结尾钩子"], tags: [], notes: ["结尾钩子：反问"] },
  ]
  const capped = selectTargets(many, 4)
  assert.deepEqual(
    capped.map((x) => [x.id, x.hits]),
    [
      ["hit-1", ["风衣", "婚戒", "高跟鞋"]],
      ["hit-2", ["深吸一口气"]],
      ["hit-3", ["彻底"]],
      ["hit-4", ["结尾钩子"]],
    ],
  )
})

const lex: Rule[] = [{ pattern: "指节.{0,18}?白", tag: "cliche" }, { pattern: "不是.{0,18}?而是" }]

// max: hits allowed per 1000 characters of scanned prose; only strictly above max marks all hit sentences.
const padTo = (s: string, len: number) => `${"雨".repeat(len - s.length - 1)}。${s}`

test("polish short-circuits full-text paragraph judge after gate block and marks unsettled tail/paragraph judges as skip", async () => {
  const draft = `${"雨".repeat(FLOOR)}。他的指节攥得发白。\n\n第二段继续推进。\n\n第三段：不知道下次会是谁呢？`
  const seenStates: string[] = []
  const S = makeSession({
    card: { ...chat, lore: [], theaters: [] },
    rows: () => ({
      pack: {
        id: PackId.make("p1"),
        name: "p1",
        lexicon: [{ id: "knuckle", pattern: "指节.{0,18}?白", tag: "cliche" as const }],
        polish: {
          judges: [
            { id: "j-tail", label: "结尾钩子", judge: "结尾是否有反问？", scope: "tail" as const },
            { id: "j-para", label: "越权心理", judge: "是否替玩家下心理结论？", scope: "paragraph" as const },
          ],
        },
      },
    }),
    model: (phase) =>
      fake((o) => {
        if (phase === "narrate") return { text: draft }
        if (phase === "polish") return { text: JSON.stringify({ "hit-1": "他握紧了拳。" }) }
        return defaultAnswer(readStage(o))
      }),
    decision: () => ({
      modelId: "fake-decision",
      decide: (state) => {
        seenStates.push(typeof state === "string" ? state : JSON.stringify(state))
        return Effect.fail(safetyBlocked())
      },
    }),
  })
  const g = laid(S, { text: "开场。" }).node!
  const calls: Extract<Event, { kind: "call" }>[] = []
  await Effect.runPromise(
    outcome(
      S.perform({ kind: "advance", parent: g.id, input: { text: "继续" } }).pipe(
        Stream.tap((e) =>
          Effect.sync(() => {
            if (e.kind === "call") calls.push(e)
          }),
        ),
      ),
    ),
  )
  // Gate (the hit's paragraph only) and tail (trailing 2 paragraphs only) ran; paragraph (full text with <p id="p0">) was short-circuited
  assert.equal(seenStates.length, 2)
  assert.ok(seenStates[0].includes('<t id="t0">') && !seenStates[0].includes("第二段"))
  assert.ok(seenStates[1].includes("第三段") && !seenStates[1].includes("指节攥得发白"))
  assert.ok(!seenStates.some((s) => s.includes('<p id="p0">')))

  const polishDecisions = calls.filter((c) => c.phase === "polish" && c.via === "decision")
  assert.equal(polishDecisions.length, 3)
  assert.equal((polishDecisions[0].out as { verdict: string }).verdict, "skip")
  assert.equal((polishDecisions[1].out as { verdict: string }).verdict, "skip")
  assert.equal((polishDecisions[2].out as { verdict: string }).verdict, "skip")
  assert.equal((polishDecisions[2].out as { error?: string }).error, "backoff:blocked")
})

test("planPolish and polishOp thread minLength across lexicon, capped, echo, judges and motifs while keeping guard independent", async () => {
  const shortProse = "青石板湿冷如铁。他的指节攥得发白。然而风还是停了。"
  assert.ok(shortProse.length < FLOOR)
  const history = ["第一回，青石板湿冷如铁。", "第二回，青石板湿冷如铁。", "第三回，青石板湿冷如铁。"]
  const baseInput = {
    prose: shortProse,
    lexicon: [
      { id: "zero", pattern: "指节.{0,18}?白" },
      { id: "cap", pattern: "然而", max: 1 },
    ],
    polish: {
      echo: true,
      judges: [{ id: "hook", label: "结尾钩子", judge: "结尾是否有反问？", scope: "tail" as const }],
    },
    recentProse: history,
    avoidMotifs: ["青石板"],
  }

  // Default floor (200): all 5 length-gated passes stay idle on <200 char prose
  const defaultPlan = planPolish(baseInput, true)
  assert.equal(defaultPlan.idle, true)
  assert.deepEqual(
    [
      defaultPlan.zeroTargets.length,
      defaultPlan.cappedTargets.length,
      defaultPlan.echoTargets.length,
      defaultPlan.judges.length,
      defaultPlan.motifs,
    ],
    [0, 0, 0, 0, undefined],
  )

  // Story guard rules remain independent of minLength even on short prose
  const withGuard = planPolish({ ...baseInput, guard: ["主角不能开口说话"] }, true)
  assert.equal(withGuard.idle, false)
  assert.deepEqual(
    withGuard.judges.map((j) => j.id),
    ["guard-0"],
  )

  // minLength: 0 activates all 5 length-gated passes on short prose
  const unlockedPlan = planPolish({ ...baseInput, minLength: 0 }, true)
  assert.equal(unlockedPlan.idle, false)
  assert.equal(unlockedPlan.zeroTargets.length, 1)
  assert.equal(unlockedPlan.cappedTargets.length, 1)
  assert.equal(unlockedPlan.echoTargets.length, 1)
  assert.deepEqual(unlockedPlan.motifs, ["青石板"])
  assert.deepEqual(
    unlockedPlan.judges.map((j) => j.id),
    ["hook", "recent-motifs"],
  )

  // polishOp: 0 calls at default floor, 1 call with minLength: 0
  const model = fake(() => ({ text: JSON.stringify({ "hit-1": "石阶冰凉。他握住了刀柄。风停了。" }) }))
  const skipped = await Effect.runPromise(
    routed(polishOp.run({ prose: shortProse, lexicon: [{ id: "zero", pattern: "指节.{0,18}?白" }] }, IN_PROCESS), {
      model,
    }),
  )
  assert.deepEqual(skipped, { prose: shortProse, changed: false, callsMade: 0 })

  const rewritten = await Effect.runPromise(
    routed(
      polishOp.run(
        {
          prose: shortProse,
          minLength: 0,
          lexicon: [{ id: "zero", pattern: "指节.{0,18}?白" }],
        },
        IN_PROCESS,
      ),
      { model },
    ),
  )
  assert.equal(rewritten.callsMade, 1)
  assert.equal(rewritten.changed, true)
  assert.equal(rewritten.rawProse, shortProse)
})

test("rejects unsafe/ReDoS lexicon regexes while preserving starter-pack rules and non-stalling scan/scanPreview", () => {
  // All starter-pack lexicon patterns must remain valid and safe
  const starter = createStarterPack()
  assert.ok((starter.lexicon?.length ?? 0) > 0)
  for (const entry of starter.lexicon ?? []) {
    assert.equal(patternProblem(entry.pattern), undefined, `starter pattern rejected: ${entry.id} (${entry.pattern})`)
    assert.equal(isValidPattern(entry.pattern), true, `starter pattern invalid: ${entry.id}`)
  }

  // Known ReDoS / unsafe patterns must be rejected
  const unsafePatterns = [
    "(a+)+$",
    "(a*)*$",
    "([a-z]+)+$",
    "(a|aa)+$",
    "(a|a)+$",
    "(a?)+$",
    "(a{1,5}){2,}$",
    "a+a+$",
    ".*.*$",
    "(?=a)a",
    "(?!a)b",
    "(?<=a)b",
    "(?<!a)b",
    "(a)\\1",
    "(?<g>a)\\k<g>",
    "a{1,200}",
    "a?".repeat(20) + "a".repeat(20),
    "(a|a)".repeat(16),
  ]
  for (const pattern of unsafePatterns) {
    assert.equal(isValidPattern(pattern), false, `unsafe pattern accepted: ${pattern}`)
    const problem = patternProblem(pattern)
    assert.equal(problem?.kind, "unsafe", `expected unsafe kind for ${pattern}, got ${problem?.kind}`)
  }

  // Overlong pattern rejected
  const tooLong = "a".repeat(MAX_PATTERN_LENGTH + 1)
  assert.equal(isValidPattern(tooLong), false)
  assert.equal(patternProblem(tooLong)?.kind, "too-long")

  // Max-length literal still accepted
  assert.equal(isValidPattern("a".repeat(MAX_PATTERN_LENGTH)), true)

  // Execution path must skip unsafe rules without stalling even if loaded directly
  const evilInput = "a".repeat(29) + "!"
  const t0 = performance.now()
  assert.deepEqual(scan(evilInput, [{ pattern: "(a+)+$" }], 0), [])
  const preview = scanPreview(evilInput, { pattern: "(a+)+$" })
  const elapsed = performance.now() - t0
  assert.deepEqual(preview, [{ text: evilInput, hit: false }])
  assert.ok(elapsed < 100, `scan/scanPreview stalled for ${elapsed}ms on unsafe pattern`)
})
