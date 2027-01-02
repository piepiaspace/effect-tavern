---
title: Transactional configuration, drafts and receipts
description: Optimistic CAS writes, structural credential exclusion, JSON Pointer edits, workshop draft isolation, and receipt undo.
---

## User sovereignty over the library

Settings, packs, hats, and cards belong to the person using the library. The write tools are built so an agent can prepare exact, verified work without overstepping:

1. **Explicit target and revision (`TargetRef` + `ObjectId` CAS).** Every write names `{ kind, id }` and the `revision` (`snapshotHash` of the target's face) read from `config.read` or `cards.read`. Client focus (`tavern://ui/active`) tells you what the player is looking at; it is never an implicit write target.
2. **Connection settings absent by construction (`ProviderFace`).** `endpoints`, `secret`, `headers`, and `proxy` do not exist on `ProviderFace`. `config.read` reports read-only metadata in `facts`: `hasKey`, `headerNames`, `proxy: "install" | "none" | "system" | "own"`, `defaultFormat`, per-format `endpoints` (masked raw `url`, plus completed `request` and `models` URLs, or `error` when invalid), and `models` (`handbook/models-and-hats`). `mergeProviderFace` keeps stored connection settings intact on write, and `assertNoCredentialOverlap` rejects secret values with `denied`.
3. **Drafts separate from the shelf (`CardDraft ⊥ Shelf`).** Catalog calls never overwrite shelf cards directly. `cards.draft` validates a card through `validateCard` (including QuickJS compilation of `card.logic`) and stores a candidate in `blob`. The shelf changes only when the player opens that draft in the Workshop.

Shared assets (`pack`, `hat`, `persona`, `provider`) affect every story using them on its next turn. Check `config.read({})` for blast radius before proposing an edit, and leave judgments of voice to the writer.

## Player boundaries

Only the player can change a role's external tool allowlist (`externalMcp`) or a provider's connection settings (`endpoints`, `secret`, `headers`, `proxy`). Catalog edits, including undo, enforce these boundaries structurally.

To troubleshoot a provider connection, read `facts` from `config.read` and run `config.testProvider` against a saved provider (optionally passing `model`, `format`, and `endpoint` to try another wire protocol on an already-saved address—never a caller-supplied URL). Tell the player the exact setting to change rather than editing connection settings.

The Agent settings page, `tavern agent` and `config.apply` write role settings through one kernel, with the same checks, the same revision check and the same undoable receipt. A role's settings are `{ works, packs, knowledge, externalMcp }`, and each work's own are `{ model, effort, hat, userAdditions }` (`handbook/models-and-hats`):

- `works` names only the role's works that a language model does, so never `cue` or `judge`.
- A `model` is `{ provider, model }`, one a provider lists. It is one value: read, replaced and merged whole.
- A `hat` exists, on a work whose prompt has a place for one.
- Every pack and handbook page is one the role declares, required packs cannot be overridden, and each external grant names a tool its server lists.
- A setting left out is not set. Nothing stands for "inherit", and an emptied work or map is removed.

Address one work's setting by its path (`/works/polish/model`), with the whole pair as its `value`. `POST /agents/batch` and `tavern agent fill` / `assign` write several roles in one transaction: each role is held to its own revision and leaves its own receipt, and one refusal writes none.

In Agent chat, Tavern Author applies settings writes directly—every write leaves an undoable receipt in the conversation. An Agent chat itself holds only a model override and a transcript window. Effort and additions belong to the role's `chat` work, knowledge pages and external tool grants to the role.

A handbook page set to `off` for Tavern Author is left out of `docs.list`, `docs.search` and `docs.read` in its chat and in the scripts it runs. MCP, HTTP and the CLI keep the whole handbook.

## Settings transaction (`config.read → config.propose → config.apply`)

Writable kinds: `agent` (qualified role ID, e.g. `builtin:narrator`), `provider`, `hat`, `pack`, `persona`.

1. **Read (`config.read`).** `config.read({})` returns `{ kind, id, name, revision }` for every agent, provider, hat, pack, and persona. `config.read({ ids: [...] })` loads complete `value` faces at their current `revision`, with read-only `facts` beside two kinds:
   - `provider`: the connection facts above, and `facts.models["<id>"]` with the wire `format` and `capabilities` in force. Where models.dev knows the name, `claimed` adds what it says: `matchedId`, `name`, `reasoning`, `reasoningOptions`, `tools`, `structuredOutput`, `vision`, `context`, `output` and `cost`. An unknown name has no `claimed`.
   - `agent`: `facts.works["<work>"]` with `completion` (`prose`, `json` or `text`), `needs`, `prefers`, the `cost` tier and `hat` (whether the work takes one).
   - Facts are worked out for the answer alone. They are in no `revision`, proposal or receipt, and a claim never decides whether a write or a request goes through.
2. **Preview (`config.propose`).** Pass `{ target: { kind, id }, revision, set, summary }` with a plain one-line reason. `config.propose` validates schema and cross-references (such as role model IDs and hat tool names) and returns `{ problems, changes, proposal? }` without writing. Stale revisions, validation errors, or empty diffs return no `proposal`.
3. **Apply (`config.apply`).** When the player wants the change, pass `proposal` **unchanged** as the full input to `config.apply`. The host rechecks `expect === currentRevision`, commits the target and `before`/`after` blobs atomically, and returns a `MutationReceipt` (`RECEIPTS_PER_TARGET = 32`).
4. **Errors:**
   - `conflict`: Target changed since `revision`; reread via `config.read`, check what changed, and propose again.
   - `rejected`: Bad pointer, schema mismatch, broken cross-reference, or a player-only change (such as `externalMcp` or a provider's `endpoints`); fix `set` from `problems` or leave it to the player.
   - `denied`: Credential overlap, or (for outside MCP clients) scope restriction or declined approval; stop and leave it to the player.

`config.propose` reports display diffs (`before` / `after`); `config.apply` checks CAS diffs (`from` / `to`, omitting `from` for new keys and `to` for removals, with `null` as an explicit value). Passing `proposal` unchanged preserves this mapping.

## JSON Pointer edits (`receipt.ts`)

Every `set` path resolves against the **initial snapshot**:

- `""` addresses the root; escape `~` as `~0` and `/` as `~1`.
- Include `value` to set or replace (`null` sets JSON null); omit `value` to delete.
- **Arrays:** Non-negative decimal segments (`/models/0/effort`) address by index first; other segments match the item whose `id` equals the segment (`/models/main/effort`, `/lore/harbour/text`). Unknown IDs fail with `rejected`.
- **Appends:** `/models/-` or `/fiction/-` appends a complete item; multiple `/-` edits append in order.
- **Single touch:** Address each location once—do not mix a parent replacement with child edits or alias the same array entry by index and `id`. Value updates read original indices before removals compact the array.

## Card drafts (`cards.validate`, `cards.draft`, `cards.discard`)

Read `skill/card-author` before writing or editing cards, and preserve the author's prose verbatim unless asked to rewrite it. `cards.draft` runs full `validateCard` checks (`id` required; any `error` diagnostic blocks creation):

| Intent                     | `cards.draft` input                          | Result                                                                                                                                         |
| -------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| New card                   | `{ card, summary }`                          | Stages complete card JSON under a new `draft` ID (`LOOSE_DRAFTS = 32` outside chat; conversation-bound in chat).                               |
| Edit a shelf card          | `{ edit: { card, revision, set }, summary }` | Applies `set` to `cards.read({ card })` at `revision`, recording `base: { card, revision }`; a stale `revision` merges while its body is kept. |
| Revise your unopened draft | `{ edit: { draft, set }, summary }`          | Applies `set` to `cards.read({ draft })`, replacing the prior unopened draft with a new `draft` ID.                                            |
| Go back to an earlier step | `{ edit: { draft, step }, summary }`         | Restores a private step listed by `cards.read({ draft })` (`STEPS_PER_DRAFT = 32`), as a new `draft` ID.                                       |

- **Ownership:** Only the creating conversation (or creating surface outside chat) can revise or `cards.discard` an unopened draft. Once opened (`opened` naming the shelf `CardId`), draft a new edit against that shelf card instead.
- **Edits meanwhile:** A draft keeps the `base` it was written on. `cards.draft`, the Workshop's preview and opening each run a three-way merge (`threeWayMerge`) over the card as shelved, matching entries by `id` with content and order apart, then validate the result. Only a real conflict is refused, naming its path and kind (`value`, `delete-modify`, `duplicate-add`, `order`).
- **Verification:** Pass `{ draft: id }` to `cards.read`, `prompt.preview`, and `world.*` (`act`, `patch`, `holds`, `story`). Browser `views` (`ViewSpec`) never execute in catalog tools.

## Receipts and undo (`receipts.list`, `receipts.undo`)

`receipts.list` returns settings writes and opened edits to existing shelf cards newest-first (scoped to the current chat in Assistant Chat, or filterable by `target` on MCP/CLI):

- `undoable`: `receipts.undo({ id })` merges the inverse edit over the target as it stands, keeping independent later edits, and marks the receipt `undone`. A caller undoes only receipts of its own conversation (its own surface outside chat; `denied` otherwise); the player undoes any.
- `conflict`: A later edit changed the same place, or the target is gone; `receipts.undo` refuses rather than overwriting newer work. Reread and propose a targeted edit instead.
- `undone`: Already reversed (single-use). Installing a brand-new card from a draft creates no receipt.
