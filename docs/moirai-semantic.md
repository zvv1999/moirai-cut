# Moirai 素材理解与复用

## 从原片到分镜

[配套 Skill](../tools/moirai-engine/moirai-audible/SKILL.md) 和默认混剪都使用当前 Moirai 素材库。Agent 负责看图、写观察和解释用途。用 `./moirai doctor` 确认 `libraryWorkflow` 为 `1`，用 `./moirai production schema` 确认 `coldRevision` 为 `6.6.0`。旧版服务需要退出并换成配套应用。

| 输入 | 执行方式 | 写入的内容 |
| --- | --- | --- |
| 只有原片目录 | `production library` 返回本次待看页。Agent 看图后用 `production understand` 提交 | 镜头区间、四帧证据、观察、候选标签。商品和发布状态保持原样 |
| 原片目录和参考工程 | `production start` 直接读同一批分镜，补齐商品和时序复核 | 在同一条理解记录上关联审核，选中的分镜按已确认的发布版本写入工程 |
| 已有分镜，想按脚本查找 | 用 `moirai_catalog` 查询动作、景别、语义和时长 | 查询只读，返回分镜、区间、命中原因和可用版本 |

Moirai 按原路径引用原片。拆镜位置来自 `moirai_inspect_source`，已有人工区间优先保留。每条分镜在区间的 10%、35%、65% 和 90% 四个位置取样。Agent 通过 `moirai_semantic_queue`、`moirai_semantic_frames` 和 `moirai_semantic_save` 处理缺少的观察，再按 `moirai_semantic_report` 回读版本。原片内容、区间与方法相同即可复用理解。缺少商品证据或时序判断时只补相关审核，遇到冲突保留已有记录。

默认混剪和手动搜索使用同一套检索排序。自动选镜限定输入目录内通过审核的候选，仅采用准确或相关命中，继续核对商品、可用时长、字幕角标、重复画面和锁镜要求。`catalog-matches.json` 记录各查询的命中依据，`published.json` 记录发布版本。实剪时额外检查实际入出点内的三帧，这次检查只影响本次交付。批次文件用于复核，换任务时从素材库取回结果。

## 界面操作和历史索引

已有旧式索引时，可通过 `./moirai sync-library 工单.json` 关联原片并生成本地预览。工单包括 `libraryId`、`folder` 和 `output`。历史索引的三帧回执可用于核对来源，缺失的四帧观察仍需补看一次。

**准备剪辑的素材**　在「素材理解」导入并拆镜。可以直接上传已切分的视频。对已拆镜的原片，用「动作理解 → 复制 Work 任务」让已连接的 Work 读取当前原片，逐镜形成待审核记录。对已经建好分镜的整库，选择「SKU 检索 → 复制全库理解任务」。Work 只需看缺少观察的区间。

**有历史 Work 库的原片**　让 Work 使用 `moirai_archive_link`，指定 `libraryId`、历史 `work-library.sqlite3` 的绝对路径 `database` 和原片目录 `originals`。本地计算实际视频 SHA-256，校验历史采样记录、证据图、识别回执和原片区间。此入口只关联已标过的时段。未匹配文件在 `unmatched` 中单列，应走导入与拆镜。文件夹名可用于筛选。它不能证明商品身份。

原片索引保存相对文件名、内容摘要、时间段、历史动作和景别、三帧图与当前复核版本。断开外置盘后仍可查看。打开「原片索引 → 复制待复核任务」，Work 可用 `moirai_archive`、`moirai_archive_frames`、`moirai_archive_save` 补看。三帧结果记录动作、可见文字、最具代表性的帧、剪辑意图、角色和搜索短语。若同一回执已关联精读过的分镜，页面优先展示精读结果，原片卡片与裁切后的证据图各自保留时间基准。用原路径关联或在已导入的原片上按摘要复用区间，再核对范围、SKU 和标签。索引卡片没有发布资格。

## 历史记录的复用条件

索引的 `sampleTicks` 来自原片采样记录。带完整三帧时刻的复核可定位到 `atTicks`，缺失时仅展示区间。建立关联时校验原片 SHA-256、回执、证据图和精确区间。任何一次重新裁切都会失去该区间的复用资格。完整保存过的同一版本、内容和报告可以在词典更新后重放。只读回旧结果，新词典可重新计算标签建议。历史词典不能用于写新分析或改写镜头。

即使原片未正式入库，`moirai_archive_shortlist` 也能根据脚本中的 1 至 32 个查询和各自的 `durationTicks` 在索引内预选。支持按拍摄文件夹限制范围，同一原片至多一次，先分配可选原片较少的镜头，证据帧存在时优先围绕该帧取景。返回值中的 `gaps` 是未匹配的镜号，从 1 开始。状态固定为 `review`，不会生成发布 ID。拍摄文件夹内可能包含其他商品。确认版本后再用 `moirai_plan` 制作。

1. 本地引擎提供媒体探测、切点、取样、词稿和区域处理。按内置参考方法先了解整体变化，再逐段还原画面事实、动作和剪辑意图。工作流使用 Work 当前会话看图，不指定供应商及模型，不调用系统 Vision。可分发给同会话子任务，出现限额、缺图或拒绝时由主任务补看。仍缺证据时保留缺口。
2. `moirai_semantic_queue` 默认只取尚未理解的分镜。每批 1 到 100 条，提交后从 offset 0 继续。键由方法版本、原片内容摘要和入出点决定。更改区间会获得新键。不同库各自保存。用 `moirai_semantic_frames` 按序获取 10%、35%、65%、90% 四帧。文字或时间不清楚时用 `moirai_media_study` 补查。
3. `moirai_semantic_save` 同时提交批次分析、组接建议及各镜的依据、主体、场景、镜头、动作、画面文字、意图、同义表达、前后衔接、替换条件、不可推断项、商品线索和质量。每次写入核对词典版本、区间键与原观察版本。内容相同直接复用。用 `moirai_semantic_report` 回读批次当时的每条快照。
4. Moirai 使用当前业务词典映射候选标签，商品候选要求画面可读文字包含商品代称并有外观线索。双品同框可以同时命中两个候选。原始画面、结构化建议、人工确认和发布记录分开保存。候选标签可能来自背景。确认商品仍需要分镜审核，保留原声、精选和原有人工标记不会被这套流程写入。
5. 语义检索使用 Work 给出的同义短语、意图、动作、构图、场景、可读文字、角色、标签及中文相邻字组合进行加权排序。查询可用空格组合条件。像「茶汤特写」这样的词会同时检查主体和景别，允许二者分处不同字段。只出现「特写」的包装镜头无法满足这个条件。检索不调用向量服务或第二次看图。禁用项、前后镜建议和商品线索不进入正文匹配。未表达的概念可能搜不到。查看命中原因和对应证据再决定是否使用。
6. `moirai_plan` 先检查已发布版本、SKU、授权范围、时长、卖点证据、锁定和去重，再结合语义命中、脚本用途、质量和上一镜衔接建议排序。取景围绕依据帧并限制在片段范围内。缺镜时返回 gaps。正式制作需要满足既有商品规则。preview 只用于已发布、同导入组、商品未确认、语义有效的内部试剪，画面会带待核标记，不能作为正式裂变基础。

## 四个优先项

| 编号 | 本版接口 | 能力与限制 |
| --- | --- | --- |
| 31 | `moirai_script` | 解析脚本段落与词级标记，保存显示文本和朗读稿。例如 `<ABC\|A B C>`。不生成语音。 |
| 32 | `moirai_script` 的 `words` 和 `cards` | 按 120000 ticks 每秒输入词级起止，内置时间线将段落、字幕和文字卡片投影到帧。词位从零起算。更新词时序后卡片随版本重算。 |
| 52 | `moirai_font`、`moirai_plan` 的 `assets` | 使用已授权的本地字体、哈希、回退字体及文字样式。字体文件留在本机。剪映导入后可能需要调整字体、换行或字效。 |
| 62 | `moirai_ingest_result`、`moirai_derivations` | 已生成或已渲染的本地视频回库，记录提供方、任务号、版本、请求摘要、来源、规则和授权依据，按需记费用。相同回执复用，冲突、循环引用拒绝。新文件待审核。 |

## 在支持看图和本地命令的 Agent 中运行

将应用、moirai、moirai-mcp 放在同一目录，导入同级的 moirai-audible.zip。优先使用 Skill 入口。可选的标准输入输出工具使用本机 moirai-mcp 绝对路径。命令行可用以下只读操作检查。

```sh
./moirai list
./moirai moirai_library '{}'
./moirai moirai_semantic_save --schema
./moirai moirai_archive_link --schema
./moirai moirai_archive_shortlist '{"libraryId":"legacy","slots":[{"query":"单罐展示","durationTicks":120000},{"query":"闻茶香","durationTicks":160000}]}'
./moirai moirai_resources '{"kind":"kit"}'
./moirai moirai_resources '{"id":"detail-cut"}'
./moirai moirai_catalog '{"libraryId":"legacy","meaning":"闻茶香","publishedOnly":true}'
```

示例使用本机测试库 legacy。其他库请先读取实际 ID。以下命令适合 Work 只能调用命令和看图工具时使用。两个准备命令均需新目录，若待处理数为零则直接结束。先准备，按对应目录的说明由 Work 完成图片阅读并写回 JSON，再提交。

```sh
./moirai prepare legacy ./分镜任务 36
./moirai workflow ./分镜任务
./moirai archive prepare legacy ./原片任务 90
./moirai archive save legacy ./原片任务
```

任务按实际队列分批，缺图时返回缺口。只提交已核对的观察。仅整理素材时停在回写步骤，按明确的制作需求继续。有媒体和工程需要跨机器迁移时，保留完整的交付目录，按需重新关联原件。

## 能力入口和验证范围

- 菜单栏进入「制作指南与口播估时」。Work 通过 `moirai_resources` 查操作、指南和模板，用返回的 id 加载正文。长文按 next 继续。通过 `./moirai doctor` 核对版本及工具数，使用 `./moirai list` 查看接口。
- `moirai_productions` 读取制作任务，`moirai_assemble` 按版本装配到主时间线，`moirai_deliver` 从同一工程修订导出 MP4 和剪映工程。重复执行应复用工程，保留精修。
- 本地端口为 3048 和 4378。现有数据目录沿用 ~/Library/Application Support/Moirai Cut 47。移动硬盘上的原片不进入分发包。
- 构建和运行依赖见[交付说明](../tools/moirai-engine/使用说明.md)与[打包脚本](../tools/moirai-engine/stage-mac.sh)。底层许可及历史工程记录单独保留。图像理解由当前会话完成，不用系统 Vision。
- 接口注册、模板能解析、工具实际执行、结果可回读和官方客户端复验分别记录。按实测范围判断，供应商授权、真实报价、在线生成和剪映登录均独立核对。
