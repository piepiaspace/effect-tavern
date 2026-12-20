import { test } from "vite-plus/test"
import assert from "node:assert/strict"
import { Client } from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { Effect } from "effect"
import { openHost, standalone } from "../src/host.ts"
import { open } from "../src/data.ts"
import { withTempDir } from "./helpers.ts"

test(
  "the SDK connects to the tavern mcp command over its own pipes",
  () =>
    withTempDir("tavern-stdio-", async (dir) => {
      const client = new Client(
        { name: "integration", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      )
      try {
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [new URL("../bin/tavern.ts", import.meta.url).pathname, "--data", dir, "mcp"],
          }),
        )
        assert.ok((await client.listTools()).tools.some((t) => t.name === "code.run"))
      } finally {
        await client.close()
      }
    }),
  15000,
)

test("page alone grants no MCP access and only the desktop trusts its bridge", () =>
  withTempDir("tavern-mcp-", async (dir) => {
    const hosts = [
      standalone(open(":memory:"), { page: true }),
      standalone(open(":memory:"), { page: true, outside: { kind: "loopback" } }),
      await openHost({ data: dir, page: true, fake: true, mcpToken: "test-token" }),
    ]
    try {
      const get = async (index: number, headers: Record<string, string>) =>
        (await hosts[index].handler(new Request("http://localhost/mcp", { headers }))).status
      for (const host of hosts) {
        const facts = await (await host.handler(new Request("http://localhost/host"))).json()
        assert.equal(!!facts.mcp, host === hosts[2])
        assert.ok(!JSON.stringify(facts).includes("test-token"))
      }
      assert.equal((await hosts[0].handler(new Request("http://localhost/live"))).status, 404)
      const via = { "x-tavern-via": "loopback" }
      assert.equal(await get(0, via), 404)
      assert.equal(await get(1, {}), 401)
      assert.equal(await get(1, via), 405)
      assert.equal(await get(2, via), 401)
      assert.equal(await get(2, { authorization: "Bearer test-token" }), 405)
    } finally {
      for (const { lib, data } of hosts) {
        await Effect.runPromise(lib.close)
        data.close()
      }
    }
  }))
