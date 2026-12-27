# Moirai 0.9.1 能力与接口

本地 macOS 开发版。Moirai 管理素材、SKU、创作资产、制作任务、工程及修订历史。底层组件的许可与来源保留在应用内。安装及对话示例见[使用说明](../tools/moirai-engine/使用说明.md)，数据接口与审核边界见[素材库设计](moirai-library-design.md)。

## 如何判断结果

核对实际版本、操作入口、保存结果和回读记录。能够查看能力列表仅说明工具已注册。真实在线生成、剪映客户端打开和跨机器交付需要分别验证。过去版本的验收数字不能代替当前验证。

## 执行方式

1. 在 Mac 上将应用和同级的命令文件放在一起。打开本版 Moirai Cut.app，素材库在 http://127.0.0.1:3048/footage 。端口 3048 和 4378 需空闲。资料目录为用户主目录下的 Library/Application Support/Moirai Cut 47。本版与上一版共用两个端口和资料目录，请先退出上一版。换电脑不自动携带此库。
2. 蝉妈妈Work 的个人技能入口导入 moirai-audible.zip。需要本轮打包的新版技能。技能依赖同目录的 Moirai 应用和命令。如需配置标准输入输出客户端，请选择自己安装目录中的 moirai-mcp。本地依赖包括 Python 3、Chrome、FFmpeg、FFprobe。优先使用 Work 所带的媒体工具。OpenCV 可选路径另需对应的 Python 环境。
3. 指定素材根目录、SKU 及相应子目录、参考工程路径和期望结果。可附加脚本、锁镜号、开场或选镜偏好。给 Work 一个独立的可写文件夹，索引和工单都放入此目录。首次目录授权可能需要确认。按需在同一会话使用 Work 子任务读新素材图，回执按内容复用。程序不调用系统 Vision。默认不上传到外部生成服务。联网提交另需授权、有效报价和费用确认。
4. 工程模式只读工程结构及时间线。JYPACK 无可读轨道时尝试官方剪映，遇登录或仍不支持请换成包含明文 draft_content.json 或 draft_info.json 与媒体的草稿。不能根据预览片猜规则。字幕与旧录音不匹配时，先返回配音缺口。
5. 有声试剪需能取回有权使用的原录音。输出保留 Moirai 原工程、MP4、剪映 ZIP 和同名 .app。Mac 上让同名文件放在一起，双击 .app 新增草稿，首页出现后点草稿缩略图。本地辅助程序未做跨机签名公证。没有登录或缺少官方客户端时无法保证直接进时间线。

## 工作流

```text
Work 对话 → 读取目录与工程要求
         → 素材摘要 → Work 看图回执 → 素材库、商品与声音证据
         → 参考轨道 → 独立规则与品牌模板 → 差异预览
         → 预选 / 正式选镜 → 制作任务、缺口与可复用结果
         → Moirai 原生工程 → 审片、局部修订、冲突保护
         → MP4 / 剪映工程 → 分轨核验、回读与复跑
```

## 同一会话自动执行

参考[技能说明](../tools/moirai-engine/moirai-audible/SKILL.md)和[工单字段](../tools/moirai-engine/moirai-audible/配置.md)。三种模式共用 `./moirai auto 工单.json`，通过工单输入摘要和文件版本控制复用。规则、品牌偏好、原片理解索引及制作任务分开保存。更改实际工单时选择新输出目录，复用同一素材索引。

- `work-intake` 分发新素材的图片，`work-review` 分发本轮尚未核对的镜头。Work 在原会话内使用子任务，只分发 pending 项。写回后按原工单重试。单独执行 CLI 不会创建 Work 会话。
- 自动复核可按镜头定位问题并只重选发生问题的镜头。锁定镜头、声音缺口、工程版本冲突或修复次数耗尽等情况由实际输出状态指明。测试回执返回 `fixture-verified`，不可据此宣称正式验收。生产状态 `verified` 仅表明文件核验完成。
- 工程引用只能使用可读工程文件。可通过 readableDrafts 提交官方另存的草稿和原工程的对应记录。没有可读轨道时需取得可读草稿，禁止从预览视频猜规则。

## 能力入口

在交付目录运行 `./moirai list` 查看本机的操作清单。查询参数用 `./moirai 工具名 --schema`，调用用 `./moirai 工具名 参数文件.json`。工具按需读取当前库的 libraryId。MCP 和本机命令共用实现。

| 入口 | 输入、结果与边界 |
| --- | --- |
| moirai_library / moirai_archive / moirai_catalog | 返回现有 SKU 及版本、原片理解、已发布分镜。原片归类与已确认商品分离。 |
| moirai_material / moirai_sound | 选流、区域、静图、离线网页、参数图层，以及原声区间查询。声音含义要有听审证据。 |
| moirai_director / moirai_productions | 可在制作时传 decisions 数组。每条含 field、source、value、reason 和可选 actor。适用字段为 audio、duration、shots、script、style、selection、locks。来源是 user、reference、default 或 inferred。记录随任务事件和原生定义保存。操作者为调用方声明，未经身份认证。实际切点与口头要求分开记录。 |
| moirai_compare_selection | 用 previewTask 和 formalTask 比较同一规则版本的每镜来源、资格、选取理由及缺口。保留原审核边界。 |
| moirai_speech_sync | 对 projectId 的原工程词时，或对固定 sourceId、sourceSha256、revision 的逐词转写执行脚本解析、语音对齐和字幕投影。每段可给 lines，links 用 key、term、occurrence 定位。未通过时 review 说明原因，并清空可执行结果。通过后可把 planWords 传给 moirai_plan。SRT 和估算时长不能充当词时。 |
| moirai_follow_word | 给出工程、场景、当前版本、关键词及成员列表。首个对象对齐词时，其余保持相对偏移。默认预览，apply 为真时按版本一次回写。锁镜、同轨重叠或版本冲突会阻止写入。不会替换声音文件，改口播需先绑定新录音。 |
| moirai_brand / moirai_retarget | 品牌模板与商品实例分开。给出固定模板版本、目标 SKU 编号和版本、逐镜新意图。只复用时长、通用角色、指定的样式和无原媒体依赖的参数组件。默认预检，save 才写独立规则。按新商品重填价格、证据、权益、声音和媒体。 |
| moirai_brief / moirai_dialogue | 保存修改前后值和来源，按事件去重和版本防冲突。脚本展开为角色、词典读音及录音需求。用工单把修订和要求落到实际制作参数。 |
| moirai_capture / moirai_compare_tracks | 采集经授权的来源。逐轨比较两个可读草稿，检查时序、媒体内容、文字和保留项。 |
| moirai_voice_cues / moirai_replace_voice / moirai_action_sound | 根据录音中的词时换口播，连带改动绑定元素。动作声跟随动作，独立环境轨保持。 |
| moirai_job_capabilities / moirai_job_gaps / moirai_job | 检查依赖和缺镜，处理候选、审核、重试和局部回填。 |
| moirai_provider / moirai_job_media | 通过内置适配器预检、询价、提交、恢复、收集、对账和回库。需要对应的权限、服务和费用确认。七个适配器仅验了离线应答，不能保证真实账单或克隆效果。已提交的任务在本地停止后仍可能继续在上游执行。 |

计算时钟为每秒 120000 刻度。词时投影接受分数帧率，原生批处理交付仍以 30 fps 为准。逐词高亮可以跨镜，自动避让需主体框。复杂动效在剪映以透明媒体保留，不能直接改内部文字。Moirai 主时间线支持在单片段普通拖边时选择调整当前偏移或已有的共享锚点，支持撤销和版本冲突保护。

## 验证与源码

- 在 Moirai 仓库执行 `cargo test --locked --offline -p moirai-footage --lib` 和 `cargo test --locked --offline -p moirai-footage --bin moirai-footage author`。
- 在仓库根目录运行 `node --test apps/mcp/src/__tests__/production-contract.test.mjs`、`python3 -B -m unittest discover -s tools/moirai-engine/tests`。前端在 apps/web 目录中运行 `bun test ./src/footage/`。
- 独立复验时使用空白测试库。另用实际素材库回读原片、证据、发布状态和工程版本。区分本机素材验证、隔离的工程操作与外部供应商验收。
