// A model's family glyph, from its id: Deckled's pattern (apps/website/src/view/family-glyph.tsx, one owner table, mono
// at the secondary ink, no brand colour, a cube for the unknown), on LobeHub's mono SVGs (MIT, @lobehub/icons-static-svg,
// `~icons/lobe/<slug>` in vite.config.ts). Matched against `owner/family` when the name table (library.ts `nameTable`) knows
// the id ("meta/muse", "anthropic/claude-fable"), else against the whole id, so an owner prefix ("deepseek-ai/DeepSeek-V3")
// counts, else against the table's name: a tune with a family of its own still shows the base it names ("dolphin-mistral",
// "Llama 3.3 Euryale"). The first match wins. Only the slugs named here are read into the bundle.
import type { DecisionFormat } from "@effect-tavern/provider/src/decision.ts"
import { identify } from "@effect-tavern/provider/src/names.ts"
import Ai2 from "~icons/lobe/ai2"
import Ai21 from "~icons/lobe/ai21"
import Aionlabs from "~icons/lobe/aionlabs"
import Alephalpha from "~icons/lobe/alephalpha"
import Arcee from "~icons/lobe/arcee"
import Baai from "~icons/lobe/baai"
import Baichuan from "~icons/lobe/baichuan"
import Claude from "~icons/lobe/claude"
import Cloudflare from "~icons/lobe/cloudflare"
import Cohere from "~icons/lobe/cohere"
import Deepseek from "~icons/lobe/deepseek"
import Doubao from "~icons/lobe/doubao"
import Essentialai from "~icons/lobe/essentialai"
import Fireworks from "~icons/lobe/fireworks"
import Flux from "~icons/lobe/flux"
import Gemini from "~icons/lobe/gemini"
import Grok from "~icons/lobe/grok"
import Huawei from "~icons/lobe/huawei"
import Hunyuan from "~icons/lobe/hunyuan"
import Ibm from "~icons/lobe/ibm"
import Inception from "~icons/lobe/inception"
import Inference from "~icons/lobe/inference"
import Internlm from "~icons/lobe/internlm"
import Kimi from "~icons/lobe/kimi"
import Ling from "~icons/lobe/ling"
import Liquid from "~icons/lobe/liquid"
import Longcat from "~icons/lobe/longcat"
import Meta from "~icons/lobe/meta"
import Microsoft from "~icons/lobe/microsoft"
import Minimax from "~icons/lobe/minimax"
import Mistral from "~icons/lobe/mistral"
import Morph from "~icons/lobe/morph"
import Nousresearch from "~icons/lobe/nousresearch"
import Nova from "~icons/lobe/nova"
import Nvidia from "~icons/lobe/nvidia"
import Openai from "~icons/lobe/openai"
import Openrouter from "~icons/lobe/openrouter"
import Perceptron from "~icons/lobe/perceptron"
import Perplexity from "~icons/lobe/perplexity"
import Poolside from "~icons/lobe/poolside"
import Qwen from "~icons/lobe/qwen"
import Reflection from "~icons/lobe/reflection"
import Reka from "~icons/lobe/reka"
import Relace from "~icons/lobe/relace"
import Rwkv from "~icons/lobe/rwkv"
import Sakana from "~icons/lobe/sakana"
import Sensenova from "~icons/lobe/sensenova"
import Spark from "~icons/lobe/spark"
import Stepfun from "~icons/lobe/stepfun"
import Typesafeai from "~icons/lobe/typesafeai"
import Upstage from "~icons/lobe/upstage"
import Wenxin from "~icons/lobe/wenxin"
import Xiaomimimo from "~icons/lobe/xiaomimimo"
import Yi from "~icons/lobe/yi"
import Zhipu from "~icons/lobe/zhipu"
import { Dynamic } from "@solidjs/web"
import type { JSX } from "@solidjs/web"
import { Cube, Scales } from "./icons.tsx"
import { nameTable } from "./library.ts"

type Glyph = (props: JSX.SvgSVGAttributes<SVGSVGElement>) => JSX.Element
const FAMILIES: [RegExp, Glyph][] = [
  // makers that name the base model they tuned, so before it ("hermes-3-llama", "aion-rp-llama", "llama-3.1-sonar")
  [/nousresearch|hermes/, Nousresearch],
  [/(^|\/)aion-/, Aionlabs],
  [/sonar|^perplexity\//, Perplexity],
  [/claude/, Claude],
  [/(^|[^a-z])(chat)?gpt|^o[1-9]|\/o[1-9]|davinci|codex|^openai\//, Openai],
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
  [/ernie|wenxin|^baidu\//, Wenxin],
  [/nemotron|^nvidia\//, Nvidia],
  [/phi-|^microsoft\//, Microsoft],
  [/internlm/, Internlm],
  [/sensechat/, Sensenova],
  [/mimo/, Xiaomimimo],
  [/nova|^amazon\//, Nova],
  [/rwkv/, Rwkv],
  [/jamba|^ai21\//, Ai21],
  [/granite|^ibm/, Ibm],
  [/(^|\/)lfm|^liquid/, Liquid],
  [/(^|\/)solar|^upstage\//, Upstage],
  [/(^|\/)(ling|ring)-|^inclusionai\//, Ling],
  [/longcat/, Longcat],
  [/(^|\/)trinity|^arcee/, Arcee],
  [/(^|\/)reka/, Reka],
  [/sakana|(^|\/)fugu/, Sakana],
  [/(^|\/)mercury|^inception\//, Inception],
  [/(^|\/)laguna|^poolside\//, Poolside],
  [/pangu|^huawei\//, Huawei],
  [/olmo|^allenai\//, Ai2],
  [/(^|\/)bge-|^baai\//, Baai],
  [/(^|\/)flux|^black-forest-labs\//, Flux],
  [/^aleph-?alpha\//, Alephalpha],
  [/^reflection\//, Reflection],
  [/perceptron/, Perceptron],
  [/(^|\/)morph/, Morph],
  [/(^|\/)relace/, Relace],
  [/(^|\/)rnj-|^essentialai\//, Essentialai],
  [/schematron|^inference-net\//, Inference],
  [/^fireworks\//, Fireworks],
  [/^@?cf\/|^cloudflare\//, Cloudflare],
]
const familyGlyph = (id: string): Glyph => {
  const { known: m } = identify(nameTable().names, id)
  const glyph = (s: string) => FAMILIES.find(([re]) => re.test(s.toLowerCase()))?.[1]
  return (m && glyph(`${m.owner}/${m.family}`)) ?? glyph(id) ?? (m && glyph(m.name)) ?? Cube
}
/** The glyph in its slot: decorative, the id beside it says the same. */
export const Family = (props: { id: string }) => (
  <span class="family" aria-hidden="true">
    <Dynamic component={familyGlyph(props.id)} />
  </span>
)

const FORMAT_GLYPHS: Record<DecisionFormat, Glyph> = {
  openrouter: Openrouter,
  systemone: Typesafeai,
  google: Gemini,
  openai: Openai,
}
/** A decision protocol's glyph (LobeHub mono SVG), or Scales before a decision provider is active. */
export const DecisionGlyph = (props: { format: DecisionFormat | undefined }) => (
  <Dynamic component={props.format ? FORMAT_GLYPHS[props.format] : Scales} />
)
