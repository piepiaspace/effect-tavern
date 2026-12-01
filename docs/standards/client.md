# Client Standards (`packages/client`)

Hard engineering invariants for the Solid 2.0 + `@ui-sdk` web client.

## UI SDK (`@ui-sdk`) & Agent Bridge (`#181`)

- Build interactive controls, overlays, and gesture primitives on `@ui-sdk/solid` and `@ui-sdk/core` — never raw `<select>`, `<dialog>`, `[popover]`, `<input type="checkbox">`, ad-hoc Escape/outside-click listeners, or raw pointer drag loops.
- Reuse shared wrappers in `packages/client/src/controls.tsx` (`Menu`, `Switch`, `Tick`, `Modal`, `Prompt`, `Confirm`), `src/readings.tsx`, `src/shell.tsx`, `src/composer.tsx`, and `src/edge.tsx`. For controls `@ui-sdk` does not ship, author them with `definePrimitive` and `createParts` declaring `agent: { actions }`.
- Every agent-reachable interactive control has a unique accessible name and is mounted in `packages/client/test/controls.tsx` (or a dedicated browser fixture listed in `test/ui.ts`). Run `vp run verify:ui` in `packages/client` whenever controls, dialogs, popups, or gestures change.
- Keep styling in stylesheets under the five-layer cascade `@layer ui-sdk, tokens, components, card, user` (`src/app.css`) so component rules override `@ui-sdk` defaults without `!important`.

## Interface Words (i18n, `#67`)

- All UI chrome copy — including user-facing error messages and fallback labels — lives in `packages/client/src/locales/zh-CN.ts` (source) and `en.ts` (matching keys), read with `t("...")` from `src/i18n.ts` inside reactive scopes (JSX, memo, effect). Module-level tables hold keys, not translated strings.
- Never leak raw `Error.message` / `SyntaxError` or hardcoded fallback names into the UI.
- Card content (labels, group names, openings) and model output are never translated.
- Verify with `x18n check` (runs inside `vp run verify`).

## Browser Bundle Boundary

- Keep `node:*` modules and `@effect-tavern/provider`'s root barrel unreachable from `packages/client/src/`. Import pure provider helpers by explicit subpath (`@effect-tavern/provider/src/names.ts`, `url.ts`) or `import type`. Enforced by `packages/client/test/imports.test.ts`.

## Solid 2.0 Diagnostics & Dev Server

- Keep `solid-js`, `@solidjs/web`, `@solidjs/vite-plugin`, and `@solidjs/diagnostics` pinned together.
- A console warning with a bracketed code (e.g. `[REACTIVE_WRITE_IN_OWNED_SCOPE]`) is a defect — fix it via `reactivity-diagnostics`, never suppress it.
- The user starts and stops `vp dev` in their own terminal; agents use it and never start, restart, or kill it.
