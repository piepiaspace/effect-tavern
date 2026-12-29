# Client Standards (`packages/client`)

Irreducible invariants for the Solid 2.0 + `@ui-sdk` web client (browser purity, raw HTML controls, `!important`, and Solid version pinning are enforced by lint/tests).

## UI SDK (`@ui-sdk`) & Agent Bridge

- Build interactive controls, overlays, and gestures on `@ui-sdk/solid` and `@ui-sdk/core` — reuse shared wrappers in `packages/client/src/controls.tsx` instead of ad-hoc Escape/outside-click listeners or raw pointer drag loops. For controls `@ui-sdk` does not ship, author them with `definePrimitive` and `createParts` declaring `agent: { actions }`.
- Every agent-reachable interactive control has a unique accessible name and is mounted in `packages/client/test/controls.tsx` (or a browser fixture listed in `test/ui.ts`).
- Keep styling under the six-layer cascade `@layer ui-sdk, tokens, components, utilities, card, user` (`src/app.css`). `tokens.css` is the single source of design constants (`@theme inline reference` in `src/tailwind.css` bridges them to Tailwind v4 utilities without Preflight). Hand-crafted native CSS owns the public 14 semantic hooks in `app.css`, reading/home/shell surfaces, shared control primitives (`controls.css`), and complex responsive/pseudo/animation rules; Tailwind v4 utilities handle layout, spacing, and surface/type styling in internal management, workbench, and card-setup views.
- Separate UI hierarchy through tonal surface elevation (`--surface-*`, `--alpha-1`) and whitespace rather than hairline divider borders (`border-top`/`border-bottom`/`var(--hairline)`), and keep UI labels, prose, inputs, and placeholders in proportional sans-serif (reserve monospace strictly for `<code>`, `<pre>`, `<kbd>`, and developer/diagnostic views). Enforced globally by `tavern/no-hairline-divider`, `tavern/no-ui-mono`, and `packages/client/test/tokens.test.ts`.
- Words are written on one of three surfaces (`controls.css`): `Name`, a heading until it is touched; `Manuscript`, open prose with no box; and the field, one recipe on `--field*` for every other input, select and stepper. A new field class joins that recipe's list instead of drawing its own box.
- Controls stand on 24 / 32 / 40 / 48, and a field's row is one height (`--control-lg`: 32, 40 under a finger). A 24px key's reach under a finger never lies over its neighbour. Both are checked on every page by `test/reach.ts`.
- Corners sit on one ruler (4, 8, 12, 16, pill). A box nested in another's corner takes the outer radius less the gap; from a 12px gap on it keeps its own kind's radius. Cards and dialogs draw a continuous corner: write `border-radius: var(--smooth-card)` (or `--smooth-dialog`) with `corner-shape: var(--corner)`, and give a rule that overrides one with a small radius or a pill `corner-shape: round`; the `rounded-*` utilities carry both. Checked by `test/tokens.test.ts` and, on every page as laid out, `test/corners.ts`.

## Interface Words (i18n)

- Put all UI chrome copy (including user-facing errors and fallbacks) in `packages/client/src/locales/zh-CN.ts` and `en.ts`, read via `t("...")` inside reactive scopes; module-level tables hold keys, not translated strings.
- A switch of language redraws every word on screen. State keeps `words(() => t("..."))` or the key, never the translated string (`tavern/no-kept-translation`); text written by hand on frames takes its `phrase(key)` in an effect's compute; a toast is said once, at its moment.
- Never leak raw `Error.message` / `SyntaxError` or hardcoded fallback names into the UI.
- Never translate card content (labels, group names, openings) or model output.

## Solid 2.0 Diagnostics & Dev Server

- A console warning with a bracketed code (e.g. `[REACTIVE_WRITE_IN_OWNED_SCOPE]`) is a defect — fix it via `reactivity-diagnostics`, never suppress it.
- `vp run verify:ui` (part of `vp run verify`) builds every browser fixture as Solid's dev build and fails it on any such warning or uncaught error (`test/diagnostics.ts`); a fixture has nothing to install and no way to opt out. `test/every-page.tsx` opens every page in `PAGE_TIER`, settings section, workshop tab and card tab, so a new page is checked as soon as it is on its list. Opening is all it does: give a page with interactions of its own a fixture.
- The user starts and stops `vp dev` in their own terminal; agents use it and never start, restart, or kill it.
