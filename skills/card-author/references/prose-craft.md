# Prose Craft & Voice Direction

Load when filling Hat 2 (Novelist) prose (`frame`, `fiction`, `lore`, `greetings`, `passages`) or writing standing instructions for a card or writing pack.

## 1. Anchor the Target

Do not aim at "literature" by decree. The practical baseline for a card or writing pack is **solid popular fiction** (a clean 75–85): fluent prose, clear hooks, sustained interest, emotional or erotic pull, and characters the player wants to stay in the room with. Leave artistry and voice ceiling to the human author's scenes and the player's choices; instructions exist to keep the model from sliding into its generic average.

## 2. Two Kinds of Authenticity

Models trained on broad corpora default to a flat, encyclopedic idea of "realism". Distinguish two levels of authenticity:

- **Factual / anatomical authenticity** — listing real-world mechanics, clinical body details, or conventional common sense. Functional in plain reportage, but when forced onto fiction it becomes the main source of slop: clinical anatomy, exaggerated textbook climaxes, or out-of-world lecturing that breaks the premise.
- **Emotional & atmospheric authenticity** — honesty about the feelings and human stakes inside the scene: longing, embarrassment, loneliness, tenderness, fear, desire. It requires no grandstanding and no authorial superiority; exposing vulnerability honestly is what invites the reader in.

Every work of fiction is built on a deliberate distortion (a premise, kink, fantasy, or heightened world). Commit to that distortion's internal logic instead of letting stiff real-world common sense or moralizing commentary intrude. Even an absurd premise holds together when the emotional beats inside it ring true; even a dark or extreme premise reads with restraint and beauty when every detail serves the characters' actual predicament rather than shock value.

## 3. Collaborative Prompts vs. Wishful Prompts

Write standing instructions (`activation: "always"` entries in cards or writing packs) as **short, concrete collaboration**, never as grandiose "prompt engineering":

- **Skip the scaffolding and vanity.** No fourth-wall-breaking meta-framing, no multi-thousand-token "style engines", no self-congratulatory architecture jargon, no sycophantic warmups. A single 40–120 character directive that targets a real model habit beats a wall of abstract rules.
- **Ask for what the model can act on, not what you wish for.**
  - _Wishful (avoid):_ "Write with literary brilliance, deep psychological insight, and unforgettable prose." — Models respond by inflating adjectives and tacking on hollow philosophical endings.
  - _Collaborative (prefer):_
    - Translate profile traits, appearance, and numbers into concrete action, gaze, and detail instead of quoting card labels verbatim.
    - Keep each character's reactions and posture distinct to their personality and situation rather than collapsing into a stock template.
    - Slow the pacing on high-interest scenes (such as intimacy or confrontations) instead of rushing past buildup into generic payoff.
- **Do not over-prescribe taste in neutral layers.** Card-specific tone belongs in the card's own `fiction`, `greetings`, and narrow standing entries; shared writing packs should stay brief and leave room for the card and player to steer.

## 4. Teach Voice by Example

The model mirrors what is already on the page far more faithfully than what it is lectured to do:

- Put the real voice, rhythm, and sentence length into `greetings` and `fiction` samples.
- Keep `lore` entries focused on concrete world facts, relationships, and scene-usable hooks rather than abstract style manifestos.
- When the model still slips into recurring clichés or filler, move those fixes to `lexicon` / `polish` instead of piling more negative rules onto the standing prompt.
