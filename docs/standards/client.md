# Client Standards (`packages/client`)

Irreducible invariants for the Solid 2.0 + `@ui-sdk` web client (browser purity, raw HTML controls, `!important`, and Solid version pinning are enforced by lint/tests).

## UI SDK (`@ui-sdk`) & Agent Bridge

- Build interactive controls, overlays, and gestures on `@ui-sdk/solid` and `@ui-sdk/core` — reuse shared wrappers in `packages/client/src/controls.tsx` instead of ad-hoc Escape/outside-click listeners or raw pointer drag loops. For controls `@ui-sdk` does not ship, author them with `definePrimitive` and `createParts` declaring `agent: { actions }`.
- Every agent-reachable interactive control has a unique accessible name and is mounted in `packages/client/test/controls.tsx` (or a browser fixture listed in `test/ui.ts`). Run `vp run verify:ui` in `packages/client` whenever controls, dialogs, popups, or gestures change.
- Keep styling under the six-layer cascade `@layer ui-sdk, tokens, components, utilities, card, user` (`src/app.css`). `tokens.css` is the single source of design constants (`@theme inline reference` in `src/tailwind.css` bridges them to Tailwind v4 utilities without Preflight). Hand-crafted native CSS owns the public 14 semantic hooks in `app.css`, reading/home/shell surfaces, shared control primitives (`controls.css`), and complex responsive/pseudo/animation rules; Tailwind v4 utilities handle layout, spacing, and surface/type styling in internal management, workbench, and card-setup views.
- Separate UI hierarchy through tonal surface elevation (`--surface-*`, `--alpha-1`) and whitespace rather than hairline divider borders (`border-top`/`border-bottom`/`var(--hairline)`), and keep UI labels, prose, inputs, and placeholders in proportional sans-serif (reserve monospace strictly for `<code>`, `<pre>`, `<kbd>`, and developer/diagnostic views). Enforced globally by `tavern/no-hairline-divider`, `tavern/no-ui-mono`, and `packages/client/test/tokens.test.ts`.

## Interface Words (i18n)

- Put all UI chrome copy (including user-facing errors and fallbacks) in `packages/client/src/locales/zh-CN.ts` and `en.ts`, read via `t("...")` inside reactive scopes; module-level tables hold keys, not translated strings.
- Never leak raw `Error.message` / `SyntaxError` or hardcoded fallback names into the UI.
- Never translate card content (labels, group names, openings) or model output.

## Solid 2.0 Diagnostics & Dev Server

- A console warning with a bracketed code (e.g. `[REACTIVE_WRITE_IN_OWNED_SCOPE]`) is a defect — fix it via `reactivity-diagnostics`, never suppress it.
- The user starts and stops `vp dev` in their own terminal; agents use it and never start, restart, or kill it.
