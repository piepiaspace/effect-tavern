// A story as plain calls: `createStorySession` runs one here (a card, the caller's models, a store it keeps) or on a
// tavern (its id), and `execute(command)` is each command's events as an async iterable, a failure its last event.
import { Effect, Exit, Scope, Stream } from "effect"
import { promised, type Cancel } from "../run.ts"
import * as E from "./effect.ts"
import type {
  Action,
  LocalStory,
  MediaStop,
  PreviewActResult,
  PreviewGiven,
  RemoteStory,
  SessionCommand,
  Stopped,
  StoryEvent,
  TimelineSnapshot,
} from "./effect.ts"

export type {
  Action,
  CardInput,
  LocalStory,
  MediaAsset,
  MediaStop,
  MediaTool,
  MediaToolContext,
  MediaToolResult,
  MediaTools,
  PreviewActResult,
  PreviewGiven,
  RemoteStory,
  SessionCommand,
  Stopped,
  StoryEvent,
  StoryRows,
  StoryStore,
  StoryStoreJson,
  TimelineNode,
  TimelineSnapshot,
} from "./effect.ts"
export { createStoryStore } from "./effect.ts"

export interface StorySession {
  /** One command's events, read as they come. The run is the story's: it goes on when the reading stops; `stop` ends
   *  it. A second command while one runs answers `busy` (a skip of a stage of the run excepted). */
  readonly execute: (command: SessionCommand) => AsyncIterable<StoryEvent>
  /** Stops the run named, or whatever runs now; naming a turn instead (`MediaStop`), the media being made for it, which
   *  no other stop reaches. */
  readonly stop: (target?: string | MediaStop, cancel?: Cancel) => Promise<Stopped>
  /** Every node of the story and where it stands: its head, its `revision` (a command's `expectedRevision`), and
   *  whether it is `empty` and how a view may open on it. */
  readonly timeline: (cancel?: Cancel) => Promise<TimelineSnapshot>
  /** The move `act` would make now, nothing written: what a view's `tavern.previewAct` answers. */
  readonly previewAct: (action: Action, given?: PreviewGiven, cancel?: Cancel) => Promise<PreviewActResult>
  /** Ends any run in flight and the work after it; the store stays the caller's. */
  readonly close: () => Promise<void>
}

export const createStorySession = async (options: LocalStory | RemoteStory): Promise<StorySession> => {
  const scope = await Effect.runPromise(Scope.make())
  let s: E.StorySession
  try {
    s = await promised(Scope.provide(E.createStorySession(options), scope))
  } catch (e) {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    throw e
  }
  return {
    execute: (command) => Stream.toAsyncIterable(s.execute(command)),
    stop: (target, cancel) => promised(s.stop(target), cancel),
    timeline: (cancel) => promised(s.timeline, cancel),
    previewAct: (action, given, cancel) => promised(s.previewAct(action, given), cancel),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  }
}
