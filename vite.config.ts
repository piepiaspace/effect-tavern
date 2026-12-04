import solidV2 from "eslint-plugin-solid/configs/v2"
import { defineConfig } from "vite-plus"
import effectConfig from "./tsconfig.effect.json" with { type: "json" }

// tsgo uses camelCase diagnostic names. Its Oxlint plugin exposes the same rules in kebab-case.
const effectRules = Object.fromEntries(
  Object.entries(effectConfig.compilerOptions.plugins[0].diagnosticSeverity).map(([name, severity]) => [
    `effecttsgo/${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
    severity,
  ]),
) as Record<string, "off" | "error">

// Bun reads `with { type: "text" }` as the file's text; under Vite that is `?raw`.
const bunText = {
  name: "bun-text-import",
  enforce: "pre" as const,
  transform: (code: string) =>
    code.includes('type: "text"')
      ? {
          code: code.replace(/from\s+(["'])([^"']+)\1\s+with\s+\{\s*type:\s*"text"\s*\}/g, 'from "$2?raw"'),
          map: null,
        }
      : undefined,
}
const suite = (name: string, testTimeout = 5000) => ({
  root: `packages/${name}`,
  plugins: [bunText],
  test: {
    name,
    include: ["test/**/*.test.ts"],
    css: { include: [/\?raw$/] }, // Vitest blanks a stylesheet it is not told to read
    testTimeout,
    hookTimeout: Math.max(testTimeout, 10_000),
  },
})
/** Checks of the repository rather than of a package: `test/<name>`. */
const checks = (name: string, testTimeout?: number) => {
  const { test, ...rest } = suite(name, testTimeout)
  return { ...rest, root: `test/${name}`, test: { ...test, include: ["*.test.ts"] } }
}
const browser = ["browser", "development"]

export default defineConfig({
  // One pool of worker processes over every package, on Bun (`bun --bun vp test`): the host suites use real pids, locks
  // and signals, so a file never shares its process.
  test: {
    pool: "forks",
    maxWorkers: "100%", // by default Vitest keeps a core for itself, which leaves one worker on the two-core CI machine
    projects: [
      suite("provider"),
      // these two spawn processes: the gate under its memory budget, the host with real binaries
      suite("runtime", 60_000),
      suite("server", 60_000),
      suite("app", 60_000), // bundles the page it runs
      checks("release", 60_000), // install.sh, on simulated machines
      checks("tools", 20_000), // what guards this repository; no release depends on it
      {
        ...suite("client"),
        resolve: { conditions: browser },
        ssr: { resolve: { conditions: browser } },
        test: {
          ...suite("client").test,
          exclude: ["test/**/*.node.test.ts"],
          setupFiles: ["test/setup.ts"],
          server: { deps: { inline: [/solid-js/, /@solidjs/, /@ui-sdk/] } },
        },
      },
      // markdown's browser build needs a `document`
      {
        ...suite("client"),
        test: { ...suite("client").test, name: "client-node", include: ["test/**/*.node.test.ts"] },
      },
    ],
  },
  staged: {
    // bold beside CJK punctuation that GitHub shows as asterisks: the punctuation moves outside the markers
    "*.{md,mdx}": "bun tools/mdlint/index.ts --fix",
  },
  fmt: {
    printWidth: 120,
    semi: false,
    ignorePatterns: [
      "site/**",
      "packages/server/src/names.json",
      "packages/runtime/test/polish-corpus.json",
      "tools/oxlint/**",
    ], // standalone Astro docs site, generated name table and polish corpus, and vendored lint rules stay verbatim
  },
  lint: {
    ignorePatterns: ["**/dist/**", "site/**", "tools/oxlint/**"],
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "solid", specifier: "eslint-plugin-solid" }, // the 2.0 rules: removed-api, no-single-arg-create-effect, no-accessor-as-prop …
      { name: "anti-slop-effect", specifier: "./tools/oxlint/anti-slop-effect/index.ts" }, // two rules, UPSTREAM.md
      { name: "tavern", specifier: "./tools/oxlint/tavern/index.ts" }, // our own
    ],
    settings: solidV2.settings,
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      ...solidV2.rules,
      "anti-slop-effect/throw-in-effect-gen": "error", // a throw in an Effect generator is a defect; fail with a tagged error
      "anti-slop-effect/no-unbounded-retry": "error", // every retry policy stops
      // built-ins picked from a trial of @cloudflare/oxlint-config (the preset itself is React-shaped)
      "tavern/documented-id-assertion": "error",
      "tavern/no-id-assertion": "error",
      "tavern/no-record-string-any": "error",
      "prefer-const": "error",
      "preserve-caught-error": "error",
      "typescript/no-unnecessary-type-assertion": "error",
      "typescript/no-unsafe-function-type": "error",
      "typescript/no-empty-object-type": "error",
      "typescript/switch-exhaustiveness-check": [
        "error",
        { allowDefaultCaseForExhaustiveSwitch: true, considerDefaultExhaustiveForUnions: true },
      ],
      "unicorn/prefer-set-has": "error",
    },
    overrides: [
      {
        files: ["packages/provider/**", "packages/runtime/**", "packages/server/**"],
        plugins: ["effecttsgo"],
        rules: {
          "tavern/documented-defect": "error",
          "tavern/no-effect-die": "error",
          "tavern/no-effect-or-die": "error",
          "tavern/no-yield-in-loop": "error",
          ...effectRules,
        },
      },
      {
        files: [
          "packages/provider/test/**",
          "packages/runtime/test/**",
          "packages/server/test/**",
          "packages/runtime/bin/**",
          "packages/server/bin/**",
        ],
        plugins: ["effecttsgo"],
        rules: { "effecttsgo/schema-sync-in-effect": "off" },
      },
      {
        files: ["packages/*/test/**", "test/**"],
        rules: {
          "typescript/no-floating-promises": "error", // a failure nobody awaits can come after its test has ended
          "tavern/no-constant-pin": "error",
          "tavern/no-weak-only-assertions": "error",
          "tavern/no-source-text-assertions": "error",
          // a test awaits what it waits for; the edge's pulls and the swipe's strokes pace their moves, the time
          // between them being the input
          "tavern/no-fixed-sleep": [
            "error",
            { allow: { "packages/client/test/controls.tsx": 4, "packages/client/test/swipe.tsx": 2 } },
          ],
        },
      },
      {
        files: ["packages/server/bin/tavern.ts"],
        plugins: ["effecttsgo"],
        rules: { "effecttsgo/strict-effect-provide": "off", "effecttsgo/multiple-effect-provide": "off" }, // CLI composition root
      },
      {
        files: ["packages/server/src/**"],
        rules: {
          "tavern/no-env-outside-config": [
            "error",
            {
              allow: [
                "packages/server/src/cli/config.ts",
                "packages/server/src/dev.ts",
                "packages/server/src/proxy-host.ts",
                "packages/server/src/term/screen.ts",
              ],
            },
          ],
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "*client*",
                    "**/client/**",
                    "@effect-tavern/client*",
                    "@effect-tavern/app*",
                    "**/app/**",
                    "**/test/**",
                  ],
                  message: "server/src must not import client, app, or test modules.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/runtime/src/**", "packages/provider/src/**"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              paths: ["bun", "@effect/platform-bun"],
              patterns: [
                {
                  group: [
                    "node:*",
                    "bun:*",
                    "@effect/platform-bun/*",
                    "@effect-tavern/server*",
                    "@effect-tavern/client*",
                    "@effect-tavern/app*",
                    "**/client/**",
                    "**/server/**",
                    "**/app/**",
                    "**/test/**",
                  ],
                  message:
                    "runtime/src and provider/src must stay portable and must not import server, client, app, or test modules.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/provider/src/dev.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "@effect-tavern/server*",
                    "@effect-tavern/client*",
                    "@effect-tavern/app*",
                    "**/client/**",
                    "**/server/**",
                    "**/app/**",
                    "**/test/**",
                  ],
                  message: "provider/src/dev.ts must not import server, client, app, or test modules.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/client/src/**"],
        rules: {
          "tavern/known-design-token": "error",
          "tavern/no-raw-html-controls": "error",
          "no-restricted-imports": [
            "error",
            {
              paths: [
                "bun",
                "@effect/platform-bun",
                {
                  name: "@effect-tavern/provider",
                  message: "Import browser-safe subpaths (@effect-tavern/provider/src/*) instead of the root barrel.",
                },
              ],
              patterns: [
                {
                  group: [
                    "node:*",
                    "bun:*",
                    "@effect/platform-bun/*",
                    "@effect-tavern/server*",
                    "@effect-tavern/app*",
                    "**/server/**",
                    "**/app/**",
                    "**/test/**",
                  ],
                  message:
                    "client/src must stay browser-pure and must not import Node/Bun, server, app, or test modules.",
                },
              ],
            },
          ],
        },
      },
    ],
    options: { typeAware: true, typeCheck: true, reportUnusedDisableDirectives: "error" },
  },
})
