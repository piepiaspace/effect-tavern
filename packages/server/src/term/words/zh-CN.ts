// The terminal's words for every failure, the source (Chinese). en.ts says the same under the same codes. Next steps
// name the client's own places by its own words (client src/locales/zh-CN.ts: 设置, 模型服务, Agent, 卡片,
// API 地址, API 密钥, 网络代理, 上下文上限), and the agents and their work by the names its Agent page gives them.
import { BUNDLE_UPLOAD_BYTES, CARD_BYTES } from "@effect-tavern/runtime/src/library.ts"
import { gateLines, mb, said, type Facts, type Table, type Words } from "../codes.ts"

const PROVIDERS = "「设置」的「模型服务」"
const AGENTS = "「设置」的「Agent」"
const ROLES: Record<string, string> = {
  "builtin:narrator": "主笔",
  "builtin:worldkeeper": "世界书记",
  "builtin:author": "创作搭档",
  "builtin:sweep": "杂务",
}
const WORKS: Record<string, string> = {
  narrate: "叙事",
  polish: "润色",
  lookup: "检索",
  record: "结算",
  dreamPick: "选取笔记",
  dream: "整理笔记",
  product: "小剧场",
  chat: "对话",
  compile: "编译卡片",
  sort: "归类段落",
  review: "审阅卡片",
  title: "命名对话",
  motifs: "意象检测",
}
const channelName = (c?: string) => (c === "docker" ? "Docker" : "Homebrew")
const channelNext = (c?: string) =>
  c === "docker"
    ? "拉取新镜像（docker pull ghcr.io/piepiaspace/effect-tavern），再重建容器；故事库在卷里，不受影响。"
    : "输入 brew upgrade tavern。"
const url =
  (why: string): ((f: Facts) => Words) =>
  () => ({
    what: "服务商的 API 地址不对",
    why,
    next: `到${PROVIDERS}里改正 API 地址。`,
  })

export const zh: Table = {
  "provider-missing": () => ({ what: "选中的服务商已经不在了", next: `到${AGENTS}里重新选一个模型。` }),
  "provider-disabled": () => ({
    what: "选中的服务商已停用",
    next: `到${PROVIDERS}里启用它；或到${AGENTS}里换一个。`,
  }),
  "provider-no-model": () => ({ what: "服务商里没有选中的模型", next: `到${AGENTS}里重新选一个模型。` }),
  "provider-no-endpoint": () => ({ what: "服务商还没有填 API 地址", next: `到${PROVIDERS}里填上 API 地址。` }),
  "provider-no-key": () => ({ what: "服务商还没有填密钥", next: `到${PROVIDERS}里填上 API 密钥。` }),
  "url-empty": url("地址是空的。"),
  "url-invalid": url("这不是完整的网址。"),
  "url-scheme": url("地址只支持 http 或 https。"),
  "url-credentials": url("地址里不能带账号密码。"),
  "url-fragment": url("地址里不能带 #。"),
  "url-query": url("地址里不能带查询参数。"),
  "url-operation": url("这是完整端点，须开启精确前缀。"),
  "url-origin": url("默认路径只接受裸域名。"),
  // the server's own
  "no-model": ({ agent, work }) =>
    agent && work
      ? {
          what: `${ROLES[agent] ?? agent}的「${WORKS[work] ?? work}」还没有选模型`,
          next: `到${AGENTS}里给它选一个模型。`,
        }
      : { what: "还没有选模型", next: "先选一个模型，再发送。" },
  busy: () => ({ what: "这个故事还在写上一轮", next: "等它写完，或先停止，再发送。" }),
  "stale-revision": () => ({
    what: "这个故事在你决定之后已经变了",
    why: "另一个窗口、命令行或视图先写了它。",
    next: "重新读一遍故事，再发送。",
  }),
  "protocol-conflict": (f) => ({
    what: "这个模型接不了按现在设置发出的请求",
    why: f.message,
    next: `到${AGENTS}里换一个支持所需功能的模型，或检查模板和采样设置。`,
  }),
  "port-in-use": (f) => ({
    what: f.port ? `端口 ${f.port} 已被占用` : "端口已被占用",
    why: "可能是别的程序，或另一个数据目录的酒馆。",
    next: f.port ? `换个端口启动：tavern start --port ${f.port + 1}` : "加上 --port 换个端口，再启动。",
  }),
  "library-held": (f) => ({
    what: "数据目录正被另一个酒馆使用",
    ...(f.pid !== undefined && { why: `进程 ${f.pid} 已经打开了它。` }),
    next: "用已经在运行的那个；或先关掉它，再启动。",
  }),
  "library-newer": () => ({
    what: "数据来自更新版本的酒馆",
    why: "它被更新的版本打开过，这个版本读不了。",
    next: "输入 tavern update 更新到最新版本，再启动。",
    kept: "数据没有被改动。",
  }),
  "library-older": (f) => ({
    what: "数据来自过旧的 0.x 版本酒馆",
    why: "1.0 起仅直接承接 v0.35.0 及之后的数据格式，不再内置更早期的迁移。",
    next: f.file
      ? `想保留旧数据，请先用 v0.35.0 打开一次自动升级再换回当前版本；否则移走或删除 ${f.file} 后重启。`
      : "想保留旧数据，请先用 v0.35.0 打开一次自动升级再换回当前版本；否则移走或删除 tavern.db 后重启。",
    kept: "数据没有被改动。",
  }),
  "host-unreachable": () => ({
    what: "连不上酒馆",
    why: "那个地址上没有酒馆在回应：它没在运行，或地址写错了。",
    next: "先启动酒馆，再试一次；用 --server 时，检查它的地址。",
  }),
  "host-silent": (f) => ({
    what: "找不到正在运行的酒馆的地址",
    why: `进程 ${f.pid ?? "?"} 打开了数据目录，却没有报出地址：它可能还在启动，或是旧版本。`,
    next: "等几秒再试；旧版本就加上 --server 和它的地址。",
  }),
  "host-not-scripted": () => ({
    what: "正在运行的酒馆用的是真实模型",
    why: "设了 MODEL=fake，可那个酒馆的回合会花费 token。",
    next: "去掉 MODEL=fake 再运行；或用 MODEL=fake 重新启动那个酒馆。",
  }),
  "host-refused": (f) => {
    const host = f.host ?? "这个名称"
    return {
      what: `酒馆不接受用 ${host} 访问`,
      why: "IP 地址和 localhost 可以直接访问；别的名称可能被某个网页或同一网络里的人指向这台机器，要由你列出才算数。",
      next: `如果 ${host} 是你自己的，这样启动酒馆：TAVERN_HOSTS=${f.host ?? "<名称>"} tavern start（多个名称用逗号隔开）。`,
    }
  },
  "not-found": () => ({ what: "找不到请求的项目", next: "确认项目仍然存在后再试。" }),
  "no-card": () => ({
    what: "没有这张卡片",
    next: "到「设置」的「卡片」里查看已安装的卡片。若要继续旧故事，请重新导入相同 ID 的卡片。",
  }),
  "card-exists": () => ({
    what: "同 id 的卡片已安装",
    next: "要覆盖就选择替换；不想覆盖，就先改卡片的 id。",
  }),
  "card-invalid": (f) => {
    const lines = gateLines(f.message)
    const card = f.card ?? "卡片"
    return {
      what: lines.length ? `${card} 没有上架：卡片里有 ${lines.length} 处要先改` : "不是可用的卡片",
      lines,
      ...(!lines.length && { why: "卡片没有通过检查。" }),
      next: f.file ? `改好后再运行一次；逐条说明：tavern card check ${f.file}` : "按上面几行改好卡片文件，再导入。",
      kept: f.card ? `书架上原来的 ${f.card} 没有被改动。` : "书架上的卡片没有被改动。",
    }
  },
  "pack-invalid": (f) => {
    const lines = gateLines(f.message)
    return {
      what: lines.length ? `写作包没有安装：里面有 ${lines.length} 处要先改` : "不是可用的写作包",
      lines,
      ...(!lines.length && { why: "写作包没有通过检查。" }),
      next: f.file ? `改好后再运行一次；逐条说明：tavern pack check ${f.file}` : "按上面几行改好写作包文件，再安装。",
      kept: "库里原来的写作包没有被改动。",
    }
  },
  "asset-changed": () => ({ what: "设置在别处被改过了", next: "重新读取设置，再改一次。" }),
  "card-changed": () => ({ what: "卡片在别处被改过了", next: "重新读取卡片，再改一次。" }),
  "media-missing": () => ({
    what: "卡片自带的媒体文件已从本地池中缺失",
    next: "请从原文件夹或 .zip 重新安装这张卡片。",
  }),
  "no-depot": () => ({ what: "没有这个卡库", next: "到「设置」的「卡片」里看看已添加的卡库。" }),
  "depot-unreadable": () => ({
    what: "读不到这个卡库",
    why: "地址可能不对，或网络不通。",
    next: "核对卡库的地址和网络，再试一次。",
  }),
  "depot-is-card": () => ({ what: "这是一张卡片，不是卡库", next: "用「导入卡片」从链接导入它。" }),
  "link-unreadable": () => ({
    what: "读不到这个链接",
    why: "链接可能不对、不是 https，或网络不通。",
    next: "核对链接，再试一次。",
  }),
  "too-large": () => ({
    what: "文件太大",
    why: `卡片文件最多 ${CARD_BYTES / 1024 / 1024} MB，连同它自带的文件最多 ${BUNDLE_UPLOAD_BYTES / 1024 / 1024} MB。`,
    next: "换一个小一些的文件。",
  }),
  // the command's own
  "no-file": () => ({
    what: "找不到这个文件",
    why: "文件名或所在的目录可能写错了。",
    next: "核对文件名和目录，再运行一次。",
  }),
  "file-unreadable": (f) => ({
    what: "这个文件读不出来",
    lines: said(f),
    why: "它不是酒馆的导出、日志或故事库，或者已经损坏。",
    next: "核对是不是这个文件；是的话，请对方重新导出一份。",
  }),
  "not-in-file": (f) => ({
    what: "文件里没有要找的内容",
    lines: said(f),
    next: "先运行 tavern inspect <文件>，看看里面有什么。",
  }),
  "inspect-usage": (f) => ({
    what: "这条命令还不完整，或者写错了",
    lines: said(f),
    next: "用法：tavern inspect --help",
  }),
  "stop-timeout": (f) => ({
    what: "酒馆没有按时停下",
    why: "它还在收尾，或者卡住了。",
    next: `回到它的窗口按 Ctrl+C；还停不下，就输入 kill -9 ${f.pid ?? "<进程号>"}`,
  }),
  "stop-dev": () => ({
    what: "这是开发服务，tavern stop 不停止它",
    why: "它是 vp dev 里的酒馆，由启动它的终端管。",
    next: "到运行 vp dev 的终端按 Ctrl+C。",
  }),
  "release-unreachable": () => ({
    what: "连不上发布页，没法检查更新",
    why: "没有联网，或当前网络打不开 github.com。",
    next: "换个网络，再输入 tavern update；也可以用 TAVERN_MIRROR 指定镜像。",
    kept: "现在的版本不受影响，照常能用。",
  }),
  "download-failed": () => ({
    what: "新版本没有下载下来",
    why: "网络断了，或下载到的文件不完整。",
    next: "换个网络，再输入 tavern update。",
    kept: "旧版本还在，没有被改动。",
  }),
  "no-space": (f) => ({
    what: "存储空间不够，更新没有开始",
    why: f.need !== undefined && f.free !== undefined ? `需要约 ${mb(f.need)}，只剩 ${mb(f.free)}。` : "放不下新版本。",
    next: "清理一些空间，再输入 tavern update。",
    kept: "旧版本还在，没有被改动。",
  }),
  "unsupported-device": (f) => ({
    what: "这个程序不知道该更新成哪个文件",
    why: `它是自己编译的，不是发布版${f.platform ? `（${f.platform}）` : ""}。`,
    next: "重新编译它，或用安装脚本装上发布版。",
    kept: "现在的版本不受影响，照常能用。",
  }),
  "update-verification-failed": () => ({
    what: "新版本校验没有通过",
    why: "签名无效、缺少校验文件，或下载的文件被改动。",
    next: "检查网络或镜像来源，再输入 tavern update。",
    kept: "旧版本还在，没有被改动。",
  }),
  "update-bad-binary": () => ({
    what: "下载的新版本运行不起来",
    why: "文件可能不完整，或不是这台设备用的。",
    next: "过一会儿再输入 tavern update；还不行，就把这几行发给帮你的人。",
    kept: "旧版本还在，没有被改动。",
  }),
  "update-not-replaced": () => ({
    what: "没能换上新版本",
    why: "程序所在的目录写不进去。",
    next: "确认这个目录可以写入，再输入 tavern update。",
    kept: "旧版本还在，没有被改动。",
  }),
  "update-by-channel": (f) => ({
    what: `这个 tavern 由 ${channelName(f.channel)} 管理`,
    why: "它不绕过包管理器替换自己。",
    next: channelNext(f.channel),
    kept: "现在的版本不受影响，照常能用。",
  }),
  "update-from-source": () => ({
    what: "从源码运行时不能自己更新",
    why: "tavern update 只更新装好的程序。",
    next: "用 git pull 更新源码。",
  }),
  "update-needs-yes": () => ({
    what: "没有确认，更新没有开始",
    why: "这里没有终端可以问你。",
    next: "确定要更新，就输入 tavern update --yes",
  }),
}
