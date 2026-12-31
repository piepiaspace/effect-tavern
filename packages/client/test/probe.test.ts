import { test } from "vite-plus/test"
import { ModelId, ProviderId, SecretId } from "@effect-tavern/runtime/src/ids.ts"
// The probe store (src/probe.ts) on a scripted wire: a result lands only on the run that asked for it, a clear or a
// re-run voids what is in flight, 检测全部 runs three at a time and stops without cutting those three off, and the
// provider's configuration changing under the results clears them (all of them, or one model's for its own protocol).
import type { Probe, Provider } from "@effect-tavern/provider/src/providers.ts"
import assert from "node:assert/strict"
import { createRoot, createSignal, flush } from "solid-js"
import { createProbing, result } from "../src/probe.ts"

const probe = (ok: boolean, ms = 1): Probe => ({ formats: [], url: "u", method: "GET", status: ok ? 200 : 500, ms, ok })
const provider = (over: Partial<Provider> = {}): Provider => ({
  id: ProviderId.make("p"),
  name: "P",
  enabled: true,
  defaultFormat: "openai-compatible",
  endpoints: { "openai-compatible": { url: "https://a" } },
  models: [
    { id: ModelId.make("m1") },
    { id: ModelId.make("m2") },
    { id: ModelId.make("m3") },
    { id: ModelId.make("m4") },
  ],
  ...over,
})
const settle = () => new Promise((r) => setTimeout(r, 0))

// the store on a wire the test answers by hand
type Pending = { model: string | undefined; resolve: (r: Probe[]) => void; reject: (e: unknown) => void }
const pending: Pending[] = []
const answer = (model: string | undefined, r: Probe[]) => {
  const i = pending.findIndex((x) => x.model === model)
  assert.ok(i >= 0, `${model ?? "reach"} asked`)
  pending.splice(i, 1)[0].resolve(r)
}
const keySaved = Promise.withResolvers<void>()
const st = createRoot(() => {
  const [prov, setProv] = createSignal<Provider | undefined>(provider())
  const [defaultProxy, setDefaultProxy] = createSignal<string | false | null>(null)
  const probing = createProbing({
    provider: prov,
    defaultProxy,
    ready: () => keySaved.promise,
    run: (_id, model) => new Promise<Probe[]>((resolve, reject) => pending.push({ model, resolve, reject })),
  })
  return { ...probing, setProv, setDefaultProxy }
})
flush()
const reach = () => st.probes().reach
const slot = (id: string) => st.probes().tests[id]

// connectivity: running, then its result; the second run voids the first's
test("the connectivity probe waits for the key to save", async () => {
  void st.reach()
  await settle()
  assert.equal(pending.length, 0, "the connectivity probe waits for the key to save")
  keySaved.resolve()
  await settle()
  assert.equal(reach().state, "running")
  void st.reach()
  await settle()
  assert.equal(pending.length, 2)
  answer(undefined, [probe(false)]) // the first run's answer, late
  await settle()
  assert.equal(reach().state, "running")
  answer(undefined, [probe(true, 240)])
  await settle()
  assert.deepEqual(result(reach()), [probe(true, 240)])
})

test("one model: its own slot, a failure from the wire is a refused probe, a re-run voids the first", async () => {
  void st.test(ModelId.make("m1"))
  await settle()
  assert.equal(slot("m1")?.state, "running")
  assert.equal(slot("m2"), undefined)
  pending.shift()!.reject(new Error("no key"))
  await settle()
  assert.equal(result(slot("m1"))?.error, "no key")
  assert.equal(result(slot("m1"))?.ok, false)
  void st.test(ModelId.make("m1"))
  void st.test(ModelId.make("m1"))
  await settle()
  assert.equal(pending.length, 2)
  answer("m1", [probe(true, 1)])
  await settle()
  assert.equal(slot("m1")?.state, "running") // the first of the two: voided by the second
  answer("m1", [probe(true, 2)])
  await settle()
  assert.equal(result(slot("m1"))?.ms, 2)
})

test("检测全部: three at a time in order; stop lets them finish and starts no more; the batch flag follows", async () => {
  void st.testAll([ModelId.make("m1"), ModelId.make("m2"), ModelId.make("m3"), ModelId.make("m4"), ModelId.make("m5")])
  await settle()
  assert.equal(st.batch(), true)
  assert.deepEqual(
    pending.map((x) => x.model),
    ["m1", "m2", "m3"],
  )
  answer("m2", [probe(true)])
  await settle()
  assert.deepEqual(
    pending.map((x) => x.model),
    ["m1", "m3", "m4"],
  )
  st.stop()
  flush()
  assert.equal(st.batch(), false)
  answer("m1", [probe(true)])
  answer("m3", [probe(false)])
  answer("m4", [probe(true)])
  await settle()
  assert.equal(pending.length, 0)
  assert.equal(result(slot("m3"))?.ok, false)
  assert.equal(result(slot("m4"))?.ok, true)
  void st.testAll([ModelId.make("m1")])
  void st.testAll([ModelId.make("m2")]) // a second batch while one runs is refused
  await settle()
  assert.deepEqual(
    pending.map((x) => x.model),
    ["m1"],
  )
  answer("m1", [probe(true)])
  await settle()
  assert.equal(st.batch(), false)
})

test("the configuration changed under the results: every slot idle, the in-flight one voided", async () => {
  // the configuration changed under the results: every slot idle, the in-flight one voided, the address tried again
  void st.test(ModelId.make("m2"))
  await settle()
  st.setProv((p) => p && { ...p, secret: SecretId.make("s2") })
  await settle()
  assert.equal(reach().state, "running")
  assert.equal(slot("m2")?.state, "idle")
  assert.equal(slot("m1")?.state, "idle")
  answer("m2", [probe(true)]) // the voided one lands on nothing
  await settle()
  assert.equal(slot("m2")?.state, "idle")
  answer(undefined, [probe(true)])
  await settle()
  assert.equal(reach().state, "done")
})

test("a save that changes none of it (a name, a model added) keeps them", async () => {
  st.setProv((p) => p && { ...p, name: "Q", enabled: false, models: [...p.models, { id: ModelId.make("m5") }] })
  await settle()
  assert.equal(reach().state, "done")
  assert.equal(pending.length, 0)
})

test("one model's own protocol: that model's slot alone", async () => {
  void st.test(ModelId.make("m1"))
  await settle()
  answer("m1", [probe(true)])
  await settle()
  assert.equal(slot("m1")?.state, "done")
  st.setProv((p) => p && { ...p, models: p.models.map((m) => (m.id === "m1" ? { ...m, format: "anthropic" } : m)) })
  await settle()
  assert.equal(slot("m1")?.state, "idle")
  assert.equal(reach().state, "done")
  assert.equal(pending.length, 0)
})

test("restart (a key replaced in place): all idle and the address asked again", async () => {
  st.restart()
  await settle()
  assert.equal(reach().state, "running")
  assert.deepEqual(
    pending.map((x) => x.model),
    [undefined],
  )
  answer(undefined, [probe(true)])
  await settle()
  st.setProv((p) => p && { ...p, defaultFormat: "gemini" })
  await settle()
  assert.equal(reach().state, "running", "changing the default protocol probes the new configuration")
  answer(undefined, [probe(true)])
  await settle()
  void st.test(ModelId.make("m1"))
  await settle()
  st.setDefaultProxy(false)
  await settle()
  answer("m1", [probe(true)])
  await settle()
  assert.equal(reach().state, "idle")
  assert.equal(slot("m1")?.state, "idle")
  assert.equal(pending.length, 0)
  st.setProv((p) => p && { ...p, proxy: "system" })
  await settle()
  answer(undefined, [probe(true)])
  await settle()
  st.setDefaultProxy("http://example.invalid")
  await settle()
  assert.equal(reach().state, "done")
})

test("a save the probes wait for clears what was there before it, never the runs begun after it", async () => {
  const asked: string[] = []
  const page = createRoot(() => {
    const [prov, setProv] = createSignal<Provider | undefined>(provider())
    let key = 0
    const probing = createProbing({
      provider: prov,
      defaultProxy: () => null,
      // the key field, typed in and not yet saved: every wait lands another key
      ready: async () => {
        await settle()
        setProv((p) => p && { ...p, secret: SecretId.make(`k${++key}`) })
      },
      run: async (_id, model) => {
        if (model) asked.push(model)
        return [probe(true)]
      },
    })
    return { ...probing, prov }
  })
  flush()
  const done = () =>
    Object.entries(page.probes().tests)
      .filter(([, s]) => result(s)?.ok)
      .map(([id]) => id)
  const models = ["m1", "m2", "m3", "m4"].map((id) => ModelId.make(id))
  await page.testAll(models)
  flush()
  assert.deepEqual(asked, models)
  assert.deepEqual(done(), models)
  assert.equal(page.batch(), false)

  // stopped while it waits, it asks nothing
  asked.length = 0
  const stopped = page.testAll(models)
  page.stop()
  await stopped
  assert.deepEqual(asked, [])
})
