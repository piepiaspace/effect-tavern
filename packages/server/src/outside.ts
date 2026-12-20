// A request the server in the app's page did not get from the client in front of it. The app's desktop loopback
// (packages/app: loopback.go lets an outside agent's request in at 127.0.0.1, web/loopback.ts hands it to this server's
// handler) marks every request it carries with this header, and nothing else in the page sends it: there, its presence
// is proof the request came from outside, for what an outside caller is or is not shown (the player's focus, a write
// to sync into the interface). Behind the Bun listener (listener.ts) anyone may send any header: it proves nothing.
export const VIA_HEADER = "x-tavern-via"
export const VIA_LOOPBACK = "loopback"
