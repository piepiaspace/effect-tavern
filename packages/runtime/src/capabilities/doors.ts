// The capabilities' doors: every operation an outside caller reaches over HTTP (`/capabilities/<name>`, api.ts) and on
// the command line (`tavern capability <name>`), named once here with the capability's own input and output schemas
// and the Effect that answers it. A door is the same call as the in-process one: the server decodes the input, runs
// `run` on the host's models and code sandbox, and sends back what it returns. One that `streams` sends its prose as it
// comes (SSE), then its output.
import { Effect, Schema } from "effect"
import { DreamCapability, DreamInput, DreamResult } from "./dream.ts"
import type { CapabilityError, CapabilityName } from "./env.ts"
import { HandoffCapability, HandoffInput, HandoffOutput } from "./handoff.ts"
import { LookupCapability, LookupInput, LookupOutput } from "./lookup.ts"
import { NarrateCapability, NarrateInput, NarrateOutput } from "./narrate.ts"
import { PolishCapability, PolishInput, PolishOutput } from "./polish.ts"
import { CompiledOffstage, OffstageCompileInput, PromptCompiler } from "./compiler.ts"
import { DivertCapability, DivertInput, DivertOutput } from "./divert.ts"
import { CompiledPromptJson, NarratePromptRequest } from "./prompt.ts"
import { RecordCapability, RecordInput, RecordOutput } from "./record.ts"
import { TheaterCapability, TheaterInput, TheaterJudgeInput, TheaterJudgeOutput, TheaterOutput } from "./theater.ts"
import {
  WorldActInput,
  WorldActOutput,
  WorldEngine,
  WorldHoldsInput,
  WorldHoldsOutput,
  WorldPatchInput,
  WorldStateOutput,
  WorldStoryInput,
  WorldStoryOutput,
} from "./world.ts"

type Codec = Schema.Top & Schema.Constraint & Schema.ConstraintDecoder<unknown>

export interface Door<In extends Codec = Codec, Out extends Schema.Top = Schema.Top, R = never> {
  readonly capability: CapabilityName
  /** One line for `tavern capability --list`. */
  readonly about: string
  readonly input: In
  readonly output: Out
  readonly run: (input: In["Type"]) => Effect.Effect<unknown, CapabilityError, R>
  /** Its prose goes out as it is written: `delta` frames before the output. */
  readonly streams?: true
}

const door = <
  In extends Codec,
  Out extends Schema.Top,
  R = never,
  const S extends Pick<Door, "streams"> = Pick<Door, "streams">,
>(
  d: Door<In, Out, R> & S,
) => d

export const doors = {
  "world/act": door({
    capability: "world",
    about: "a player's action through the card's code: the patch, the events, the state after",
    input: WorldActInput,
    output: WorldActOutput,
    run: WorldEngine.live.act,
  }),
  "world/patch": door({
    capability: "world",
    about: "a player's own edit, checked against the state's shape",
    input: WorldPatchInput,
    output: WorldStateOutput,
    run: WorldEngine.live.patch,
  }),
  "world/holds": door({
    capability: "world",
    about: "whether a condition holds at a state",
    input: WorldHoldsInput,
    output: WorldHoldsOutput,
    run: WorldEngine.live.holds,
  }),
  "world/story": door({
    capability: "world",
    about: "where a storybook stands at a state: its active knots, their stage switches, the cues ahead",
    input: WorldStoryInput,
    output: WorldStoryOutput,
    run: WorldEngine.live.story,
  }),
  "prompt/narrate": door({
    capability: "prompt",
    about: "the narrate document for a card and a history, compiled with no model",
    input: NarratePromptRequest,
    output: CompiledPromptJson,
    run: PromptCompiler.live.narrate,
  }),
  "prompt/offstage": door({
    capability: "prompt",
    about: "the document an off-stage stage would send for its own input, with no model asked",
    input: OffstageCompileInput,
    output: CompiledOffstage,
    run: PromptCompiler.live.offstage,
  }),
  lookup: door({
    capability: "lookup",
    about: "what the next turn reads: the lore invoked, the gates' offers, the notes recalled",
    input: LookupInput,
    output: LookupOutput,
    run: LookupCapability.live.execute,
  }),
  narrate: door({
    capability: "narrate",
    about: "the scene's prose, streamed as it is written",
    input: NarrateInput,
    output: NarrateOutput,
    run: NarrateCapability.live.execute,
    streams: true,
  }),
  polish: door({
    capability: "polish",
    about: "prose revised where it trips the lexicon, echoes the last scenes or breaks a guard",
    input: PolishInput,
    output: PolishOutput,
    run: PolishCapability.live.execute,
  }),
  record: door({
    capability: "record",
    about: "the state a scene leaves behind, read from established prose or facts",
    input: RecordInput,
    output: RecordOutput,
    run: RecordCapability.live.execute,
  }),
  theater: door({
    capability: "theater",
    about: "one side product of an established scene",
    input: TheaterInput,
    output: TheaterOutput,
    run: TheaterCapability.live.execute,
  }),
  "theater/judge": door({
    capability: "theater",
    about: "the products a decision model reads as unrelated to the scene",
    input: TheaterJudgeInput,
    output: TheaterJudgeOutput,
    run: TheaterCapability.live.judge,
  }),
  handoff: door({
    capability: "handoff",
    about: "a prose handoff of the turns leaving the narrator's view",
    input: HandoffInput,
    output: HandoffOutput,
    run: HandoffCapability.live.execute,
  }),
  divert: door({
    capability: "divert",
    about: "where a storybook goes after a scene: pure diverts, and cues the decision model reads",
    input: DivertInput,
    output: DivertOutput,
    run: DivertCapability.live.execute,
  }),
  dream: door({
    capability: "dream",
    about: "the notes the turns since the last kept ones teach",
    input: DreamInput,
    output: DreamResult,
    run: DreamCapability.live.execute,
  }),
}

export type Doors = typeof doors
export type DoorName = keyof Doors
/** The doors that answer once, in JSON. */
export type AnsweredDoor = { [K in DoorName]: Doors[K] extends { readonly streams: true } ? never : K }[DoorName]
export const doorNames = Object.keys(doors) as DoorName[]
export const isDoorName = (name: string): name is DoorName => Object.hasOwn(doors, name)
