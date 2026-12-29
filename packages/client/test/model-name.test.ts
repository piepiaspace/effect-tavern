import { test } from "vite-plus/test"
// The one order providers and models are listed in (model-name.ts).
import assert from "node:assert/strict"
import { byName, groupedModels, sortedModels } from "../src/model-name.ts"

const names = {
  "zhipuai/glm-5.4": { name: "GLM-5.4", family: "glm" },
  "zhipuai/glm-5.10": { name: "GLM-5.10", family: "glm" },
  "deepseek/deepseek-v4": { name: "DeepSeek V4", family: "deepseek" },
  "deepseek/deepseek-r1": { name: "DeepSeek R1", family: "deepseek" },
  "google/gemini-3.8-flash": { name: "Gemini 3.8 Flash", family: "gemini" },
}
const listed: [string, string[]][] = [
  ["deepseek", ["deepseek-r1", "deepseek-v4", "relay/deepseek-v4"]],
  ["google", ["gemini-3.8-flash"]],
  ["zhipuai", ["glm-5.4", "glm-5.10"]],
]
const ids = ["deepseek-v4", "glm-5.10", "gemini-3.8-flash", "glm-5.4", "relay/deepseek-v4", "deepseek-r1"]

test("models are grouped and listed by name, whatever order they were added in", () => {
  for (let i = 0; i < ids.length; i++) {
    const turned = [...ids.slice(i), ...ids.slice(0, i)]
    assert.deepEqual(groupedModels(turned, names), listed)
    assert.deepEqual(groupedModels(turned.toReversed(), names), listed)
  }
  assert.deepEqual(groupedModels([], names), [])
})

test("removing any one model leaves the rest where they were", () => {
  for (const gone of ids) {
    const left = ids.filter((id) => id !== gone)
    const want = listed
      .map(([owner, models]) => [owner, models.filter((id) => id !== gone)] as const)
      .filter(([, models]) => models.length)
    assert.deepEqual(groupedModels(left, names), want)
  }
})

test("names go by letter whatever their case, by number, then by id", () => {
  assert.deepEqual(sortedModels(["b-10", "B-9", "a", "C"]), ["a", "B-9", "b-10", "C"])
  const rows = [
    { name: "Zeta", id: "1" },
    { name: "cmd", id: "3" },
    { name: "cmd", id: "2" },
    { name: "智谱", id: "5" },
    { name: "阿里", id: "4" },
  ]
  assert.deepEqual(
    rows.sort(byName).map((r) => r.id),
    ["4", "5", "2", "3", "1"],
  )
})
