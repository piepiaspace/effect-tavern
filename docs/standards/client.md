# Client Standards (`packages/client`)

Irreducible invariants for the Solid 2.0 + `@ui-sdk` web client (browser purity, raw HTML controls, `!important`, and Solid version pinning are enforced by lint/tests).

## UI SDK (`@ui-sdk`) & Agent Bridge

- Build interactive controls, overlays, and gestures on `@ui-sdk/solid` and `@ui-sdk/core` — reuse shared wrappers in `packages/client/src/controls.tsx` instead of ad-hoc Escape/outside-click listeners or raw pointer drag loops. For controls `@ui-sdk` does not ship, author them with `definePrimitive` and `createParts` declaring `agent: { actions }`.
- Every agent-reachable interactive control has a unique accessible name and is mounted in `packages/client/test/controls.tsx` (or a browser fixture listed in `test/ui.ts`).
- Keep styling under the six-layer cascade `@layer ui-sdk, tokens, components, utilities, card, user` (`src/app.css`). `tokens.css` is the single source of design constants (`@theme inline reference` in `src/tailwind.css` bridges them to Tailwind v4 utilities without Preflight). Hand-crafted native CSS owns the public 14 semantic hooks in `app.css`, reading/home/shell surfaces, shared control primitives (`controls.css`), and complex responsive/pseudo/animation rules; Tailwind v4 utilities handle layout, spacing, and surface/type styling in internal management, workbench, and card-setup views.
- Separate UI hierarchy through tonal surface elevation (`--surface-*`, `--alpha-1`) and whitespace rather than hairline divider borders (`border-top`/`border-bottom`/`var(--hairline)`), and keep UI labels, prose, inputs, and placeholders in proportional sans-serif (reserve monospace strictly for `<code>`, `<pre>`, `<kbd>`, and developer/diagnostic views). Enforced globally by `tavern/no-hairline-divider`, `tavern/no-ui-mono`, and `packages/client/test/tokens.test.ts`.
- A dialog that is a sheet on a phone says so (`presentation={wide() ? "dialog" : "sheet"}`), and its styles follow `data-presentation`, never the window's width: `@ui-sdk` settles it as the dialog opens, and the width can change under it. A sheet's place and movement are the library's, its face and scrim the shared rule's in `controls.css`; the page's own rule adds size and corners.
- Words are written on one of three surfaces (`controls.css`): `Name`, a heading until it is touched; `Manuscript`, open prose with no box; and the field, one recipe on `--field*` for every other input, select and stepper. Business pages take them from `controls.tsx` (`TextInput`, `TextArea`, `SearchField`, …) and never write a raw `<input>` or `<textarea>`; `bare` is for an input whose field is the box around it.
- Heights stand on 24 / 32 / 40 / 48, and a field's row is one height (`--control-lg`: 32, 40 under a finger). A mark (up to 20px) and a named drawing keep their own. A 24px key's reach under a finger never lies over its neighbour.
- What is picked says so by surface and ink, never by weight: a heavier word is a wider one. Controls keep the default cursor, a text button carries no guidance arrow, and an index is not zero-padded.
- The focus ring is `--ring`, drawn once for whatever takes the focus (`reader.css`); a field draws its line instead, and any other exception goes in `controls.css`, never in a page's sheet.
- On a wide settings page the title and every block under it start on one left line: what stands before a title moves it off that line, so a mark closes the head.
- The player's appearance is one of five papers (`default`, `parchment`, `slate`, `sage`, `midnight`), each with its day and night side, plus the prose's font, size and leading (`runtime/src/theme.ts`, `theme-engine.ts`). Inks hold 4.5:1 and rings 3:1 on every surface of each; a color is a token, or it does not follow the paper.
- Corners sit on one ruler (4, 8, 12, 16, pill). A box nested in another's corner takes the outer radius less the gap; from a 12px gap on it keeps its own kind's radius. Cards and dialogs draw a continuous corner: write `border-radius: var(--smooth-card)` (or `--smooth-dialog`) with `corner-shape: var(--corner)`, and give a rule that overrides one with a small radius or a pill `corner-shape: round`; the `rounded-*` utilities carry both. Checked by `test/tokens.test.ts` and, on every page as laid out, `test/corners.ts`.
- Three layers hold the look, and a new page is under all of them the day it is written:
  1. `test/tokens.test.ts` and `test/standards.node.test.ts` read the sheets: every token is read, the scales and the token count are frozen (a new step is argued for, then written in the test), radii, spacing and heights are on their rulers, contrast holds, and hover, focus, selection and cursor keep to the rules above.
  2. `tools/oxlint/tavern` reads the JSX: `no-raw-html-controls`, `no-button-guidance-arrow`, `no-ui-slop`, `no-hairline-divider`, `no-ui-mono`.
  3. `test/reach.ts` and `test/corners.ts` measure every page as laid out (`test/every-page.tsx`): reach, one height to a row, the cursor, the left line, nested corners.

## Interface Words (i18n)

- Put all UI chrome copy (including user-facing errors and fallbacks) in `packages/client/src/locales/zh-CN.ts` and `en.ts`, read via `t("...")` inside reactive scopes; module-level tables hold keys, not translated strings.
- A switch of language redraws every word on screen. State keeps `words(() => t("..."))` or the key, never the translated string (`tavern/no-kept-translation`); text written by hand on frames takes its `phrase(key)` in an effect's compute; a toast is said once, at its moment.
- Never leak raw `Error.message` / `SyntaxError` or hardcoded fallback names into the UI.
- Never translate card content (labels, group names, openings) or model output.

## Solid 2.0 Diagnostics & Dev Server

- A console warning with a bracketed code (e.g. `[REACTIVE_WRITE_IN_OWNED_SCOPE]`) is a defect — fix it via `reactivity-diagnostics`, never suppress it.
- `vp run verify:ui` (part of `vp run verify`, not of CI's `verify:ci`) builds every browser fixture as Solid's dev build and fails it on any such warning or uncaught error (`test/diagnostics.ts`); a fixture has nothing to install and no way to opt out. `test/every-page.tsx` opens every page in `PAGE_TIER`, settings section, workshop tab and card tab, so a new page is checked as soon as it is on its list. Opening is all it does: give a page with interactions of its own a fixture.
- The user starts and stops `vp dev` in their own terminal; agents use it and never start, restart, or kill it.
