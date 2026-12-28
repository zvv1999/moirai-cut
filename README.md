![Moirai Cut · 从素材库到可编辑工程。左侧选中拨盘特写，右侧用代码设置 90 帧的推近，下方显示它在主时间线上的位置。相机分镜为 AI 生成的示意画面。](docs/brand/assets/moirai-cut-library.webp)

<div align="center">
  <p><strong>Moirai Cut</strong> 是本地优先的开源视频编辑器。你和 Agent 从同一个素材库选镜，在同一条时间线上完成剪辑。</p>
  <p>
    <a href="https://github.com/zvv1999/moirai-cut/releases/download/v0.13.0/Moirai-0.13.0-macOS-arm64-Skill-6.6.0.zip"><strong>下载 Mac 版 · Apple 芯片</strong></a>
    &nbsp; · &nbsp; <a href="#快速开始">快速开始</a>
    &nbsp; · &nbsp; <a href="#智能素材拆解">拆解</a>
    &nbsp; · &nbsp; <a href="#多模态素材库">素材库</a>
    &nbsp; · &nbsp; <a href="#剪辑知识库">剪辑知识</a>
    &nbsp; · &nbsp; <a href="#coding-video-与局部编辑">Coding Video</a>
    &nbsp; · &nbsp; <a href="#可编辑视频工程">可编辑工程</a>
    &nbsp; · &nbsp; <a href="#系统架构">架构与源码</a>
  </p>
</div>

[**v0.13.0 Public Preview**](https://github.com/zvv1999/moirai-cut/releases/tag/v0.13.0)　·　2026-12-28　·　[更新记录](CHANGELOG.md)　·　[与 v0.12.2 对比](https://github.com/zvv1999/moirai-cut/compare/v0.12.2...v0.13.0)

**本次更新**　用 Skill 整理过的素材，可以直接在素材库里按动作和景别查找。换一份参考工程继续混剪，已有的画面理解会自动复用。

## 智能素材拆解

> 从这段相机素材里找一段至少 3 秒的拨盘特写。告诉我在原片的哪个位置，为什么选它。

![8 秒相机素材的切点位于第 2 秒和第 6 秒。检索拨盘特写命中中间 4 秒，四个取样时刻可见金属滚花和红色按钮。](docs/brand/assets/moirai-cut-breakdown.webp)

[下载 8 秒示例原片](docs/brand/assets/moirai-camera.mp4)　·　AI 生成的静态分镜，无声。图中切点和取样时刻来自本次本机测试。

Moirai 在第 **2 秒**和第 **6 秒**检测到切点。第 2 镜有 4 秒，四帧都能看清滚花和红色按钮。用「拨盘特写」加时长条件检索，就能直接定位到这段。要剪 3 秒，可以在这里另定入出点，原片和已存的 4 秒分镜保持不变。

拆解时先探测画幅、帧率和音视频流，再按切点生成带原片时间的画面证据。已有转写会按区间关联台词。Agent 对照每镜的四帧记录主体、动作、场景、景别和可见文字，分别写下用途、替换条件与不能从画面推断的结论。

## 多模态素材库

**同一条分镜，三处都能用。** 在素材库里整理，交给 Skill 查找，或给出参考工程直接开剪。换一份脚本，已有的画面理解仍然有效。换了商品归属、可用区间或审核版本，Moirai 会核对变化的部分。

打开本机素材库，在「分镜」里选定商品，再搜动作、景别或台词。打开结果就能回看原片对应的时间段，核对商品依据，调整可用范围。下次换脚本，已经核对过的镜头仍可直接检索。

| 素材库 | 你可以做什么 | 下次能复用什么 |
| --- | --- | --- |
| **原片** | 按原路径引用外置盘文件，查看本机预览、切点和画面证据 | 按内容、取样区间和分析方法的版本复用结果，只补看缺失或变化的部分 |
| **分镜** | 区分完整动作和可剪区间，拆分或合并片段，把相似动作归组 | 已确认的 SKU、业务标签、入出点、前后余量和已发布版本 |
| **创作资产** | 从参考工程提炼剪辑规则，管理镜位模板、字幕样式与动效组件 | 换商品、换脚本或改时长时，分别指定要沿用的版本 |
| **工程追溯** | 在「工程与反馈」查成片用过的镜头和规则，或从分镜反查引用工程 | 每次交付时的工程版本，以及按渠道和时间窗记录的反馈 |

**商品归属和画面描述分开保存。**「拨盘特写」说明画面里有什么。具体属于哪款相机，要核对商品证据。目录名只用来辅助归类。自动识别会保存候选标签，保留你已经确认的结果。正式制作从已发布的分镜版本选材，弱相关结果只供查找线索。

<details>
<summary><strong>用代码查找同一批镜头 · moirai_catalog</strong></summary>

在 Mac 上启动 Moirai 后，运行下面两条只读命令。第一条返回当前库的 `libraryId` 和商品列表，第二条列出可用的查询参数。

```sh
"$HOME/Moirai/moirai" moirai_library '{}'
"$HOME/Moirai/moirai" moirai_catalog --schema
```

把下方的 `LIB_ID` 和 `PRODUCT_ID` 分别替换为上一步的库 ID 和目标商品的 `products[].id`。这次只取时长至少 3 秒的已发布分镜，同组动作只留一个结果。

```sh
"$HOME/Moirai/moirai" moirai_catalog '{
  "libraryId": "LIB_ID",
  "productId": "PRODUCT_ID",
  "meaning": "拨盘特写",
  "minSeconds": 3,
  "distinct": true,
  "publishedOnly": true
}'
```

从 `items[]` 读取 `sourceId`、`startTicks` 和 `endTicks`，时间值除以 `ticksPerSecond` 即为原片秒数。`semanticReason` 解释语义命中，`releaseId` 标识可用于制作的具体版本。若没有结果，先在「分镜」核对商品归属、可用时长和发布状态。

</details>

## 剪辑知识库

参考工程保留原始时间线，模板保留镜位关系，规则解释每段为什么这样剪。需要保持切点时用模板，需要把节奏迁移到新脚本时用规则。字幕样式、动效组件和声音素材可以单独选版本。

| 资产 | 保存什么 | 下次怎么用 |
| --- | --- | --- |
| 参考工程 | 可验证的轨道、镜头时长、字幕和声音位置 | 追溯某个切点或判断依据 |
| 剪辑模板 | 镜位、顺序、入出点和锁定关系 | 沿用原结构，按镜号局部换片 |
| 剪辑规则 | 段落作用、时间占比、切速、景别和声音偏好 | 脱离原工程，用新商品和新脚本重排 |

例如，你可以在对话中要求调整已保存的规则。

> 沿用上次的开场节奏，产品细节多留两秒，总长改成 20 秒。先展示哪些段落会变，确认后保存为新版，保留原规则。

[查看剪辑知识的数据结构和调用方式](docs/moirai-knowledge.md)

## Coding Video 与局部编辑

以封面示意的第二镜为例。把选好的 3 秒拨盘特写绑定到输入名 `dial`，在 30 fps 的画面配方中给它 90 帧。下面是 `moirai_material` 的 `recipe.visual.shots[1]`，两处关键帧让画面从原构图平滑推近到 110%。

```json
{
  "input": "dial",
  "frames": 90,
  "motion": [
    { "at": 0, "zoom": 1 },
    { "at": 1, "zoom": 1.1 }
  ]
}
```

把末尾的 `1.1` 改成 `1.2`，镜头仍然占 3 秒，推近幅度变为 20%。`motion` 还能指定焦点、锚点和缓动曲线。`points` 将原片的动作对准输出帧，画面变速时可以保持旁白原速。

**从配方到工程。** 先用 `plan` 检查裁切和哪些图层仍可编辑，再用 `render` 生成素材，最后用 `bind` 绑定指定版本。输入名对应 `inputs` 里的媒体文件，和素材库的 `releaseId` 分别管理。完整参数可通过 `"$HOME/Moirai/moirai" moirai_material --schema` 查看。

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

## 可编辑视频工程

> 把拨盘特写上的标题提前 6 帧。只改这个标题，画面、旁白和其他标题保持原位。

在主时间线选中标题，打开「审片与编辑 → 参数」，可以改出现时间、文案、位置、字号、颜色和不透明度。选中音频或视频可单独调音量。需要批量调整时，用「共享参数」统一样式，或用「移动共享锚点」同步移动标题与音效，保存前能看到影响范围。

| 写进工程的内容 | 后续可改的范围 |
| --- | --- |
| 原生文字 `textTracks` | 绑定为可复用的文字组件，放到时间线后可修改文案、样式和时间。导出时保留为剪映文字轨的内容仍能改字 |
| 画面与透明字幕 `visualTrack` | 带原声的无字画面和透明字幕分别写入主轨与叠加轨，字幕层能单独移动 |
| 已合成的画面或动效 | 可以移动、裁切整段。内部文字、动画或布局要回到原配方修改并重新渲染 |

**每次保存都有对应的版本。** 编辑器和 Agent 读写同一个 `project.json`。如果有人先保存了改动，旧版本写入会被拒绝，Agent 需要重新读取工程。在「工程与反馈」中可以从一次交付追到用过的分镜和规则版本，后续修改素材库不会替换旧工程里的镜头。

## 系统架构

![Moirai 系统架构。原片与参考工程进入素材库，Rust 服务管理分镜、SKU 证据与规则版本。代码编排后写入共享主工程，导出 MP4 和剪映草稿，实际用镜与交付记录回写素材库。](docs/brand/assets/moirai-cut-architecture.svg)

素材库页面与 Agent 共用 Rust 素材服务。通过 `moirai-audible` 工作时，当前 Agent 负责看图和解释剪辑意图，Moirai 保存证据、审核结果和工程。Skill 不绑定宿主或模型，也不依赖系统 Vision。

### 跟着一条分镜读源码

默认自动混剪与素材整理都从 [同一个原片入口](tools/moirai-engine/production_library.py) 读取分镜。原片按内容校验，分镜以 `shotId` 定位，理解以原片摘要、起止时间和方法版本复用。当前批次只补缺少的观察，再把结果回读核对。

在分镜页搜索「拨盘特写」，或调用 `moirai_catalog`，都会进入 [catalog.rs](rust/crates/footage/src/service/understanding/catalog.rs)。页面用 `desk` 处理当前视图的候选集，工具从 `lookup` 进入，两者共用 `query` 完成检索和去重。默认混剪通过[同一检索接口](tools/moirai-engine/production_catalog.py)取得候选，再核对原片、商品、审核版本和可用时长。

手动选镜可以「按选镜顺序建工程」。Agent 先用 `moirai_plan` 选镜，再用 `moirai_assemble` 组装。两者都通过 [`/api/production`](apps/web/src/app/api/production/route.ts) 调用 [`buildProductionDocument`](apps/web/src/server/production-document.mjs)，把选定的分镜写入主时间线。

| 环节 | 关键数据与行为 | 源码入口 |
| --- | --- | --- |
| 原片入库 | 原片内容摘要、时间区间和观察记录用于判断能否复用。有效回执关联到原片和分镜 | [原片管理](apps/web/src/footage/library.tsx) · [观察记录](rust/crates/footage/src/service/understanding/history.rs) · [关联入库](rust/crates/footage/src/service/understanding/managed.rs) |
| 画面理解 | `moirai_semantic_queue` 返回缺口。取四帧、保存观察、回读报告后，分镜页与原片页都能查看依据 | [语义存储](rust/crates/footage/src/service/understanding/semantics.rs) · [时序与商品复核](rust/crates/footage/src/service/understanding/semantics/screening.rs) |
| 分镜检索 | `moirai_catalog` 返回命中理由。自动混剪只选当前素材范围内的文字命中和高相关结果，正式制作核验 `releaseId` | [默认选镜](tools/moirai-engine/production_catalog.py) · [工作台](apps/web/src/footage/shot-desk.tsx) · [MCP 查询](apps/mcp/src/footage-tools.mjs) · [来源](rust/crates/footage/src/lineage.rs) |
| 规则选镜 | `moirai_plan` 结合指定版本的规则、时长、商品和使用条件选镜，记录锁定镜头与素材缺口 | [剪辑规则](rust/crates/knowledge/src/) · [选镜](rust/crates/footage/src/service/production/runs/selection.rs) · [用镜记录](rust/crates/footage/src/service/production/runs/trace.rs) |
| 代码编排 | 画面配方映射源帧和输出帧，组件保存设计参数和渲染版本，图层按类型绑定 | [素材加工](apps/mcp/src/material-operations.mjs) · [画面配方](apps/mcp/src/visual-track.mjs) · [组件版本](apps/mcp/src/timeline-results.mjs) · [分轨写入](apps/mcp/src/visual-binding.mjs) |
| 工程装配 | 装配时核对分镜版本和媒体文件，保存时校验工程修订号和锁定片段 | [制作工具](apps/mcp/src/production-tools.mjs) · [工程读写](apps/mcp/src/project-file.mjs) · [绑定校验](apps/web/src/server/production-binding.ts) |
| 精修交付 | `moirai_deliver` 从同一版工程导出 MP4 和剪映 ZIP，登记交付快照与兼容性提示 | [参数面板](apps/web/src/components/editor/studio/parameters.tsx) · [版本对比](apps/web/src/project/revision-diff.ts) · [交付登记](apps/web/src/app/api/production/delivery/route.ts) |

[素材库交互与数据约定](docs/moirai-library-flow.md) · [语义检索与证据](docs/moirai-semantic.md) · [从源码启动](#从源码启动)

<details>
<summary><strong>本机媒体引擎与交付检查</strong></summary>

以下能力由 Moirai 的素材库、制作工具和主时间线按需调用。默认的双输入混剪可以直接使用实拍素材和系统旁白。

| 能力 | 可以完成的操作 |
| --- | --- |
| 素材拆解与检索 | 探测音视频流、检测切点、逐帧取样，按动作、商品、景别和台词检索原片区间 |
| 素材加工与画幅 | 选轨、裁切、旋转、导出静帧，按主体区域检查横竖屏裁切，记录加工参数与来源版本 |
| 文字与动效组件 | 复用标题、价格、评论、排行、贴图和片尾样式，按参数渲染图层，预览哪些元素可继续编辑 |
| 声音与联动 | 根据词级时间对齐字幕和图层，替换口播时调整绑定元素，让动作音效跟随镜头、环境声保持独立 |
| 制作与恢复 | 检查素材缺口和授权，记录任务进度，短暂断连时有限重试。可按需配置补镜、配音和授权音色 |
| 交付与回查 | 核对画面、声音、字幕和媒体引用，登记交付快照。可对比草稿的轨道差异，按版本记录投放反馈 |

双输入混剪会检查相近画面、自带字幕和角标。自动生成的短字幕每屏最多 12 个字符，交付前检查连续静音。音色克隆需有明确授权和相应的本机模型。生成式补镜需另配服务并确认使用条件。两者都不会在默认流程中自动启用。

[语音同步](apps/mcp/src/speech-sync.mjs) · [双输入流程](tools/moirai-engine/production_cold.py) · [交付校验](tools/moirai-engine/production_verify.py) · [剪映导入器](tools/moirai-engine/import_draft.swift)

</details>

## 快速开始

**升级提示**　请同时更新应用和 Skill。运行 `./moirai doctor` 确认 `libraryWorkflow` 为 `1`，再用 `./moirai production schema` 核对 `coldRevision` 为 `6.6.0`。旧批次可供回查，新制作请从原片目录开始。

[**下载 v0.13.0 完整包（Apple 芯片）**](https://github.com/zvv1999/moirai-cut/releases/download/v0.13.0/Moirai-0.13.0-macOS-arm64-Skill-6.6.0.zip) · [中文安装说明](https://github.com/zvv1999/moirai-cut/releases/download/v0.13.0/INSTALL.zh-CN.md) · [单独下载 Skill 6.6.0](https://github.com/zvv1999/moirai-cut/releases/download/v0.13.0/moirai-audible.zip) · [SHA-256 校验表](https://github.com/zvv1999/moirai-cut/releases/download/v0.13.0/SHA256SUMS.txt)

完整包包含 **Moirai Cut 0.13.0、moirai-audible 6.6.0 和剪映导入器 2.0.2**。首次安装请下载完整包。开发者可按[本机构建说明](tools/moirai-engine/REPRODUCE.md)复现。

完整包面向 **Apple 芯片 Mac**，最低构建目标为 macOS 14，实测系统为 macOS 26.7.3。
应用使用本地临时签名，未经 Apple 公证。请先核对下载来源和 SHA-256，首次打开提示见安装说明。

1. 解压完整包，在 Finder 按 `⇧⌘H`，将**整个 `Moirai` 文件夹**移到个人目录。升级时先退出旧版并备份安装目录和素材库。
2. 按包内 `00-安装与使用.html` 准备 Python 3.11+、配套的完整版 FFmpeg 和 ffprobe（推荐 9.0.2）、Google Chrome 和系统普通话发音人。在终端运行环境自检。

   ```sh
   python3 "$HOME/Moirai/check-install.py"
   ```

3. 双击 `~/Moirai/Moirai Cut.app`，从菜单栏打开[本机素材库](http://127.0.0.1:3048/footage)。
4. 需要自动混剪时，在蝉妈妈Work 或其他能读图和执行本地命令的 Agent 中，**导入内层技能包** `~/Moirai/moirai-audible.zip`。用过同号预览版也请重新导入。允许 Agent 读取输入目录、访问本机服务并写入 `~/Movies/Moirai`。

### 从素材库开始

在「原片」导入素材，打开「分镜」回看选中的动作，确认可用范围、商品和业务标签。发布分镜后，按顺序加入选镜清单，再从清单建工程。整理素材和手工选镜无需准备参考工程。

也可以只给 Agent 一个文件夹。试试把上方相机样片放进一个新目录，然后发出这条请求。

> 用 Moirai 整理这个目录。把每个分镜的动作、景别和适用位置存入素材库，找出至少 3 秒的拨盘特写。先不建工程。

Skill 会执行 `production library`、`production understand` 和 `moirai_catalog`。同一目录再次整理时，已完成的观察会从当前库读回。仅整理素材不会发布分镜。

### 素材与参考工程自动混剪

可直接从原片开始，无需先在素材库操作。`production start` 会调用相同的拆镜和理解流程。将原片和参考工程分开放置。Moirai 按路径引用原片，制作时请保持原片可访问。把下面两处路径换成实际路径，发给已导入 Skill 的 Agent。

```text
用 moirai-audible 自动混剪。
素材文件夹「/实际路径/我的原片」
参考工程「/实际路径/参考工程.zip」
只从工程时间线提炼规则，用我的原片制作有声 MP4 和对应的可编辑剪映草稿。
完成后列出交付路径和质检结果，素材不足时说明缺口。
```

<details>
<summary><strong>查看这个示例的默认输出与参考工程要求</strong></summary>

双输入流程默认交付参考复刻、局部裂变和品牌新脚本各一版。复刻沿用参考切点，局部裂变默认保留复刻版已有的第 1、3、5 镜，新脚本按段落作用和节奏重新安排镜头。

**参考工程**需有明确主轨和至少两个镜头。可提供含可读 `draft_content.json` 或 `draft_info.json` 的草稿目录或 ZIP，保留引用媒体。
如果 JYPACK 的时间线不可读，请先用官方剪映打开并重新导出可读草稿。规则只从工程文件提取，复杂叠层、特效和转场可能需要手动调整。

</details>

使用云端模型前请确认素材权限。默认使用系统普通话旁白，不会克隆声音或复用参考音乐。

**检查选镜**　批次中的 `library-readings.json` 记录理解版本，`catalog-matches.json` 列出匹配分镜与理由。用 `visual-plan.json` 核对实剪区间。锁定镜头时长不够时，工具会报告缺口。

**成片和剪映草稿**保存在 `~/Movies/Moirai/batch-…/交付/`。先预览 MP4，再双击同名的 `.app` 还原草稿，工程 ZIP 需与它放在一起。
也可以打开 `Moirai 导入剪映.app` 选择工程 ZIP。二次编辑需另装剪映专业版，若停在首页，打开同名草稿即可调整画面、字幕和声音。

[选镜、字幕与交付说明](tools/moirai-engine/使用说明.md) · [Skill 使用流程](tools/moirai-engine/moirai-audible/SKILL.md) · [配置与对话微调](tools/moirai-engine/moirai-audible/配置.md) · [macOS 构建及核验](tools/moirai-engine/REPRODUCE.md)

### 在主时间线继续编辑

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
apps/web/src/footage/            素材管理、分镜审核、创作资产和用镜记录
apps/web/src/app/api/            素材服务代理、主工程读写、装配与交付
apps/web/src/components/editor/  时间线、参数调整、审片与版本对比
apps/mcp/src/                    Agent 工具、素材检索、画面配方与工程操作
apps/desktop/                    GPUI 原生桌面壳（开发中）
rust/crates/footage/             素材存储、业务标签、分镜检索、制作任务与追溯
rust/crates/knowledge/           参考工程解析、规则提炼与重排
rust/crates/interchange/         工程格式转换
rust/                            还包含 GPU 合成、效果、遮罩和 WASM 核心
tools/moirai-engine/             macOS 应用启动器、自动混剪、Skill 与剪映导入器
docs/brand/                      Logo、视觉规范与宣传物料
docs/                            使用、架构、隐私与 Agent 工作规范
```

### 相关文档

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
