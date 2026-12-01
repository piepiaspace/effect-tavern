import { defineRule, type ESTree, type SourceCode } from "@oxlint/plugins"
import {
  keyName,
  resolveIdentifier,
  resolveInitializer,
  unwrapNode,
} from "../../anti-slop-effect/shared/effect-modules.ts"

type Node = ESTree.Node
type Call = ESTree.CallExpression

function binding(source: SourceCode, node: Node) {
  if (node.type !== "Identifier") return
  const def = resolveIdentifier(source, node)?.defs[0]
  if (def?.type !== "ImportBinding" || def.parent?.type !== "ImportDeclaration") return
  return {
    module: def.parent.source.value,
    name: def.node.type === "ImportSpecifier" ? keyName(def.node.imported) : "default",
  }
}

const runners = new Set(["bun:test", "node:test", "vitest", "@jest/globals"])
const nodeAssert = /^(?:node:)?assert(?:\/strict)?$/
function testApi(source: SourceCode, node: Node, names: string[]) {
  if (node.type !== "Identifier") return false
  const imported = binding(source, node)
  return imported
    ? runners.has(imported.module) && names.includes(imported.name ?? "")
    : names.includes(node.name) && !resolveIdentifier(source, node)?.defs.length
}

function assertion(source: SourceCode, call: Call) {
  const callee = call.callee
  if (callee.type === "Identifier") {
    const api = binding(source, callee)
    if (api && nodeAssert.test(api.module))
      return { method: api.name === "default" ? "ok" : api.name, args: call.arguments }
  }
  if (callee.type !== "MemberExpression") return
  const method = keyName(callee.property)
  const api = binding(source, callee.object)
  if (api && nodeAssert.test(api.module)) return { method, args: call.arguments }
  let subject = callee.object
  while (subject.type === "MemberExpression") subject = subject.object
  if (subject.type === "CallExpression" && testApi(source, subject.callee, ["expect"]))
    return {
      method:
        method === "toThrow" && callee.object.type === "MemberExpression" && keyName(callee.object.property) === "not"
          ? "doesNotThrow"
          : method,
      args: [...subject.arguments, ...call.arguments],
    }
}

// Most tests here are executable Bun scripts. Named test callbacks have their own assertions.
function testScope(source: SourceCode, node: Node): Node {
  for (let p: Node | null = node.parent; p; p = p.parent) {
    if (p.type === "CallExpression" && testApi(source, p.callee, ["it", "test"])) return p
    if (p.parent?.type === "Program" && p.type === "BlockStatement") return p
  }
  return source.ast
}

export const noWeakOnlyAssertions = defineRule({
  create(context) {
    const groups = new Map<Node, { first: Call; strong: boolean }>()
    return {
      CallExpression(node) {
        const a = assertion(context.sourceCode, node)
        if (!a) return
        const scope = testScope(context.sourceCode, node)
        const group = groups.get(scope) ?? { first: node, strong: false }
        const subject = a.args[0]
        const weak =
          ["doesNotThrow", "doesNotReject", "toBeDefined", "toBeTruthy"].includes(a.method ?? "") ||
          (a.method === "ok" &&
            (subject?.type === "Identifier" || subject?.type === "MemberExpression" || subject?.type === "Literal"))
        group.strong ||= !weak
        groups.set(scope, group)
      },
      "Program:exit"() {
        const scriptHasStrongAssertion = [...groups.values()].some((g) => g.strong)
        for (const [scope, group] of groups)
          if (!group.strong && (scope !== context.sourceCode.ast || !scriptHasStrongAssertion))
            context.report({ node: group.first, message: "Assert an observable result of the operation." })
      },
    }
  },
})

export const noConstantPin = defineRule({
  create(context) {
    return {
      CallExpression(node) {
        const a = assertion(context.sourceCode, node)
        if (
          !a ||
          !["equal", "strictEqual", "deepEqual", "deepStrictEqual", "toBe", "toEqual", "toStrictEqual"].includes(
            a.method ?? "",
          )
        )
          return
        const [left, right] = a.args
        if (
          left &&
          right &&
          ((binding(context.sourceCode, left) && right.type === "Literal") ||
            (binding(context.sourceCode, right) && left.type === "Literal"))
        )
          context.report({ node, message: "Test the behavior that consumes the constant." })
      },
    }
  },
})

// Follow local initializers and call chains so readFile(path), Bun.file(path).text() and
// readFile(new URL(path, import.meta.url)) are recognized even when the assertion is later.
function contains(node: Node, source: SourceCode, matches: (n: Node) => boolean, seen = new Set<Node>()): boolean {
  node = unwrapNode(node)
  if (seen.has(node)) return false
  seen.add(node)
  if (matches(node)) return true
  switch (node.type) {
    case "Identifier": {
      const init = resolveInitializer(source, node)
      return !!init && contains(init, source, matches, seen)
    }
    case "ChainExpression":
      return contains(node.expression, source, matches, seen)
    case "AwaitExpression":
      return contains(node.argument, source, matches, seen)
    case "CallExpression":
    case "NewExpression":
      return (
        contains(node.callee, source, matches, seen) ||
        node.arguments.some((arg) => contains(arg, source, matches, seen))
      )
    case "MemberExpression":
      return contains(node.object, source, matches, seen)
    case "BinaryExpression":
    case "LogicalExpression":
      return contains(node.left, source, matches, seen) || contains(node.right, source, matches, seen)
    default:
      return false
  }
}

export const noSourceTextAssertions = defineRule({
  create(context) {
    const source = context.sourceCode
    const tsPath = (n: Node) =>
      (n.type === "Literal" && typeof n.value === "string" && /\.[cm]?tsx?$/.test(n.value)) ||
      (n.type === "TemplateLiteral" && /\.[cm]?tsx?$/.test(n.quasis.at(-1)?.value.raw ?? ""))
    const sourceRead = (n: Node) => {
      if (n.type !== "CallExpression" || !n.arguments[0]) return false
      const c = n.callee
      const api = binding(source, c.type === "MemberExpression" ? c.object : c)
      const method = c.type === "MemberExpression" ? keyName(c.property) : api?.name
      const fileRead =
        api && /^(?:node:)?fs(?:\/promises)?$/.test(api.module) && (method === "readFile" || method === "readFileSync")
      const bunFile =
        c.type === "MemberExpression" && c.object.type === "Identifier" && c.object.name === "Bun" && method === "file"
      return !!(fileRead || bunFile) && contains(n.arguments[0], source, tsPath)
    }
    return {
      CallExpression(node) {
        const a = assertion(source, node)
        if (a?.args.some((arg) => contains(arg, source, sourceRead)))
          context.report({ node, message: "Test observable behavior. Check TypeScript source constraints in Oxlint." })
      },
    }
  },
})
