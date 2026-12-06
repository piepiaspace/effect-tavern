# Client Standards (`packages/client`)

Irreducible invariants for the Solid 2.0 + `@ui-sdk` web client (browser purity, raw HTML controls, `!important`, and Solid version pinning are enforced by lint/tests).

## UI SDK (`@ui-sdk`) & Agent Bridge

- Build interactive controls, overlays, and gestures on `@ui-sdk/solid` and `@ui-sdk/core` — reuse shared wrappers in `packages/client/src/controls.tsx` instead of ad-hoc Escape/outside-click listeners or raw pointer drag loops. For controls `@ui-sdk` does not ship, author them with `definePrimitive` and `createParts` declaring `agent: { actions }`.
- Every agent-reachable interactive control has a unique accessible name and is mounted in `packages/client/test/controls.tsx` (or a browser fixture listed in `test/ui.ts`). Run `vp run verify:ui` in `packages/client` whenever controls, dialogs, popups, or gestures change.
- Keep styling in stylesheets under the cascade `@layer ui-sdk, tokens, primitives, components, card, user` (`src/app.css`). Layout skeleton goes on the element as a class from `src/primitives.css` (`hrow`, `hrow-inline`, `vstack`, `vfill`); everything else stays in the component rule, which always wins over a primitive.
- `bun run lint:css` (stylelint, in `verify`) guards the stylesheets; `packages/client/stylelint.config.js` says why each rule that is off does not fit.

## Interface Words (i18n)

- Put all UI chrome copy (including user-facing errors and fallbacks) in `packages/client/src/locales/zh-CN.ts` and `en.ts`, read via `t("...")` inside reactive scopes; module-level tables hold keys, not translated strings.
- Never leak raw `Error.message` / `SyntaxError` or hardcoded fallback names into the UI.
- Never translate card content (labels, group names, openings) or model output.

## Solid 2.0 Diagnostics & Dev Server

- A console warning with a bracketed code (e.g. `[REACTIVE_WRITE_IN_OWNED_SCOPE]`) is a defect — fix it via `reactivity-diagnostics`, never suppress it.
- The user starts and stops `vp dev` in their own terminal; agents use it and never start, restart, or kill it.
