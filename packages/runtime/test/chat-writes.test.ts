// The write side's conversations in memory (support/chat-writes.ts; the server runs the same on SQLite).
import { createChatStore } from "../src/chat-store.ts"
import { StoryId } from "../src/ids.ts"
import {
  chatWriteScenarios,
  incidentGrant,
  NARRATOR,
  NARRATOR_DELTA,
  TOOL_HAT,
  VENDOR,
} from "../support/chat-writes.ts"
import { settingsHost } from "../support/settings-host.ts"

let next = 1
chatWriteScenarios("in memory", (settings, grant) => {
  const conversation = StoryId.make(next++)
  const host = settingsHost({ agents: { [NARRATOR.id]: NARRATOR_DELTA }, providers: [VENDOR], hats: [TOOL_HAT] })
  return {
    store: createChatStore({
      log: { nodes: [], head: null },
      bodies: {},
      settings,
      ...(grant && { grant: incidentGrant(conversation) }),
    }),
    conversation,
    ports: host.ports,
    manual: host.manual,
    install: host.install,
  }
})
