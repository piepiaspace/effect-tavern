<div align="center">

<br />

<a href="https://tavern.piepia.space/zh/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="packages/client/public/brand/lockup-dark.svg" />
    <img src="packages/client/public/brand/lockup.svg" width="320" alt="Effect Tavern" />
  </picture>
</a>

### 声明式卡片，确定性世界。

面向 AI 角色扮演与交互叙事的新一代应用与全栈宿主。<br />
代码掌管流程与状态，模型专注判断、叙事与提取。

**[下载应用](https://github.com/piepiaspace/effect-tavern/releases/latest)** &nbsp;·&nbsp; **[文档站](https://tavern.piepia.space/zh/)** &nbsp;·&nbsp; **[核心概念](https://tavern.piepia.space/zh/start/concepts/)** &nbsp;·&nbsp; **简体中文** · [English](README.en.md)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/home-zh-dark.webp" />
  <img src=".github/assets/home-zh-light.webp" width="900" alt="Effect Tavern 主页" />
</picture>

</div>

---

## 从零构建

AI 角色扮演与交互叙事的核心是运行时逻辑。我们从一张白纸出发，回到古典提示词工程与确定性世界，重新构建这套全栈运行时——代码负责规则、状态与上下文边界，模型专注判断与虚构，把创作与游玩的决定权留给人。

有些作品只需要一个人物和一段开场，有些作品需要严密的状态、逐层揭开的秘密，或一整套规则与自定义界面。Effect Tavern 给这两种创作同样充分、干净的表达空间。

- **确定性世界，纯粹叙事。** 代码掌控回合流转、状态结算与剧情门控。正文只管写好故事，不必在小说里混入状态栏，也不靠正则脚本做手术。
- **独立的 Context Engine。** 卡片定义世界，写作包负责文风，人设代表玩家，提示词严格只分头尾两区；近期原文按固定步长纯函数切窗，跨轮保持前缀缓存稳定；退出窗口的前情由后台 `Dream` 沉淀为时间线编年史（`Chronicle`）与可按需召回的分支笔记。
- **以 API 格式与端点为中心的 Provider 适配层。** 参考 `ai-sdk` 机制，原生统一 `anthropic`、`openai-compatible` 与 `gemini` 三种线缆格式；一套 Secret Vault 管理密钥，支持按阶段异构路由、按模型覆写能力与思考强度，以及基于分区与调用节奏的前缀缓存编译。
- **引入决策模型（Decision Model）。** 在叙事模型之外独立出结构化判断层，直连原生概率接口（OpenRouter / System One（Clef、Jev）/ Gemini / OpenAI Decisions，零正文生成），接管设定检索、小剧场触发、语义润色与剧本流转判断。
- **无损时间轴分支。** 每一轮都是不可变树上的节点。随时回溯、重抽、改写或分叉，世界状态、分支笔记与设定解锁在每条分支上严格同步。
- **一套运行时，随处运行。** 桌面与 Android 应用开箱即用，无需终端；命令行、Termux、无头自托管服务与独立 SDK 共享完全等价的底层引擎。

---

## 架构

模型会即兴，世界不能。整套架构围绕这条分界展开：代码从头到尾走完一轮，模型只在约定的位置被请进来，带着只读的上下文出发，交回经过校验的结果。

<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/architecture-zh-dark.webp" />
  <img src=".github/assets/architecture-zh-light.webp" width="900" alt="架构剖面图：地面是一条不断的粗线，代表代码走完一轮；地上五扇拱门 lookup、narrate、polish、record、theater 是模型即兴的地方；地下的根系是分支，一条深色主路径通向当前节点" />
</picture>
</div>

- **先定计划，再问模型。** 每轮开始时，指令、剧本节点与卡片的设置合成一份 `FrozenPlan`，中途不再改变。掷骰与动作结果也先存盘，模型调用失败后可以在原处重试，不必重掷。
- **怎么执行，与交付什么无关。** 每个阶段都可以选 `direct`（一次请求）或 `agent`（带工具的循环）。两种方式经过同一套校验，交出同一种结果；中间的推理与工具调用只留在诊断记录里，不进入故事。
- **只存发生过的事。** 节点记录这一轮带来的变化，不存世界快照。状态、设定解锁、笔记与近期原文都从根节点沿当前分支算出，所以换一条分支，就换了一个完整的世界。
- **记忆不是规则。** 原文逐字保留，笔记可以反复修订，规则只写在 `state` 与 `logic` 里。笔记能提醒叙事者谁许过什么诺，但不能替卡片打开一扇门。

设计细节见工程手册（英文）：[回合管线](docs/handbook/runtime.md) · [Context Engine](docs/handbook/context-engine.md) · [日志树与存储](docs/handbook/storage.md) · [模型与 Provider](docs/handbook/models-and-hats.md)

### 以 Effect 为灵魂

名字即架构。系统以 **Effect v4** 为底座，结合 **Solid 2.0**、**UI SDK**（`@ui-sdk`）、**Bun** 与极薄的 **MyGo** 原生宿主——每一处阶段接缝、失败恢复、状态迁移与流式生命周期都由类型与确定性边界托底。

---

## 快速上手

**1 · 安装。** 前往 **[最新发布](https://github.com/piepiaspace/effect-tavern/releases/latest)** 下载 macOS、Windows、Linux 或 Android 安装包；也可以直接安装 `tavern` 命令行：

```sh
# macOS、Linux、Android（Termux）
curl -fsSL https://tavern.piepia.space/install.sh | sh

# Windows（PowerShell）
irm https://tavern.piepia.space/install.ps1 | iex

# Homebrew
brew install piepiaspace/tavern/tavern

# Docker
docker run -d -p 127.0.0.1:7777:7777 -v tavern:/data ghcr.io/piepiaspace/effect-tavern
```

**2 · 启动并连接模型。** 打开应用（或运行 `tavern start`），在 **设置 → 模型服务** 中添加服务商与密钥，再到 **设置 → Agent** 批量填入各角色任务的模型。

**3 · 放入卡片，开始故事。** 新安装的书架默认为空——你可以**导入** `.yaml` / `.json` / `.zip` 卡片或订阅卡库，也可以直接在 **制卡工坊** 新建一张卡开玩，或在首页直接开始自由对话。

版本更新、数据位置、命令行管理（`tavern status` / `stop` / `update` / `doctor`）与故障排查详见 **[安装与运行](https://tavern.piepia.space/zh/start/)**。

---

## 制卡与创作

卡片采用独立的声明式 YAML 或 JSON 格式，清晰可读、易于版本管理，并支持零 Token 离线校验、提示词预览与场景测试（`tavern card init` / `check` / `view` / `test`）。如果你已有 SillyTavern V2/V3 卡片，可以用 `tavern card unroll` 按装配顺序展开原文后按需重制；也提供内置的 **[制卡 Skill](skills/card-author/SKILL.md)**。详见 **[制作卡片](https://tavern.piepia.space/zh/cards/)**。

---

## 作为库与能力接入

回合管线里的每一项能力（`polish`、`prompt`、`world`、`context`、`narrate`、`record`）与完整的分支 `story` 会话都可以脱离宿主应用单独借用：通过 [`@effect-tavern/sdk`](packages/sdk/README.md)（提供 Promise 与 Effect 两套接口，可在浏览器或自有进程直连模型，也可委托给运行中的 `tavern` 服务）、`POST /api/capabilities/*` HTTP 接口，或 `tavern capability <name>` 命令行调用。详见 **[SDK](https://tavern.piepia.space/zh/reference/sdk/)** 与 **[能力](https://tavern.piepia.space/zh/reference/capabilities/)**。

---

## 本地开发

需要 **Bun** `>= 1.5.0` 与 **Vite+**（`vp`）。

```sh
vp install
bun --bun vp run dev    # 全栈开发服务（加 MODEL=fake 可零 Token 运行）
vp run verify           # 代码检查、类型检查与全量测试
```

- **[文档站](https://tavern.piepia.space/zh/)** — 中英双语完整文档（提供 `/llms.txt` 与 `.md` 镜像）
- **[AGENTS.md](AGENTS.md)** — 工程原则、仓库结构与开发规范
- **[GLOSSARY.md](GLOSSARY.md)** — 对齐代码标识符的领域术语表

---

## 许可协议

本项目主体采用 **[AGPL-3.0-only](LICENSE)** 许可；独立库 [`@effect-tavern/sdk`](packages/sdk/README.md) 采用 **[MPL-2.0](packages/sdk/LICENSE)** 许可。
