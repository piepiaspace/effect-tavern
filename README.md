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

AI 角色扮演真正的核心是运行时逻辑，而不是一层浮在提示词魔咒上的花哨前端。传统酒馆生态在早期确实做过野生探索，却很快被正则补丁、大杂烩预设、脆弱的正文状态栏和随手堆砌的 slop 所淹没，早已积重难返。

Effect Tavern 刻意不兼容 SillyTavern。我们从一张白纸出发，回到古典提示词工程与确定性世界——由运行时独自消化工程复杂度，把创作的清晰、游玩的顺滑与表达的自由留给用户。

- **确定性世界，纯粹叙事。** 代码掌控回合流转、状态结算与剧情门控。正文只管写好故事，不再往小说里硬塞状态栏，也不靠正则脚本做手术。
- **独立的 Context Engine。** 卡片定义世界，写作包负责文风，人设代表玩家，提示词严格只分头尾两区；近期原文按固定步长（8,192 token）纯函数切窗，跨轮保持前缀缓存稳定，更早的情节由后台 `Dream` 沉淀为分支笔记并按需召回。
- **以 API 格式与端点为中心的 Provider 适配层。** 参考 `ai-sdk` 机制，原生统一 `anthropic`、`openai-compatible` 与 `gemini` 三种线缆格式；一套 Secret Vault 管理密钥，支持按阶段异构路由、按模型覆写能力与思考强度，以及基于分区与调用节奏的前缀缓存编译。
- **引入决策模型（Decision Model）。** 在叙事模型之外独立出结构化判断层，支持原生概率接口（Gemini Decisions / OpenAI Decisions / Typesafe Jev，零正文生成）与普通 LLM 模式，接管设定检索、小剧场触发、语义润色与剧本流转判断。
- **无损时间轴分支。** 每一轮都是不可变树上的节点。随时回溯、重抽、改写或分叉，世界状态、分支笔记与设定解锁在每条分支上严格同步。
- **一套运行时，随处运行。** 桌面与 Android 应用开箱即用，无需终端；命令行、Termux、无头自托管服务与独立 SDK 共享完全等价的底层引擎。

### 以 Effect 为灵魂

名字即架构。系统以 **Effect v4** 为底座，结合 **Solid 2.0**、**UI SDK**（`@ui-sdk`）、**Bun** 与极薄的 **MyGo** 原生宿主——每一处阶段接缝、状态迁移与流式边界都有类型约束与确定性保障，拒绝靠运气运转的拼贴代码。

---

## 快速上手

**1 · 安装。** 前往 **[最新发布](https://github.com/piepiaspace/effect-tavern/releases/latest)** 下载 macOS、Windows、Linux 或 Android 安装包；也可以直接安装 `tavern` 命令行：

```sh
# macOS、Linux、Android（Termux）
curl -fsSL https://github.com/piepiaspace/effect-tavern/releases/latest/download/install.sh | sh

# Windows（PowerShell）
irm https://github.com/piepiaspace/effect-tavern/releases/latest/download/install.ps1 | iex

# Homebrew
brew install piepiaspace/tavern/tavern

# Docker
docker run -d -p 127.0.0.1:7777:7777 -v tavern:/data ghcr.io/piepiaspace/effect-tavern
```

**2 · 启动并连接模型。** 打开应用（或运行 `tavern start`），在 **设置 → 模型提供商** 中配置端点与密钥。

**3 · 放入卡片，开始故事。** 新安装的书架默认为空。在 **设置 → 卡片** 中导入 `.yaml` / `.json` 文件、粘贴卡片链接，或订阅卡库即可开玩。

版本更新、数据位置、命令行管理（`tavern status` / `stop` / `update` / `doctor`）与故障排查详见 **[安装与运行](https://tavern.piepia.space/zh/start/)**。

---

## 制卡与创作

卡片采用声明式 YAML 或 JSON，清晰可读、易于版本管理，并支持零 Token 离线校验、提示词预览与场景测试（`tavern card init` / `check` / `view` / `test`）。同时提供旧卡展开参考（`tavern card unroll`）与内置的 **[制卡 Skill](skills/card-author/SKILL.md)**。详见 **[制卡流程](https://tavern.piepia.space/zh/cards/)**。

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
