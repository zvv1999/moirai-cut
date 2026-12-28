![Moirai Cut · 一组素材，三种剪法。12 秒相机广告时间线展示复刻、锁镜替换和新脚本重排。分镜为 AI 生成的示意画面。](docs/brand/assets/moirai-cut-variants.webp)

<div align="center">
  <p><strong>Moirai Cut</strong> 是本地优先的开源视频编辑器。人与 Agent 共用一条时间线，成片可继续在剪映精修。</p>
  <p>
    <a href="https://github.com/zvv1999/moirai-cut/releases/download/v0.12.2/Moirai-0.12.2-macOS-arm64-Skill-6.5.2.zip"><strong>下载 Mac 完整包 · Apple 芯片</strong></a>
    &nbsp; · &nbsp; <a href="#快速开始">安装与使用</a>
    &nbsp; · &nbsp; <a href="#coding-video-与局部编辑">Coding Video 与局部编辑</a>
    &nbsp; · &nbsp; <a href="#系统架构">系统架构</a>
    &nbsp; · &nbsp; <a href="#从源码启动">开发者指南</a>
  </p>
</div>

## 本次更新

[**v0.12.2 Public Preview**](https://github.com/zvv1999/moirai-cut/releases/tag/v0.12.2)　·　2026-12-27　·　[更新记录](CHANGELOG.md)　·　[与 v0.8.0 对比](https://github.com/zvv1999/moirai-cut/compare/v0.8.0...v0.12.2)

给 Agent **一个原片目录和一份剪映参考工程**，就能启动三种剪法。每版交付一条有声 MP4 和一份可编辑剪映草稿。已审核的分镜与提炼出的规则保存在素材库里，下次换商品或换脚本时可以分别复用。

| 想做什么 | Moirai 怎么剪 | 适合怎么改 |
| --- | --- | --- |
| **参考复刻** | 从参考主轨读出切点与镜长，用自有素材匹配每个镜位 | 保留原节奏，换成自己的商品和画面 |
| **局部裂变** | 默认锁定复刻版中已有的第 1、3、5 镜，替换其余镜头 | 固定开场与核心卖点，测试不同展示方式 |
| **品牌新脚本** | 按段落作用、时间占比和切速重写口播，重新选镜排时长 | 沿用同一风格，换 SKU、脚本或目标时长 |

### 从素材到成片

- **按 SKU 找镜头**　选定商品后，搜索「转动拨盘的特写」，可以回到对应的原片时间段，核对动作、景别、台词和商品依据。目录名不会自动当成商品身份。
- **复用素材理解**　本机保留预览和审核记录，原片可以留在移动硬盘。内容、取样区间和审核依据一致时，只补看缺失或变化的部分。
- **减少重复镜头和角标**　检查实际剪入区间内的相近画面、自带字幕、角标和片尾，优先选择干净镜头。可用素材不足时列出缺口，避免拿其他商品的镜头补位。
- **让口播讲清商品价值**　按使用场景写旁白，逐镜核对可见卖点。字幕按发声位置拆分，每屏最多 12 个字符。交付前逐镜检查声音，拦截超过 1.5 秒的连续静音。
- **保留精修空间**　在主时间线的「审片与编辑」里查看素材来源、修改参数、写批注和对比版本。剪映交付保留切点、变速、独立音轨和可编辑文字。

### Coding Video 与局部编辑

同一支片子，首剪时可以用参数编排画面，精修时可以只改一个元素。

> 第二镜推近到拨盘，转动时放大到 110%，结束时回到原构图。只把这一镜的标题提前 6 帧，其他标题和旁白保持原位。

- **按帧编排画面**　Agent 用 `moirai_material` 的 `visual.shots` 描述每个镜头。`points` 把原片的动作对准成片帧，`motion` 控制焦点、缩放与缓动。画面变速时，旁白可保持原速，字幕按实际发声时间高亮。
- **单独改一个元素**　在主时间线选中标题，打开「审片与编辑 → 参数」，调整出现时间、文案、位置、字号、颜色或不透明度。只保存当前对象，其他实例不变。选中音频或视频还可单独调音量。
- **让多个元素联动**　用「共享参数」统一一组标题的样式，或用「移动共享锚点」让标题和音效一起移位。保存前可查看影响范围。

**哪些还能改字？** 用 `textTracks` 生成的原生文字可以逐字改。`visualTrack` 把带原声的无字画面和透明字幕放在不同轨道，字幕可整层移动。要修改已合成到画面里的文字或动效，需回到原配方重新渲染。导出到剪映后，保留为文字轨的内容仍能直接改字。

<details>
<summary><strong>试一段 3 秒动效 · 只把第二项提前 6 帧</strong></summary>

接入 Moirai MCP 后，让 Agent 用下列参数调用 `moirai_component`。三项内容依次在第 0、30、60 帧出现。

```json
{
  "action": "render",
  "design": {
    "kind": "reveal", "lines": ["取景", "对焦", "按下快门"],
    "fps": 30, "frames": 90, "starts": [0, 30, 60]
  }
}
```

将 `starts` 改成 `[0, 24, 60]` 再渲染，「对焦」提前 0.2 秒，首尾两项的出现时间不变。组件参数和成片按版本保存，可用 `history` 查版本、`reuse` 取回原版。

</details>

## 系统架构

![Moirai 架构图。Agent 组织素材理解与规则提炼，两路输入在素材库汇合。主工程支持按帧编排和局部编辑，导出视频和剪映草稿，并回写用镜与规则版本。](docs/brand/assets/moirai-cut-architecture.svg)

**Agent 负责判断，Moirai 保存资产和工程。** `moirai-audible` 把看图、提炼规则、制作和复核串在一起。具备读图和本地命令权限的 Agent 都可以使用，支持子任务时可在同一会话并行看图。Skill 不要求指定模型，也不依赖系统 Vision。

### 工程、模板和规则分别保存

| 资产 | 保存什么 | 下次怎么用 |
| --- | --- | --- |
| 参考工程 | 可验证的轨道、镜头时长、字幕和声音位置 | 追溯某个切点或判断依据 |
| 剪辑模板 | 镜位、顺序、入出点和锁定关系 | 沿用原结构，按镜号局部换片 |
| 剪辑规则 | 段落作用、时间占比、切速、景别和声音偏好 | 脱离原工程，用新商品和新脚本重排 |

例如，你可以在对话中要求调整已保存的规则。

> 沿用上次的开场节奏，产品细节多留两秒，总长改成 20 秒。先展示哪些段落会变，确认后保存为新版，保留原规则。

每次制作会记录引用的规则版本和实际用镜。回到素材库，可以从工程查到某一镜用了哪段原片，也可以从分镜查看被哪些工程采用。

### 本机媒体引擎

以下能力由 Moirai 的素材库、制作工具和主时间线按需调用。默认的双输入混剪可以直接使用实拍素材和系统旁白。

| 能力 | 可以完成的操作 |
| --- | --- |
| 素材拆解与检索 | 探测音视频流、检测切点、逐帧取样，按动作、商品、景别和台词检索原片区间 |
| 素材加工与画幅 | 选轨、裁切、旋转、导出静帧，按主体区域检查横竖屏裁切，记录加工参数与来源版本 |
| 文字与动效组件 | 复用标题、价格、评论、排行、贴图和片尾样式，按参数渲染图层，预览哪些元素可继续编辑 |
| 声音与联动 | 根据词级时间对齐字幕和图层，替换口播时调整绑定元素，让动作音效跟随镜头、环境声保持独立 |
| 制作与恢复 | 检查素材缺口和授权，记录任务进度，短暂断连时有限重试。可按需配置补镜、配音和授权音色 |
| 交付与回查 | 核对画面、声音、字幕和媒体引用，登记交付快照。可对比草稿的轨道差异，按版本记录投放反馈 |

音色克隆需有明确授权和相应的本机模型。生成式补镜需另配服务并确认使用条件。两者都不会在默认流程中自动启用。

<details>
<summary><strong>查看模块分工与源码入口</strong></summary>

| 模块 | 负责的内容 | 实现入口 |
| --- | --- | --- |
| Agent 与 Skill | 同会话取证、创意、规则微调、按批次恢复 | [Skill](tools/moirai-engine/moirai-audible/SKILL.md) · [双输入流程](tools/moirai-engine/production_cold.py) |
| 素材库 | 原片、分镜、商品归属、审核与版本 | [管理界面](apps/web/src/footage/) · [素材服务](rust/crates/footage/src/service/understanding/) |
| 剪辑知识 | 读取工程、提炼规则、按新目标排镜 | [数据设计](docs/moirai-knowledge.md) · [规则计算](rust/crates/knowledge/src/) |
| 媒体处理 | 素材加工、图层合成与语音联动 | [素材加工](apps/mcp/src/material-operations.mjs) · [语音同步](apps/mcp/src/speech-sync.mjs) |
| 编排与局部编辑 | 按帧映射、镜头运动、分轨写入与元素调整 | [画面配方](apps/mcp/src/visual-track.mjs) · [动效组件](apps/mcp/src/timeline-results.mjs) · [分轨写入](apps/mcp/src/visual-binding.mjs) · [参数面板](apps/web/src/components/editor/studio/parameters.tsx) |
| 制作与审片 | 选镜、锁镜、主工程装配与人工精修 | [制作任务](rust/crates/footage/src/service/production/) · [工程装配](apps/web/src/app/api/production/route.ts) · [审片面板](apps/web/src/components/editor/studio/) |
| 导出 | 交付回读、媒体引用校验、草稿还原 | [交付校验](tools/moirai-engine/production_verify.py) · [剪映导入器](tools/moirai-engine/import_draft.swift) |

</details>

## 快速开始

[**下载 Mac 完整包（Apple 芯片，207 MiB）**](https://github.com/zvv1999/moirai-cut/releases/download/v0.12.2/Moirai-0.12.2-macOS-arm64-Skill-6.5.2.zip) · [中文安装说明](https://github.com/zvv1999/moirai-cut/releases/download/v0.12.2/INSTALL.zh-CN.md) · [仅下载 Skill](https://github.com/zvv1999/moirai-cut/releases/download/v0.12.2/moirai-audible.zip) · [SHA-256 校验表](https://github.com/zvv1999/moirai-cut/releases/download/v0.12.2/SHA256SUMS.txt)

完整包已含 **Moirai Cut 0.12.2、moirai-audible 6.5.2 和剪映导入器 2.0.2**。首次安装选完整包，已有配套应用时可单独下载 Skill。

完整包面向 **Apple 芯片 Mac**，最低构建目标为 macOS 14，实测系统为 macOS 26.7.3。
应用使用本地临时签名，未经 Apple 公证。请先核对下载来源和 SHA-256，首次打开提示见安装说明。

1. 解压完整包，在 Finder 按 `⇧⌘H`，将**整个 `Moirai` 文件夹**移到个人目录。升级时先退出旧版并备份安装目录和素材库。
2. 按包内 `00-安装与使用.html` 准备 Python 3.11+、配套的完整版 FFmpeg 和 ffprobe（推荐 9.0.2）、Google Chrome 和系统普通话发音人。在终端运行环境自检。

   ```sh
   python3 "$HOME/Moirai/check-install.py"
   ```

3. 双击 `~/Moirai/Moirai Cut.app`，从菜单栏打开[本机素材库](http://127.0.0.1:3048/footage)。
4. 在蝉妈妈Work 或其他能读图和执行本地命令的 Agent 中，**导入内层技能包** `~/Moirai/moirai-audible.zip`。用过同号预览版也请重新导入。允许 Agent 读取输入目录、访问本机服务并写入 `~/Movies/Moirai`。

### 素材与参考工程自动混剪

将原片和参考工程分开放置。Moirai 按路径引用原片，制作时请保持原片可访问。把下面两处路径换成实际路径，发给已导入 Skill 的 Agent。

```text
用 moirai-audible 自动混剪。
素材文件夹「/实际路径/我的原片」
参考工程「/实际路径/参考工程.zip」
只从工程时间线提炼规则，用我的原片输出三套有声 MP4 和对应的可编辑剪映草稿。
完成后列出交付路径和质检结果，素材不足时说明缺口。
```

**参考工程**需有明确主轨和至少两个镜头。可提供含可读 `draft_content.json` 或 `draft_info.json` 的草稿目录或 ZIP，保留引用媒体。
如果 JYPACK 的时间线不可读，请先用官方剪映打开并重新导出可读草稿。规则只从工程文件提取，复杂叠层、特效和转场可能需要手动调整。

使用云端模型前请确认素材权限。默认使用系统普通话旁白，不会克隆声音或复用参考音乐。

**成片和剪映草稿**保存在 `~/Movies/Moirai/batch-…/交付/`。先预览 MP4，再双击同名的 `.app` 还原草稿，工程 ZIP 需与它放在一起。
也可以打开 `Moirai 导入剪映.app` 选择工程 ZIP。二次编辑需另装剪映专业版，若停在首页，打开同名草稿即可调整画面、字幕和声音。

[选镜、字幕与交付说明](tools/moirai-engine/使用说明.md) · [Skill 使用流程](tools/moirai-engine/moirai-audible/SKILL.md) · [配置与对话微调](tools/moirai-engine/moirai-audible/配置.md) · [macOS 构建及核验](tools/moirai-engine/REPRODUCE.md)

## 在主时间线继续编辑

选中素材、字幕或一段时间范围，把它加入对话，让 Agent 调整节奏。你也可以直接拖动片段、调整关键帧、调色和混音，下一轮对话会从最新工程版本继续。

> 把选中的 21.3–29.0 秒压到 5 秒左右。保留动作起点和落点，其他片段保持不变。

[多种剪辑软件的工程导出](docs/project-interchange-export.md) · [画面和声音质检](docs/video-agent-quality.md) · [工程上下文与修改协议](docs/agent-smart-edit.md)

<details>
<summary><strong>编辑器预览与 Agent 协作方式</strong></summary>

![Moirai Cut shared human-agent timeline](docs/brand/assets/moirai-cut-launch-landscape.png)

浏览器与 Agent App 可以操作同一份工程。每轮先读最新版本，再写入并核验结果。

```mermaid
flowchart LR
  Human["创作者"] --> Editor["Moirai Cut 编辑器"]
  Editor -->|"素材 / 元素 / 时间段"| Context["工程上下文"]
  Context --> Chat["智能剪辑"]
  Chat <-->|"SSE + 可恢复 run"| Host["共享 Agent 宿主"]
  App["Codex / Claude App"] <-->|"同一 task + 事件通道"| Host
  Host --> MCP["Moirai Cut MCP"]
  MCP <-->|"revision + 原子操作"| Project["工程文件"]
  MCP --> Vision["场景识别 / 时间序列帧"]
  Vision --> Catalog["media-catalog.json"]
  Project --> Editor
```

</details>

## 从源码启动

以下步骤适用于开发和自托管。已安装 Mac 完整包的用户可跳过本节。应用版默认使用 `3048` 端口，源码开发服务默认使用 `3000` 端口。

### 环境要求

- [Bun](https://bun.sh/) 1.3.14+
- [FFmpeg](https://ffmpeg.org/) 与 FFprobe
- [Rust](https://rustup.rs/)（工具链由 `rust-toolchain.toml` 固定，素材库首次启动会编译）
- 推荐：已经登录的 Codex / ChatGPT 桌面 App、Codex CLI 或 Claude Code
- 可选：Docker 与 Docker Compose（数据库、Redis 和完整自托管模式）

### 本地启动

```bash
git clone https://github.com/zvv1999/moirai-cut.git
cd moirai-cut
bun run setup:local
```

首次运行会询问是否配置团队 NAS、是否配置素材识别 LLM 端点，二者均可跳过。
API Key 在终端隐藏输入，单独存放在用户目录，不会写入仓库。
该命令会安装依赖、创建本地工程目录、构建并启动 Rust 素材库服务、启动编辑器、执行环境诊断，并打开
[http://127.0.0.1:3000](http://127.0.0.1:3000)。重复运行会复用已有配置和进程；只体验
编辑器不需要 Docker。

素材库入口为 [http://127.0.0.1:3000/footage](http://127.0.0.1:3000/footage)。
NAS 同步默认关闭，启用后异步同步视频、标签和血缘数据。本地导入、审核、入库和编辑器引用不依赖 NAS。

**素材库工作台的自动识别**需要支持视频输入的 OpenAI-compatible Chat Completions 端点，
可在工作台选择模型。仅支持 Responses 的端点无法用于此功能。
通过 [`moirai-audible` 自动混剪](#素材与参考工程自动混剪)时，画面由当前 Agent 理解，可跳过这项端点配置。

之后调整配置运行 `bun run setup:footage`，再重启素材库服务。无人值守且明确跳过首次询问时
可用 `bun run setup:local --local`（保留已有配置）。缺少 FFmpeg 时可用 macOS 的
`brew install ffmpeg` 或 Debian/Ubuntu 的 `sudo apt install ffmpeg` 安装；Rust 使用 rustup 安装。
更多配置与故障排查见[素材库说明](rust/crates/footage/README.md)。可运行以下命令检查当前环境。

```bash
bun run agent:doctor
```

<details>
<summary><strong>编辑器里的 Agent、MCP 和自托管设置</strong></summary>

### 两种 Agent 使用方式

1. **在 Moirai Cut 中使用 Agent**：进入工程后打开“智能剪辑”，复用本机已有的 Codex 或
   Claude 登录；没有本地环境时可按设置向导配置 Provider。
2. **在 Agent App 中控制 Moirai Cut**：在设置页为 Codex 或 Claude 安装 Moirai Cut MCP，
   然后从 App 读取、分析和修改当前工程。

### CLI 与第三方端点

“智能剪辑 → 设置”可以分别配置 Codex CLI 和 Claude Code CLI，并在两类运行端点间切换：

- **本机账号**：复用 CLI 或桌面 App 已有登录，不需要在 Moirai Cut 中重新认证。
- **第三方端点**：填写 Base URL、模型 ID 和 API Key；Claude 还支持 Bearer Token。

Codex 第三方端点必须兼容 OpenAI Responses API；Claude 第三方端点必须兼容 Anthropic
Messages API。Moirai Cut 不修改用户的 `~/.codex/config.toml` 或 Claude 全局配置，而是为
浏览器会话按需注入独立运行配置。第三方 Codex 端点使用隔离的本地 app-server，因此不会
冒充或覆盖 Codex App 的官方账号会话；切回“本机账号”后继续使用原共享宿主。

端点元数据保存在 `~/.moirai-cut/agent-endpoints.json`；密钥单独保存在权限为 `0600` 的
`~/.moirai-cut/agent-credentials.json`。密钥不会返回浏览器、写入项目文件或出现在 CLI
命令行参数中。

### 一次调用完成可编辑首剪

打开左侧“智能剪辑”后，点击 **开始完整创作**。界面会调用项目内置的
`moirai-cut-create` Skill，依次完成素材与声音理解、共享时间线编排、结构与代表帧质检，
并导出本地 draft 审阅文件。Agent 的修改直接落在当前工程，仍可拖动、裁切、撤销和继续
对话。

也可以在 Codex / Claude 中直接说：

```text
使用 $moirai-cut-create，把当前素材完成一版 45 秒左右的可编辑首剪，保留现场声并导出审阅版。
```

Skill 源码与评测位于 [`.agents/skills/moirai-cut-create`](.agents/skills/moirai-cut-create/)。

### 一键升级字幕与 MG 动效

当字幕或章节动画“不带感”时，不需要手动组合字体、背景和关键帧参数。在智能剪辑的新对话页点击
**升级字幕与 MG 动效**，或直接说：

```text
使用 $moirai-cut-motion-design，根据当前画面和声音节奏重新设计字幕与 MG，并完成代表帧质检。
```

该 Skill 会读取当前选区、画面序列和声音事件，先建立文字层级，再把静态样式、入场、稳定态和
退场动作写回可编辑时间线。它默认根据工程选择克制电影、编辑网格或节奏动势，不批量套固定模板。
源码与评测位于
[`.agents/skills/moirai-cut-motion-design`](.agents/skills/moirai-cut-motion-design/)。

需要数据库、Redis 和服务端 Provider 时再运行：

```bash
BETTER_AUTH_SECRET="$(openssl rand -hex 32)" docker compose up -d
```

Docker 模式不会读取宿主机 Codex/Claude 登录。服务端智能剪辑需要单独配置 API
Provider；本机账号复用和 App MCP 推荐使用本地模式。

### 浏览器与 Codex App 共用会话

Moirai Cut 默认在 `ws://127.0.0.1:48721` 按需启动共享 app-server。首次使用或从旧宿主
迁移：

1. 正常退出 Codex / ChatGPT 桌面 App。
2. 在仓库根目录运行 `bun run codex:shared-app`。
3. 从 Moirai Cut 智能剪辑发送一条消息。
4. Codex App 会出现以工程名命名的同一任务，之后可从任一端继续。

不要同时启动第二个私有 app-server。自定义端口时，浏览器和桌面 App 必须使用同一个
WebSocket 地址。

### 推荐剪辑链路

1. 导入素材并建立基础轨道。
2. 在时间轴或素材库选择需要 Agent 理解的对象。
3. 点击“添加引用”，确认上下文后描述目标。
4. 简单确定性修改用“快速”，日常编辑用“均衡”，镜头判断和最终验收用“导演”。
5. 观察流式回复、工具调用和工程修改。
6. 在编辑器里播放和微调；下一轮会读取人工修改后的 revision。
7. 需要完整工作区能力时，在 Agent App 打开同名任务继续。

```text
把我选中的 21.3–29.0 秒压到 5 秒左右，保留人物动作起点和落点，不要改其他片段。

分析这三个素材的场景变化，为 30 秒竖屏短片挑选可用区间，先给方案再落工程。

保留我刚才手动调整的切点，把后半段节奏再收紧，并在落点前加 4 帧缓冲。
```

### 性能档位

| 档位         | 推理强度 | 画面识别 | 回写验证 | 适用场景                         |
| ------------ | -------- | -------- | -------- | -------------------------------- |
| 快速         | `low`    | 关闭     | 关闭     | 文案、重命名、确定性修改         |
| 均衡（默认） | `medium` | 关闭     | 基础     | 日常剪辑与 revision 确认         |
| 导演         | `xhigh`  | 自动     | 完整     | 镜头判断、节奏重排、多模态与质检 |

### 配置与兼容层

常用环境变量位于 [`apps/web/.env.example`](apps/web/.env.example)：

```bash
# 默认自动发现；仅自定义安装位置时填写
# CODEX_BIN=/absolute/path/to/codex
# CLAUDE_BIN=/absolute/path/to/claude

OPENCUT_CODEX_APP_SERVER_URL=ws://127.0.0.1:48721
OPENCUT_CODEX_WORKSPACE_ROOT=/absolute/path/to/chatcut
OPENCUT_PROJECTS_DIR=/absolute/path/to/opencut-projects
OPENCUT_CODEX_DESKTOP_SYNC=0
```

`OPENCUT_*`、`opencut://`、`.opencut`、`opencut-wasm` 和 MCP 注册名 `opencut` 是为
兼容上游工程、现有会话与协议保留的稳定标识，不是公开品牌。不要在没有迁移方案和向后
兼容测试的情况下重命名它们。新安装可使用 `MOIRAI_PROJECTS_DIR`，启动脚本仍会读取
过渡期的 `HOLOCUT_PROJECTS_DIR`、`ONECUT_PROJECTS_DIR` 与 `OpenCutProjects` 目录
以便迁移。

</details>

## 仓库结构

```text
apps/web/             Next.js 编辑器、智能剪辑 UI、API 与共享 app-server 客户端
apps/mcp/             Moirai Cut MCP：工程文件、媒体分析和实时编辑器原子能力
apps/desktop/         GPUI 原生桌面壳（开发中）
tools/moirai-engine/  macOS 应用启动器、自动混剪、Skill 与剪映导入器
rust/                 GPU 合成、效果、遮罩和 WASM 核心
docs/brand/           Logo、视觉规范与宣传物料
docs/                 使用、架构、隐私与 Agent 工作规范
```

进一步阅读：

- [智能剪辑双向工作流与 Agent 操作规范](docs/agent-smart-edit.md)
- [FCPXML 1.10 与剪映 / CapCut 工程互通](docs/interchange.md)
- [品牌资产与使用规范](docs/brand/README.md)
- [隐私与网络出站说明](docs/PRIVACY_AND_NETWORK.md)
- [系统要求、编解码与硬件限制](docs/SYSTEM_REQUIREMENTS.md)
- [治理规则](GOVERNANCE.md) 与 [发布手册](RELEASING.md)
- [版本变更与兼容迁移](CHANGELOG.md)

公开路线图和待办通过 [GitHub Issues](https://github.com/zvv1999/moirai-cut/issues)
维护。一次性验收报告、真实工程截图、SBOM 和依赖审计结果不进入源码树；可复现检查保留
在 GitHub Actions，发布证据随对应的 GitHub Release 提供。

## 开发与验证

```bash
bun install --frozen-lockfile
bun test
bun run test:mcp
bun run typecheck:web
bun run lint:web
NODE_ENV=production bun run build:web
bun audit
bun run release:check
```

提交前至少运行受影响模块测试、类型检查、ESLint、生产构建和依赖审计。请勿提交真实
素材、API Key、个人路径、项目缓存或本地 Agent 会话。

## 贡献与安全

Issue、文档、测试、性能优化和可复现的 Bug 修复都欢迎。开始大功能前请阅读
[贡献指南](.github/CONTRIBUTING.md) 并开 Issue 对齐设计边界。安全问题请按
[安全策略](.github/SECURITY.md) 私下报告；品牌使用边界见 [TRADEMARKS.md](TRADEMARKS.md)。

## 上游、商标与许可证

> Moirai Cut is an independent fork of
> [OpenCut Classic](https://github.com/opencut-app/opencut-classic). It uses an
> original name and visual identity and is not affiliated with or endorsed by
> the OpenCut project. See [NOTICE.md](NOTICE.md) for attribution.

Moirai Cut 延续 OpenCut Classic 的本地优先方向，并在 Agent 协作、时间轴、媒体理解和专业
编辑体验上持续迭代。代码采用 [MIT License](LICENSE)，原项目归属与第三方声明见
[NOTICE.md](NOTICE.md)。代码许可证不等同于商标许可；Moirai Cut 是当前开源项目名称，
不主张已取得注册商标，商业发行前仍应完成目标国家/地区的专业名称与商标核查。

Mac 完整包中的第三方组件各自适用随附许可。商业再分发或提供多租户托管前，请查看包内 `Licenses/Engine.txt` 等组件条款。
