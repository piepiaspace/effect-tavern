// The terminal's words for every failure in English, the same codes as zh-CN.ts (the source) saying the same thing.
// Places are the client's own words (client src/locales/en.ts: Settings, Providers, Agents, Cards, API URL,
// API key, Network proxy, Context window).
import { BUNDLE_UPLOAD_BYTES, CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { gateLines, mb, said, type Facts, type Table, type Words } from "../codes.ts"

const PROVIDERS = "In Settings, under Providers,"
const AGENTS = "in Settings, under Agents"
const ROLES: Record<string, string> = {
  "builtin:narrator": "Narrator",
  "builtin:worldkeeper": "Worldkeeper",
  "builtin:author": "Tavern Author",
  "builtin:sweep": "Sweep",
}
const WORKS: Record<string, string> = {
  narrate: "Narrate",
  polish: "Polish",
  lookup: "Lookup",
  record: "Settle",
  dreamPick: "Pick notes",
  dream: "Keep notes",
  product: "Theater",
  chat: "Chat",
  compile: "Compile card",
  sort: "Sort paragraphs",
  review: "Review card",
  title: "Name chat",
  motifs: "Motif check",
}
const channelName = (c?: string) => (c === "docker" ? "its Docker image" : "Homebrew")
const channelNext = (c?: string) =>
  c === "docker"
    ? "Pull the new image (docker pull ghcr.io/piepiaspace/effect-tavern) and recreate the container; the library stays in its volume."
    : "Type brew upgrade tavern."
const url =
  (why: string): ((f: Facts) => Words) =>
  () => ({
    what: "The provider's API URL is not valid",
    why,
    next: `${PROVIDERS} correct the API URL.`,
  })

export const en: Table = {
  "provider-missing": () => ({
    what: "The chosen provider no longer exists",
    next: `Pick a model again ${AGENTS}.`,
  }),
  "provider-disabled": () => ({
    what: "The chosen provider is switched off",
    next: `${PROVIDERS} switch it on, or pick another one ${AGENTS}.`,
  }),
  "provider-no-model": () => ({
    what: "The chosen model is not in that provider's list",
    next: `Pick a model again ${AGENTS}.`,
  }),
  "provider-no-endpoint": () => ({
    what: "The provider has no API URL yet",
    next: `${PROVIDERS} fill in the API URL.`,
  }),
  "provider-no-key": () => ({ what: "The provider has no key yet", next: `${PROVIDERS} fill in the API key.` }),
  "url-empty": url("The address is empty."),
  "url-invalid": url("It is not a complete URL."),
  "url-scheme": url("Only http or https addresses work."),
  "url-credentials": url("An address cannot carry a username or password."),
  "url-fragment": url("An address cannot contain #."),
  "url-query": url("An address cannot contain a query string."),
  "url-operation": url("It is a full endpoint, so exact prefix must be on."),
  "url-origin": url("The default path takes a bare domain only."),
  "no-model": ({ agent, work }) =>
    agent && work
      ? { what: `${ROLES[agent] ?? agent} has no model for "${WORKS[work] ?? work}" yet`, next: `Pick one ${AGENTS}.` }
      : { what: "No model has been picked", next: "Pick a model, then send." },
  busy: () => ({
    what: "This story is still writing its last turn",
    next: "Wait for it to finish, or stop it, then send.",
  }),
  "stale-revision": () => ({
    what: "The story moved on since this was decided",
    why: "Another window, the CLI or a view wrote to it first.",
    next: "Read the story again, then send.",
  }),
  "protocol-conflict": (f) => ({
    what: "This model cannot take the request as it is set up",
    why: f.message,
    next: `Pick a model that supports what it needs ${AGENTS}, or check the template and sampling settings.`,
  }),
  "port-in-use": (f) => ({
    what: f.port ? `Port ${f.port} is already in use` : "The port is already in use",
    why: "Another program, or a tavern on another data directory, is using it.",
    next: f.port
      ? `Start on another port: tavern start --port ${f.port + 1}`
      : "Start again with --port and another port.",
  }),
  "library-held": (f) => ({
    what: "The data directory is in use by another tavern",
    ...(f.pid !== undefined && { why: `Process ${f.pid} already has it open.` }),
    next: "Use the one already running, or stop it first, then start.",
  }),
  "library-newer": () => ({
    what: "The data comes from a newer tavern",
    why: "A newer version has opened it, and this version cannot read it.",
    next: "Update to the latest version with tavern update, then start again.",
    kept: "Your data was not changed.",
  }),
  "library-older": (f) => ({
    what: "The data comes from an older 0.x tavern",
    why: "1.0 upgrades directly from v0.35.0 onward and no longer bundles earlier migrations.",
    next: f.file
      ? `To keep your data, open it once in v0.35.0 first, then update again; otherwise move or remove ${f.file} and restart.`
      : "To keep your data, open it once in v0.35.0 first, then update again; otherwise move or remove tavern.db and restart.",
    kept: "Your data was not changed.",
  }),
  "host-unreachable": () => ({
    what: "Cannot reach the tavern",
    why: "Nothing answers at that address: it is not running, or the address is wrong.",
    next: "Start the tavern, then try again; with --server, check its address.",
  }),
  "host-silent": (f) => ({
    what: "The running tavern has not said its address",
    why: `Process ${f.pid ?? "?"} has the data directory open but gave no address: still starting, or an older version.`,
    next: "Wait a few seconds and try again; for an older version, add --server and its address.",
  }),
  "host-not-scripted": () => ({
    what: "The running tavern uses a real model",
    why: "MODEL=fake is set, but that tavern's turns would spend tokens.",
    next: "Run again without MODEL=fake, or restart that tavern with MODEL=fake.",
  }),
  "host-refused": (f) => {
    const host = f.host ?? "that name"
    return {
      what: `The tavern does not answer to ${host}`,
      why: "Addresses and localhost reach it; another name could be answered for by a web page or by someone on your network, pointed at this machine, so it counts only once you list it.",
      next: `If ${host} is yours, start the tavern as TAVERN_HOSTS=${f.host ?? "<name>"} tavern start (several names separated by commas).`,
    }
  },
  "not-found": () => ({
    what: "The requested item could not be found",
    next: "Check that the item still exists and try again.",
  }),
  "no-card": () => ({
    what: "There is no such card",
    next: "See the installed cards in Settings, under Cards. To resume an old story, import its card again with the same ID.",
  }),
  "card-exists": () => ({
    what: "A card with this id is installed",
    next: "To overwrite it, choose Replace; otherwise change the card's id first.",
  }),
  "card-invalid": (f) => {
    const lines = gateLines(f.message)
    const n = lines.length
    return {
      what: n
        ? `${f.card ?? "The card"} is not on the shelf: ${n} ${n === 1 ? "place needs" : "places need"} fixing`
        : "Not a usable card",
      lines,
      ...(!n && { why: "The card did not pass the check." }),
      next: f.file
        ? `Fix them and run it again; each one explained: tavern card check ${f.file}`
        : "Fix the card file as the lines above say, then import it again.",
      kept: f.card
        ? `The card ${f.card} on the shelf was left as it was.`
        : "The cards on the shelf were left as they were.",
    }
  },
  "pack-invalid": (f) => {
    const lines = gateLines(f.message)
    const n = lines.length
    return {
      what: n
        ? `The writing pack was not installed: ${n} ${n === 1 ? "place needs" : "places need"} fixing`
        : "Not a usable writing pack",
      lines,
      ...(!n && { why: "The writing pack did not pass the check." }),
      next: f.file
        ? `Fix those and run it again; line by line: tavern pack check ${f.file}`
        : "Fix the lines above and install again.",
      kept: "The writing packs in the library were left as they were.",
    }
  },
  "asset-changed": () => ({ what: "Settings changed elsewhere", next: "Reload them and edit again." }),
  "card-changed": () => ({
    what: "The card was changed elsewhere",
    next: "Reread the card, then make the change again.",
  }),
  "media-missing": () => ({
    what: "A bundled file of this card is missing from the local media pool",
    next: "Reinstall the card from its original folder or .zip.",
  }),
  "no-depot": () => ({ what: "There is no such library", next: "See the libraries added in Settings, under Cards." }),
  "depot-unreadable": () => ({
    what: "Could not read this library",
    why: "The address may be wrong, or the network is down.",
    next: "Check the library's address and the network, then try again.",
  }),
  "depot-is-card": () => ({ what: "This is a card, not a library", next: "Import it from the link with Import card." }),
  "link-unreadable": () => ({
    what: "Could not read this link",
    why: "The link may be wrong, not https, or the network is down.",
    next: "Check the link, then try again.",
  }),
  "too-large": () => ({
    what: "The file is too large",
    why: `A card file can be at most ${CARD_BYTES / 1024 / 1024} MB, and a card with its own files ${BUNDLE_UPLOAD_BYTES / 1024 / 1024} MB.`,
    next: "Use a smaller file.",
  }),
  "no-file": () => ({
    what: "There is no such file",
    why: "The file's name or its directory may be mistyped.",
    next: "Check the name and the directory, then run it again.",
  }),
  "file-unreadable": (f) => ({
    what: "This file cannot be read",
    lines: said(f),
    why: "It is not a tavern export, log or library, or it is damaged.",
    next: "Check that it is the right file; if it is, ask for a new export.",
  }),
  "not-in-file": (f) => ({
    what: "The file does not hold what was asked for",
    lines: said(f),
    next: "Run tavern inspect <file> first to see what is in it.",
  }),
  "inspect-usage": (f) => ({
    what: "The command is incomplete or mistyped",
    lines: said(f),
    next: "See tavern inspect --help",
  }),
  "stop-timeout": (f) => ({
    what: "The tavern did not stop in time",
    why: "It is still finishing, or it is stuck.",
    next: `Press Ctrl+C in its window; if it still runs, type kill -9 ${f.pid ?? "<pid>"}`,
  }),
  "stop-dev": () => ({
    what: "tavern stop leaves the dev session be",
    why: "It is the tavern inside vp dev, run from its own terminal.",
    next: "Press Ctrl+C in the terminal running vp dev.",
  }),
  "release-unreachable": () => ({
    what: "Could not reach the release page",
    why: "No network, or this network cannot open github.com.",
    next: "Try another network, then tavern update again; TAVERN_MIRROR names a mirror.",
    kept: "The version you have is untouched and works as before.",
  }),
  "download-failed": () => ({
    what: "The new version did not download",
    why: "The network dropped, or the file arrived incomplete.",
    next: "Try another network, then tavern update again.",
    kept: "The old version is still there, unchanged.",
  }),
  "no-space": (f) => ({
    what: "Not enough storage: the update did not start",
    why:
      f.need !== undefined && f.free !== undefined
        ? `It needs about ${mb(f.need)}, and ${mb(f.free)} is free.`
        : "The new version does not fit.",
    next: "Free some space, then tavern update again.",
    kept: "The old version is still there, unchanged.",
  }),
  "unsupported-device": (f) => ({
    what: "This program does not know which file to update to",
    why: `It was compiled locally, not released${f.platform ? ` (${f.platform})` : ""}.`,
    next: "Compile it again, or install the release with the install script.",
    kept: "The version you have is untouched and works as before.",
  }),
  "update-verification-failed": () => ({
    what: "The downloaded update failed verification",
    why: "Its signature or checksum is missing, invalid, or does not match.",
    next: "Check your network or mirror, then run tavern update again.",
    kept: "The old version is still there, unchanged.",
  }),
  "update-bad-binary": () => ({
    what: "The downloaded version does not run",
    why: "The file may be incomplete, or not built for this device.",
    next: "Try tavern update again later; if it keeps failing, send these lines to whoever helps you.",
    kept: "The old version is still there, unchanged.",
  }),
  "update-not-replaced": () => ({
    what: "Could not put the new version in place",
    why: "The program's directory cannot be written.",
    next: "Make sure that directory is writable, then tavern update again.",
    kept: "The old version is still there, unchanged.",
  }),
  "update-by-channel": (f) => ({
    what: `This tavern is managed by ${channelName(f.channel)}`,
    why: "It does not replace itself behind the package manager's back.",
    next: channelNext(f.channel),
    kept: "The version you have is untouched and works as before.",
  }),
  "update-from-source": () => ({
    what: "A run from source does not update itself",
    why: "tavern update replaces an installed program only.",
    next: "Update the source with git pull.",
  }),
  "update-needs-yes": () => ({
    what: "Not confirmed: the update did not start",
    why: "There is no terminal here to ask you.",
    next: "To update anyway, type tavern update --yes",
  }),
}
