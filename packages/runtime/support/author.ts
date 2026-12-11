/// <reference types="bun" />
import { CardId } from "../src/ids.ts"
// YAML is a host concern; the value report and workshop transformations also run in the browser.
import { cardIdError, checkValue } from "../src/author.ts"
import { decodeCard, type Card } from "../src/card.ts"
import { starter } from "./rows.ts"
import { bunPreparePure } from "./sandbox.ts"
import { parseCard, printCard } from "./yaml.ts"

export { parseCard, printCard }
/** A card file: YAML, decoded through the Card schema. A missing file fails naming it (ENOENT, with the path). */
export const readCard = async (path: string | URL): Promise<Card> => decodeCard(parseCard(await Bun.file(path).text()))

export const checkCard = (source: string): ReturnType<typeof checkValue> => {
  try {
    return checkValue(parseCard(source), starter, { preparePure: bunPreparePure })
  } catch (e) {
    return {
      ...checkValue(undefined),
      diagnostics: [
        {
          rule: "schema",
          level: "error",
          path: "$",
          message: `the file is not valid YAML: ${(e instanceof Error ? e.message : String(e)).replace(/^YAML Parse error:\s*/, "")}`,
          hint: "the YAML parser names no line: check the indentation under html: | and css: | (every line indented past the key), and any unclosed quote or bracket",
        },
      ],
    }
  }
}

export const templates = ["rp", "novel"] as const
export const scaffold = (id: string, template: (typeof templates)[number]) => {
  const idError = cardIdError(id)
  if (idError) throw new Error(idError)
  const card: Card = {
    id: CardId.make(id),
    title: id,
    ...(template === "rp" ? { persona: { text: "你是一名路过此地的旅人。" } } : { hasPlayerCharacter: false }),
    fiction: [{ id: "setting", text: "雨停了，门外传来脚步声。" }],
    greetings: [{ text: "门被轻轻推开。" }],
    lore: [],
    guard: [],
  }
  return `# ${template}\n# fiction: 世界、人物与条件变体。\n# rules: 声明字段与事后结算判据；lore: 分层知识；guard: 叙事约束。\n# greetings[].do 可设置开场状态。使用 card check / view / test 验证。\n${Bun.YAML.stringify(card)}`
}
