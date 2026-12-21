---
title: Transactional configuration, drafts and receipts
description: Optimistic CAS writes, structural credential exclusion, JSON Pointer patch algebra, workshop draft isolation, and receipt undo.
---

## Architectural thesis: explicit targets, structural secret absence, and shelf isolation

Catalog mutations enforce the boundary between agent assistance and user sovereignty through three non-negotiable invariants (`writes.ts`, `drafts.ts`):

1. **Zero implicit targets (`TargetRef` + `ObjectId` CAS).** Every write names an explicit `{ kind, id }` and the exact `revision` (`snapshotHash` of the target's canonical face) observed via `config.read` or `cards.read`. Client focus (`tavern://ui/active`) is read-only context and is **never** an implicit write destination.
2. **Structural credential absence (`ProviderFace`).** Provider secrets (`secret`, `headers`, `proxy`) are omitted from `ProviderFace` at the port boundary—not redacted by prompt rules, but structurally unreachable by any catalog read, script, or receipt. `config.read` reports only non-sensitive `facts` (`hasKey`, `headerNames`, `proxy: "install" | "none" | "system" | "own"`). On write, `mergeProviderFace` preserves stored credentials untouched while `assertNoCredentialOverlap` rejects secret injection with `denied`.
3. **Shelf isolation (`CardDraft ⊥ Shelf`).** No catalog tool writes directly to the `Shelf`. `cards.draft` validates a complete card through the shelf gate (`validateCard`, including QuickJS compilation of `card.logic`) and stages an immutable `CardDraft` in `blob`. Only the player opening that draft in the Workshop installs a new card or applies an edit onto the shelf.

Before modifying a shared `pack`, `hat`, `persona`, or `provider`, inspect `config.read({})` to determine blast radius: shared assets take effect on the next request of every story referencing them.

## Settings transaction (`config.read → config.propose → config.apply`)

Writable setting kinds are `routing` (singleton `id: "routing"`), `provider`, `hat`, `pack`, and `persona`.

1. **Read (`config.read`).** Call `config.read({})` to read the complete `routing` value and an inventory (`{ kind, id, name, revision }`) of all providers, hats, packs, and personas. Call `config.read({ ids: [...] })` to load full `value` faces (and provider `facts`) with their current `revision` hashes.
2. **Preview (`config.propose`).** Pass `{ target: { kind, id }, revision, set, summary }` (`summary` is a concise one-line rationale). `config.propose` applies `set`, validates cross-asset rules (such as verifying routed model IDs exist on the target provider and hat tool names match `^[A-Za-z_][A-Za-z0-9_-]{0,63}$`), and returns `{ problems, changes, proposal? }` with zero side effects. A stale `revision`, schema/rule violation, or no-op diff omits `proposal`.
3. **Commit (`config.apply`).** Pass the returned `proposal` object **unchanged** as the entire argument to `config.apply`. The host re-verifies `expect === currentRevision` under the player's approval scope, writes the merged target, stores `before` and `after` faces in `blob`, and issues an undoable `MutationReceipt` (`RECEIPTS_PER_TARGET = 32`).
4. **Failure handling:**
   - `conflict`: Target moved since `revision`; re-run `config.read({ ids: [id] })`, inspect intervening edits, and re-propose.
   - `rejected`: Invalid JSON Pointer, schema error, or cross-reference error; fix `set` against reported `problems`.
   - `denied`: Credential overlap, scope prohibition, or declined approval prompt; stop and defer to the player.

`config.propose` displays `changes` with `{ path, before?, after? }`, whereas `config.apply` requires CAS `{ path, from?, to? }` (`from` omitted only for newly created keys; `to` omitted for deletion; `null` is an explicit JSON value). Passing `proposal` verbatim preserves this distinction automatically.

## JSON Pointer patch algebra (`receipt.ts`)

All `set` pointers resolve against the **initial snapshot** before any sibling edit in the batch:

- `""` addresses the root value; escape `~` as `~0` and `/` as `~1` per RFC 6901.
- Providing `value` sets or replaces (including explicit `value: null`); omitting `value` deletes the property or array element.
- **Array addressing:** Canonical non-negative decimal segments (`/models/0/effort`) index by position first; otherwise a segment matches the object element whose `id` equals the segment (`/models/claude-sonnet/effort`, `/lore/harbour/text`). Missing IDs fail (`rejected`) rather than upserting.
- **Sequential append:** `/models/-` or `/fiction/-` appends a complete valid element; multiple `/-` entries in one `set` append in array order.
- **No aliasing or overlap:** Touch each target path at most once per call—never combine a parent replacement with child edits or target the same array element by both index and `id`. Sibling value updates evaluate against original snapshot indices before element removals compact the array.

## Workshop drafts (`cards.validate`, `cards.draft`, `cards.discard`)

Read `skill/card-author` before authoring or porting card schemas. Every draft passes full `validateCard` checks (`id` required; any `error`-severity diagnostic refuses draft creation while `warning`/`info` diagnostics are returned alongside the saved draft):

| Operation mode                  | `cards.draft` input                          | Lifecycle behavior                                                                                                           |
| ------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Stage a brand-new card          | `{ card, summary }`                          | Stores full card JSON under a new `draft` ID (`LOOSE_DRAFTS = 32` outside conversations; bound to conversation inside chat). |
| Propose edits to a shelved card | `{ edit: { card, revision, set }, summary }` | Applies JSON Pointer `set` over the shelf card at `revision` (`cards.read({ card })`), recording `base: { card, revision }`. |
| Revise your own unopened draft  | `{ edit: { draft, set }, summary }`          | Applies `set` over `cards.read({ draft })` and replaces the prior unopened draft in place with a new `draft` ID.             |

- **Ownership guard:** Only the originating conversation (or originating surface when conversationless) may revise or `cards.discard` an unopened draft. Once the player opens a draft (`openedAt` set, `opened` naming the shelf `CardId`), it becomes immutable history—read and draft a fresh edit against the resulting shelf card instead.
- **End-to-end verification before handoff:** Pass `{ draft: id }` directly to `cards.read`, `prompt.preview`, `world.act`, `world.patch`, `world.holds`, and `world.story`. Note that catalog tools never execute browser `ViewSpec` (`views`) HTML/scripts.

## Receipts and atomic undo (`receipts.list`, `receipts.undo`)

`receipts.list` returns `MutationReceipt` views newest-first (scoped to the current conversation in chat, or all targets on MCP/CLI, optionally filtered by `target`), reporting `standing`:

- `undoable`: Target still stands at the receipt's post-write `revision`. Calling `receipts.undo({ id })` atomically restores the `before` blob and marks the receipt `undone`.
- `conflict`: Target was modified or deleted after the receipt; `receipts.undo` refuses so newer work is never silently clobbered. Read current state and issue a fresh targeted `config.propose` instead.
- `undone`: Already reversed; receipts are single-use and cannot be re-applied. (Opening a brand-new card from a draft leaves no receipt; opening an edit over an existing shelf card at `base.revision` issues a standard card receipt.)
