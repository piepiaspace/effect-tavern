// A model's family glyph, from its id: Deckled's pattern (apps/website/src/view/family-glyph.tsx, one owner table, mono
// at the secondary ink, no brand colour, a cube for the unknown), on LobeHub's mono SVGs (MIT, @lobehub/icons-static-svg,
// `~icons/lobe/<slug>` in vite.config.ts). Matched against `owner/family` when the name table (store.ts `nameTable`) knows
// the id ("meta/muse", "anthropic/claude-fable"), else against the whole lowercased id, so an owner prefix
// ("deepseek-ai/DeepSeek-V3", "anthropic/claude-3.7-sonnet") counts; the first match wins. Only the slugs named here
// are read into the bundle.
import type { Driver } from "@effect-tavern/provider/src/decision.ts"
import { identify } from "@effect-tavern/provider/src/names.ts"
import Baichuan from "~icons/lobe/baichuan"
import Claude from "~icons/lobe/claude"
import Cohere from "~icons/lobe/cohere"
import Deepseek from "~icons/lobe/deepseek"
import Doubao from "~icons/lobe/doubao"
import Gemini from "~icons/lobe/gemini"
import Grok from "~icons/lobe/grok"
import Hunyuan from "~icons/lobe/hunyuan"
import Internlm from "~icons/lobe/internlm"
import Kimi from "~icons/lobe/kimi"
import Meta from "~icons/lobe/meta"
import Microsoft from "~icons/lobe/microsoft"
import Minimax from "~icons/lobe/minimax"
import Mistral from "~icons/lobe/mistral"
import Nova from "~icons/lobe/nova"
import Nvidia from "~icons/lobe/nvidia"
import Openai from "~icons/lobe/openai"
import Qwen from "~icons/lobe/qwen"
import Rwkv from "~icons/lobe/rwkv"
import Sensenova from "~icons/lobe/sensenova"
import Spark from "~icons/lobe/spark"
import Stepfun from "~icons/lobe/stepfun"
import Typesafeai from "~icons/lobe/typesafeai"
import Wenxin from "~icons/lobe/wenxin"
import Xiaomimimo from "~icons/lobe/xiaomimimo"
import Yi from "~icons/lobe/yi"
import Zhipu from "~icons/lobe/zhipu"
import { Dynamic } from "@solidjs/web"
import type { JSX } from "@solidjs/web"
import { Cube, Scales } from "./icons.tsx"
import { nameTable } from "./store.ts"

type Glyph = (props: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element
const FAMILIES: [RegExp, Glyph][] = [
  [/claude/, Claude],
  [/gpt|chatgpt|^o[1-9]|\/o[1-9]|davinci|codex|^openai\//, Openai],
  [/gemini|gemma|^google\//, Gemini],
  [/deepseek/, Deepseek],
  [/qwen|qwq|qvq/, Qwen],
  [/llama|^meta\//, Meta],
  [/mistral|mixtral|codestral|magistral|ministral|pixtral/, Mistral],
  [/grok/, Grok],
  [/kimi|moonshot/, Kimi],
  [/glm|zhipu|z-ai|zai/, Zhipu],
  [/minimax/, Minimax],
  [/doubao|^bytedance/, Doubao],
  [/hunyuan|^tencent\//, Hunyuan],
  [/^yi-|\/yi-/, Yi],
  [/step-|stepfun/, Stepfun],
  [/baichuan/, Baichuan],
  [/command|^cohere\//, Cohere],
  [/iflytek|(^|\/)spark/, Spark], // iFlytek's own, not Meta's muse-spark or OpenAI's codex-spark
  [/ernie|wenxin/, Wenxin],
  [/nemotron/, Nvidia],
  [/phi-|^microsoft\//, Microsoft],
  [/internlm/, Internlm],
  [/sensechat/, Sensenova],
  [/mimo/, Xiaomimimo],
  [/nova/, Nova],
  [/rwkv/, Rwkv],
]
const familyGlyph = (id: string): Glyph => {
  const { known: m } = identify(nameTable().names, id)
  const s = (m ? `${m.owner}/${m.family}` : id).toLowerCase()
  return FAMILIES.find(([re]) => re.test(s))?.[1] ?? Cube
}
/** The glyph in its slot: decorative, the id beside it says the same. */
export const Family = (props: { id: string }) => (
  <span class="family" aria-hidden="true">
    <Dynamic component={familyGlyph(props.id)} />
  </span>
)

const DRIVER_GLYPHS: Record<Driver, Glyph> = {
  google: Gemini,
  openai: Openai,
  typesafe: Typesafeai,
}
/** A decision driver's brand glyph (LobeHub mono SVG), or Scales before a driver is configured. */
export const DecisionGlyph = (props: { driver: Driver | undefined }) => (
  <Dynamic component={props.driver ? DRIVER_GLYPHS[props.driver] : Scales} />
)
