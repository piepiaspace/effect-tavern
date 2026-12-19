// The capabilities' doors: every operation an outside caller reaches over HTTP (`/capabilities/<name>`, api.ts) and on
// the command line (`tavern capability <name>`), each defined beside its capability (env.ts `door`: its name, its
// own input and output schemas, the capability itself) and gathered here by name. A door is the same call as the
// in-process one: the server decodes the input, runs it on the host's models and code sandbox, and sends back what it
// returns. One that `streams` sends its prose as it comes (SSE), then its output.
import { promptNarrateDoor, promptOffstageDoor } from "./compiler.ts"
import { divertDoor } from "./divert.ts"
import { dreamDoor } from "./dream.ts"
import type { Door } from "./env.ts"
import { handoffDoor } from "./handoff.ts"
import { lookupDoor } from "./lookup.ts"
import { narrateDoor } from "./narrate.ts"
import { polishDoor } from "./polish.ts"
import { recordDoor } from "./record.ts"
import { theaterDoor, theaterJudgeDoor } from "./theater.ts"
import { worldActDoor, worldHoldsDoor, worldPatchDoor, worldStoryDoor } from "./world.ts"

const byName = <const D extends readonly Pick<Door, "name">[]>(...all: D) =>
  Object.fromEntries(all.map((d) => [d.name, d])) as {
    readonly [K in D[number]["name"]]: Extract<D[number], { name: K }>
  }

export const doors = byName(
  worldActDoor,
  worldPatchDoor,
  worldHoldsDoor,
  worldStoryDoor,
  promptNarrateDoor,
  promptOffstageDoor,
  lookupDoor,
  narrateDoor,
  polishDoor,
  recordDoor,
  theaterDoor,
  theaterJudgeDoor,
  handoffDoor,
  divertDoor,
  dreamDoor,
)

export type Doors = typeof doors
export type DoorName = keyof Doors
/** The doors that answer once, in JSON. */
export type AnsweredDoor = { [K in DoorName]: Doors[K] extends { readonly streams: true } ? never : K }[DoorName]
export const doorNames = Object.keys(doors) as DoorName[]
export const isDoorName = (name: string): name is DoorName => Object.hasOwn(doors, name)
