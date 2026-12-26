# Blood WebAssembly pilots (#383)

Two pilots asked whether small, import-free kernels compiled from [Blood](https://github.com/anomalyco/blood) 0.0.23 should replace leaf code in `packages/runtime` and `packages/client`. Measured against the issue's gate (every core metric must hold, or the pilot is dropped), **both are No-Go**. Nothing under `packages/` uses this folder, and nothing outside it needs a Blood compiler.

| Pilot                   | Verdict | What decided it                                                                                                                                                                              |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1, search kernel       | No-Go   | It adds 78 KB gzip and removes no dependency. The fuzzy shelf is 6 to 9 times slower than today's filter, and a scan over long CJK text is up to 2.3 times slower.                           |
| P2, `prose-syntax.wasm` | No-Go   | The dependencies it would replace weigh 34 KB gzip. Upstream's lexer alone is 49 KB, and its Markdown parser cut to the bone is 54 KB, before the reader's dialect or the missing languages. |

## Size

`gzip -9`, bytes. Kernels are built with `--opt z` and `wasm-opt -Oz`. The client's side is the production bundle built with and without the packages in question.

| Removable from the client                                     |   gzip |
| ------------------------------------------------------------- | -----: |
| `micromark` and `mdast` (four packages and what they pull in) | 27,514 |
| `@speed-highlight/core`                                       |  6,915 |
| Both                                                          | 34,351 |

The issue estimated 45 to 55 KB and 14 KB for these, so the budget is about half of what the plan assumed.

| Kernel                                       |    gzip |
| -------------------------------------------- | ------: |
| Floor: allocator, handles, checked text      |   7,710 |
| P1 whole                                     |  78,113 |
| P1 fuzzy only                                |  60,115 |
| P1 literal scan only                         |  29,822 |
| P1 BM25 with CJK terms only                  |  22,634 |
| P2 whole, upstream `pkg/md` and `pkg/syntax` | 161,980 |
| P2 lexer only                                |  48,614 |
| P2 Markdown only                             | 119,232 |
| P2 Markdown, HTML and ANSI renderers cut out |  80,024 |
| P2 Markdown, named entities cut out too      |  54,113 |

## Time

Median microseconds for one call, `encodeInto` and reading the rows included. Bun 1.5.0 and Chrome 158 ran on GitHub's `ubuntu-24.04`, WKWebView on `macos-15` (macOS 15.8.3, Apple M1, virtual). The kernels timed here are the larger speed builds (P1 99,750 and P2 255,019 bytes gzip), so size and time are each shown at their best and never hold together.

| Job                                                           | Bun: today / wasm | Chrome: today / wasm | WKWebView: today / wasm |
| ------------------------------------------------------------- | ----------------: | -------------------: | ----------------------: |
| Shelf of 500 cards, two words (substring filter / fuzzy rank) |        160 / 1002 |           116 / 1091 |              195 / 1375 |
| Mark two words in 500 cards                                   |          264 / 92 |             270 / 80 |                305 / 80 |
| Find one word in a 199 KB tool output                         |          141 / 15 |             235 / 15 |                469 / 27 |
| Find one CJK word in 1000 turns (565K characters)             |        907 / 1372 |           480 / 1081 |             1000 / 1344 |
| Index the manual's 94 sections                                |       9605 / 4994 |          7600 / 5438 |            28000 / 7250 |
| Rank one query over it                                        |         5.8 / 2.3 |            6.2 / 2.5 |               8.1 / 2.9 |
| Markdown: a 7K-character reply, whole                         |         2293 / 35 |            1281 / 46 |              1625 / 102 |
| Markdown: one streamed frame                                  |         3.8 / 2.7 |            2.5 / 2.6 |                22 / 8.3 |
| Highlight 20 KB of TypeScript, whole                          |        1249 / 326 |           1428 / 351 |              9750 / 594 |
| Highlight the next line after those 20 KB                     |        1181 / 0.5 |           1463 / 0.7 |              9500 / 0.7 |

- The shelf row compares two different jobs: today's box filters by substring, the kernel ranks by subsequence (42 cards kept against 58).
- The CJK scan loses to counting UTF-16 offsets one byte at a time. A SIMD count could narrow that; it was not written, because size had already decided the pilot.
- The Markdown rows time upstream's own dialect, which lacks ours, and stop at the event tape. They are a lower bound, not a finished replacement.
- Searching eight words at once in the tool output took 35 to 59 ms with `pieces()` and under 0.1 ms in the kernel. Nothing in the app does this today: `pieces()` looks for every absent word again after each hit.
- Compile and instantiate took 1.7 to 11.2 ms per kernel. Peak linear memory was 4.8 MB for P1 with the corpora loaded and 3.1 MB for P2.

## What else the runs settled

- Literal spans equal `pieces()` on 1200 generated cases with emoji, lone surrogates and mixed CJK, and the first eight manual sections agree with `docs.ts` on four of four English queries.
- Upstream Markdown does not bold `**“对吧？”**她`, as the issue suspected.
- Chinese queries over the manual need no WASM. CJK characters and pairs added to `tokens()` in `docs.ts` find the same number of sections as the kernel on three of three queries. The manual is written in English, so they only reach its Chinese examples: six, two and one sections.
- The one clear gain is highlighting in WKWebView, where a full pass over 20 KB takes 9.5 ms and is the reason for the 80 ms throttle in `code.tsx`. Resuming from the last finished line is what makes the kernel's row cheap. The same idea may work in TypeScript; that was not tried here.

## Run it again

`build.sh OUT` needs `blood` 0.0.23, clang 16 or later, `wasm-ld`, `wasm-opt` and git. Then, from the repository's root:

```sh
bun tools/blood/bench/main.ts OUT                               # Bun
CHROME=google-chrome bun tools/blood/bench/main.ts OUT page.html # Chrome
swift tools/blood/bench/webview.swift page.html                  # WKWebView, on a Mac
```
