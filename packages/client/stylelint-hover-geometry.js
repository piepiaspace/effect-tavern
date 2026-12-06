// A :hover that moves or resizes the element under the pointer can pull its edge out from under it: hover drops,
// the box springs back, hover returns: the edge flickers. Move a child or a sibling instead; identity values
// (a reduced-motion reset) pass.
import stylelint from "stylelint"

const {
  createPlugin,
  utils: { report, ruleMessages, validateOptions },
} = stylelint

const ruleName = "tavern/no-hover-geometry"
const messages = ruleMessages(ruleName, {
  rejected: (prop, selector) =>
    `"${String(prop)}" moves the hovered element itself in "${String(selector)}"; move a child instead`,
})
const GEOMETRY =
  /^(transform|translate|scale|rotate|top|right|bottom|left|inset(-.+)?|margin(-.+)?|padding(-.+)?|(min-|max-)?(width|height)|border(-.+)?-width)$/
const IDENTITY = /^(none|0(px|deg)?( 0(px|deg)?)*|1( 1)*)$/

/** Splits at depth 0 (outside parentheses and brackets) wherever `at` matches. */
const split = (s, at) => {
  const out = []
  let depth = 0
  let cur = ""
  for (const ch of s) {
    if (ch === "(" || ch === "[") depth++
    if (ch === ")" || ch === "]") depth--
    if (depth === 0 && at.test(ch)) {
      out.push(cur)
      cur = ""
    } else cur += ch
  }
  out.push(cur)
  return out.map((x) => x.trim()).filter(Boolean)
}
const ruleAbove = (node) => {
  let p = node.parent
  while (p && p.type !== "rule" && p.type !== "root") p = p.parent
  return p?.type === "rule" ? p : null
}
/** The rule's selectors with nesting resolved. */
const resolve = (rule) => {
  const own = split(rule.selector, /,/)
  const parent = ruleAbove(rule)
  if (!parent) return own
  const outer = resolve(parent)
  return own.flatMap((s) => outer.map((p) => (s.includes("&") ? s.replaceAll("&", p) : `${p} ${s}`)))
}
/** Whether the element a selector picks is the hovered one. A hover inside :has() or :not() is another element's; inside
 *  :is() or :where() it counts when that argument's own subject is hovered. A pseudo-element's box is drawn, not hit:
 *  it may move. */
const hoversSubject = (selector) => {
  const compound = split(selector, /[\s>+~]/).at(-1) ?? ""
  if (/::[\w-]+$/.test(compound)) return false
  let rest = ""
  for (let i = 0; i < compound.length; i++) {
    const m = /^:(has|not|is|where)\(/.exec(compound.slice(i))
    if (!m) {
      rest += compound[i]
      continue
    }
    const start = i + m[0].length
    let depth = 1
    for (i = start; i < compound.length; i++) {
      if (compound[i] === "(") depth++
      if (compound[i] === ")" && --depth === 0) break
    }
    if ((m[1] === "is" || m[1] === "where") && split(compound.slice(start, i), /,/).some(hoversSubject)) return true
  }
  return /:hover\b/.test(rest)
}

const rule = (primary) => (root, result) => {
  if (!validateOptions(result, ruleName, { actual: primary })) return
  root.walkDecls((decl) => {
    if (!GEOMETRY.test(decl.prop) || IDENTITY.test(decl.value.trim())) return
    const owner = ruleAbove(decl)
    const hit = owner && resolve(owner).find(hoversSubject)
    if (hit) report({ ruleName, result, node: decl, word: decl.prop, message: messages.rejected(decl.prop, hit) })
  })
}
rule.ruleName = ruleName
rule.messages = messages

export default createPlugin(ruleName, rule)
