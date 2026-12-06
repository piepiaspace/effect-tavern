import type { ESTree, Scope, SourceCode, Variable } from "@oxlint/plugins";

/** Resolve an identifier node to its binding by walking lexical scopes upward. */
export function resolveIdentifier(sourceCode: SourceCode, identifier: ESTree.Node & { readonly name: string }): Variable | null {
	let scope: Scope | null = sourceCode.getScope(identifier);
	while (scope !== null) {
		const variable = scope.set.get(identifier.name);
		if (variable !== undefined) return variable;
		scope = scope.upper;
	}
	return null;
}

/** Effect modules whose members the Effect rules recognize. */
export type EffectModule = "Effect" | "HttpClient" | "Schedule" | "Stream";

const effectModules: ReadonlySet<string> = new Set<EffectModule>(["Effect", "HttpClient", "Schedule", "Stream"]);

/** Barrels that re-export Effect modules as named exports. */
const moduleBarrels: ReadonlySet<string> = new Set(["effect", "effect/http"]);

/** The module a namespace import of `source` binds: `effect/Schedule` or `effect/http/HttpClient`. */
function namespaceModule(source: string): string {
	if (source.startsWith("effect/http/")) return source.slice("effect/http/".length);
	return source.startsWith("effect/") ? source.slice("effect/".length) : "";
}

/** Local names bound to each Effect module by the file's imports. */
export type EffectModuleNames = ReadonlyMap<EffectModule, ReadonlySet<string>>;

const isEffectModule = (name: string): name is EffectModule => effectModules.has(name);

const importedName = (specifier: ESTree.ImportSpecifier): string =>
	specifier.imported.type === "Identifier" ? specifier.imported.name : specifier.imported.value;

/**
 * Collect `import { Effect } from "effect"`, `import { HttpClient } from "effect/http"`,
 * `import * as Effect from "effect/Effect"`, and `import * as HttpClient from "effect/http/HttpClient"` bindings.
 */
export function collectEffectModuleNames(program: ESTree.Program): EffectModuleNames {
	const names = new Map<EffectModule, Set<string>>();
	const add = (module: EffectModule, local: string) => {
		const existing = names.get(module) ?? new Set<string>();
		existing.add(local);
		names.set(module, existing);
	};

	for (const statement of program.body) {
		if (statement.type !== "ImportDeclaration") continue;
		const source = statement.source.value;
		if (moduleBarrels.has(source)) {
			for (const specifier of statement.specifiers) {
				if (specifier.type !== "ImportSpecifier") continue;
				const name = importedName(specifier);
				if (isEffectModule(name)) add(name, specifier.local.name);
			}
			continue;
		}
		const module = namespaceModule(source);
		if (!isEffectModule(module)) continue;
		for (const specifier of statement.specifiers) {
			if (specifier.type === "ImportNamespaceSpecifier" || specifier.type === "ImportDefaultSpecifier") {
				add(module, specifier.local.name);
			}
		}
	}

	return names;
}

/** Strip parentheses, type assertions and instantiation expressions from a node. */
export function unwrapNode(node: ESTree.Node): ESTree.Node {
	let current = node;
	while (
		current.type === "ParenthesizedExpression" ||
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSTypeAssertion" ||
		current.type === "TSNonNullExpression" ||
		current.type === "TSInstantiationExpression"
	) {
		current = current.expression;
	}
	return current;
}

/** Like {@link unwrapNode}, narrowed to expressions. */
export const unwrapExpression = (expression: ESTree.Expression): ESTree.Expression =>
	unwrapNode(expression) as ESTree.Expression;

/** The member name when `node` is `<module>.<member>` for one of the module's local names, else null. */
export function moduleMemberName(
	node: ESTree.Node | null | undefined,
	names: EffectModuleNames,
	module: EffectModule,
): string | null {
	if (node === null || node === undefined) return null;
	const expression = node.type === "TSInstantiationExpression" ? node.expression : node;
	if (
		expression.type !== "MemberExpression" ||
		expression.computed ||
		expression.object.type !== "Identifier" ||
		!(names.get(module)?.has(expression.object.name) ?? false) ||
		expression.property.type !== "Identifier"
	) {
		return null;
	}
	return expression.property.name;
}

/** The member name when `node` is a call of `<module>.<member>(...)`, else null. */
export function moduleCallName(
	node: ESTree.Node | null | undefined,
	names: EffectModuleNames,
	module: EffectModule,
): string | null {
	return node?.type === "CallExpression" ? moduleMemberName(unwrapExpression(node.callee), names, module) : null;
}

/** The name of a non-computed property key, or null. */
export function keyName(key: ESTree.Node): string | null {
	if (key.type === "Identifier" || key.type === "PrivateIdentifier") return key.name;
	if (key.type === "Literal" && typeof key.value === "string") return key.value;
	return null;
}

/** A function expression, arrow, or declaration. */
export type FunctionNode = ESTree.ArrowFunctionExpression | ESTree.Function;

/** Whether `node` is a function expression, arrow, or declaration. */
export const isFunction = (node: ESTree.Node | null | undefined): node is FunctionNode =>
	node?.type === "ArrowFunctionExpression" ||
	node?.type === "FunctionExpression" ||
	node?.type === "FunctionDeclaration";

/** The initializer of the single declarator an identifier resolves to, or the declared function. */
export function resolveInitializer(
	sourceCode: SourceCode,
	identifier: ESTree.Node & { readonly name: string },
): ESTree.Expression | ESTree.Function | null {
	const variable = resolveIdentifier(sourceCode, identifier);
	if (variable === null || variable.defs.length !== 1) return null;
	const [definition] = variable.defs;
	if (definition === undefined) return null;
	if (definition.type === "FunctionName" && definition.node.type === "FunctionDeclaration") return definition.node;
	if (definition.type !== "Variable" || definition.node.type !== "VariableDeclarator") return null;
	return definition.node.init ?? null;
}
