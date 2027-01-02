import solidV2 from "eslint-plugin-solid/configs/v2"
import { defineConfig } from "vite-plus"
import effectConfig from "./tsconfig.effect.json" with { type: "json" }

// Promote warn-level Solid 2.0 rules to errors so `vp check` fails closed on reactivity or class-binding regressions.
const solidRules = Object.fromEntries(
  Object.entries(solidV2.rules).map(([name, cfg]: [string, unknown]) => [
    name,
    cfg === 1 || cfg === "warn"
      ? "error"
      : Array.isArray(cfg) && (cfg[0] === 1 || cfg[0] === "warn")
        ? ["error", ...cfg.slice(1)]
        : cfg,
  ]),
)

// File-length ratchet for existing >500 LOC source files: new files cap at 500, existing large files may only shrink.
const MAX_LINES_RATCHET: Record<string, number> = {
  "packages/client/src/settings.tsx": 911,
  "packages/client/src/providers.tsx": 1366,
  "packages/runtime/src/preview.ts": 810,
  "packages/client/src/prompt-tree.tsx": 937,
  "packages/client/src/inspector.tsx": 1118,
  "packages/client/src/prompts-tab.tsx": 1224,
  "packages/runtime/src/lint.ts": 1108,
  "packages/runtime/src/request.ts": 890,
  "packages/client/src/App.tsx": 519,
  "packages/provider/src/call.ts": 843,
  "packages/client/src/polish-tab.tsx": 824,
  "packages/client/src/side.tsx": 636,
  "packages/server/src/serve.ts": 656,
  "packages/client/src/wire.ts": 714,
  "packages/runtime/src/polish.ts": 757,
  "packages/client/src/lightbox.tsx": 695,
  "packages/client/src/workshop.tsx": 513,
  "packages/client/src/inspect.ts": 660,
  "packages/client/src/home-sound.ts": 662,
  "packages/client/src/request-view.tsx": 610,
  "packages/client/src/card.tsx": 564,
  "packages/client/src/timeline.tsx": 541,
  "packages/client/src/markdown.ts": 507,
}

// Technical / developer-diagnostic views where monospace is semantically appropriate (JSON, traces, URLs, keys, node IDs).
const MONO_TECHNICAL_FILES = [
  "packages/client/src/decision-dialogs.tsx",
  "packages/client/src/decision-providers.tsx",
  "packages/client/src/inspector.tsx",
  "packages/client/src/probe-view.tsx",
  "packages/client/src/prompt-tree.tsx",
  "packages/client/src/provider-modals.tsx",
  "packages/client/src/provider-parts.tsx",
  "packages/client/src/providers.tsx",
  "packages/client/src/request-view.tsx",
  "packages/client/src/timeline.tsx",
  "packages/client/src/vault.tsx",
  "packages/client/src/workshop-diagnostics.tsx",
]

// The files that are a field themselves: the primitives, and the composers prose is written in.
const RAW_FIELD_FILES = [
  "packages/client/src/fields.tsx",
  "packages/client/src/composer-box.tsx",
  "packages/client/src/composer.tsx",
  "packages/client/src/prose-editor.tsx",
  "packages/client/src/workshop.tsx",
]

// tsgo uses camelCase diagnostic names. Its Oxlint plugin exposes the same rules in kebab-case.
const effectRules = Object.fromEntries(
  Object.entries(effectConfig.compilerOptions.plugins[0].diagnosticSeverity).map(([name, severity]) => [
    `effecttsgo/${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`,
    severity,
  ]),
) as Record<string, "off" | "error">

const suite = (name: string, testTimeout = 5000) => ({
  root: `packages/${name}`,
  test: {
    name,
    include: ["test/**/*.test.ts"],
    testTimeout,
    hookTimeout: Math.max(testTimeout, 10_000),
    // what a command prints is read as text: no colour, though the shell that runs the tests asks for it (an agent's does)
    env: { FORCE_COLOR: "0" },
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
      suite("sdk", 60_000), // bundles each subpath for a browser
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
      "packages/runtime/src/catalog/docs-corpus.ts",
      "tools/oxlint/anti-slop-effect/**",
    ], // standalone Astro docs site, generated name table, polish corpus and docs corpus, and vendored anti-slop lint rules stay verbatim
  },
  lint: {
    ignorePatterns: ["**/dist/**", "site/**", "tools/oxlint/anti-slop-effect/**"],
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "solid", specifier: "eslint-plugin-solid" }, // the 2.0 rules: removed-api, no-single-arg-create-effect, no-accessor-as-prop …
      { name: "anti-slop-effect", specifier: "./tools/oxlint/anti-slop-effect/index.ts" }, // two rules, UPSTREAM.md
      { name: "tavern", specifier: "./tools/oxlint/tavern/index.ts" }, // our own
    ],
    settings: solidV2.settings,
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      ...solidRules,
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
        files: ["packages/provider/**", "packages/runtime/**", "packages/server/**", "packages/sdk/**"],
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
          "packages/sdk/test/**",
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
          // a test awaits what it waits for; the swipe's strokes pace their moves, the time between them being the input
          "tavern/no-fixed-sleep": ["error", { allow: { "packages/client/test/swipe.tsx": 2 } }],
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
                    "@effect-tavern/sdk/src/**",
                  ],
                  message:
                    "server/src must not import client, app, or test modules, nor the SDK but by its public subpaths.",
                },
              ],
            },
          ],
        },
      },
      // `tavern inspect` also compiles to a native program (bin/tavern-inspect.ts): types come from anywhere, code from
      // its own directory, Node's built-ins, and zero-dep provider leaf modules alone. Bun's globals are left out by its tsconfig.
      {
        files: ["packages/server/src/inspect/**", "packages/server/bin/tavern-inspect.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "*",
                    "!./*",
                    "!../src/inspect/*",
                    "!@effect-tavern/provider/src/cache-wire.ts",
                    "!node:buffer",
                    "!node:fs",
                    "!node:path",
                    "!node:process",
                    "!node:sqlite",
                  ],
                  allowTypeImports: true,
                  message:
                    "inspect loads only its own modules, @effect-tavern/provider/src/cache-wire.ts, and node:fs, path, sqlite, buffer and process; import types.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/provider/src/cache-wire.ts"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["*"],
                  message: "cache-wire.ts is a zero-dependency leaf module shared with tavern-inspect.",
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
              paths: [
                "bun",
                "@effect/platform-bun",
                {
                  name: "@effect-tavern/provider",
                  message:
                    "Import the module (@effect-tavern/provider/src/*), not the root barrel: it loads every model driver, so a pure caller would too.",
                },
              ],
              patterns: [
                {
                  group: [
                    "node:*",
                    "bun:*",
                    "@effect/platform-bun/*",
                    "@effect-tavern/server*",
                    "@effect-tavern/client*",
                    "@effect-tavern/app*",
                    "@effect-tavern/sdk*",
                    "**/client/**",
                    "**/server/**",
                    "**/app/**",
                    "**/sdk/**",
                    "**/test/**",
                  ],
                  message:
                    "runtime/src and provider/src must stay portable and must not import the SDK, server, client, app, or test modules.",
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
          "tavern/no-bare-toolbar-text": "error",
          "tavern/no-raw-html-controls": ["error", { allow: RAW_FIELD_FILES }],
          "tavern/no-ui-mono": ["error", { allow: MONO_TECHNICAL_FILES }],
          "tavern/no-hairline-divider": "error",
          "tavern/no-button-guidance-arrow": "error",
          "tavern/no-ui-slop": "error",
          "tavern/no-kept-translation": "error",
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
                    "@effect-tavern/sdk/src/**",
                    "**/server/**",
                    "**/app/**",
                    "**/test/**",
                  ],
                  message:
                    "client/src must stay browser-pure and must not import Node/Bun, server, app, or test modules, nor the SDK but by its public subpaths.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/sdk/src/**"],
        rules: {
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
                    "@effect-tavern/client*",
                    "@effect-tavern/app*",
                    "**/server/**",
                    "**/client/**",
                    "**/app/**",
                    "**/test/**",
                    "quickjs-wasi*",
                    "@effect-tavern/runtime/src/sandbox/**",
                  ],
                  message:
                    "sdk/src runs in a browser: no Node/Bun, server, client, app or test modules; QuickJS is /sandbox's alone.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/sdk/src/sandbox.ts"],
        rules: {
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
                    "@effect-tavern/client*",
                    "@effect-tavern/app*",
                    "**/server/**",
                    "**/client/**",
                    "**/app/**",
                    "**/test/**",
                  ],
                  message: "sdk/src/sandbox.ts runs in a browser: no Node/Bun, server, client, app or test modules.",
                },
              ],
            },
          ],
        },
      },
      {
        files: ["packages/*/src/**/*.ts", "packages/*/src/**/*.tsx"],
        rules: { "max-lines": ["error", { max: 500 }] },
      },
      {
        files: ["packages/client/src/locales/**"],
        rules: { "max-lines": "off" },
      },
      ...Object.entries(MAX_LINES_RATCHET).map(([file, max]) => ({
        files: [file],
        rules: { "max-lines": ["error", { max }] as ["error", { max: number }] },
      })),
    ],
    options: { typeAware: true, typeCheck: true, reportUnusedDisableDirectives: "error" },
  },
})
