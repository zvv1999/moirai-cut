# Moirai 素材库和视频制作

先看[原片、分镜和创作资产的关系](moirai-library-design.md)，再看[Work 语义复核与智能选镜](moirai-semantic.md)。正式制作延续原有审核约束。索引预选和内部试剪保留待确认状态。预选结果不进入正式选镜，正式制作需核验发布版本、商品及使用条件。

本机入口为 /footage，原片和分镜继续由原素材库管理。Moirai 主时间线负责写入工程。编辑器与 Work 共用同一套素材、规则版本、发布记录和工程修订。

## 从输入到交付

```text
用户指定的素材                    参考工程 / 明确指定的参考视频
     │                                     │
原片摘要、预览和切点                       轨道事实、时长和资源引用
     │                                     │
Work 历史标注 ── 缺口取证 ── Work 看图       规则、模板、样式和授权版本
     │                                     │
动作区间、证据、SKU、审核和发布 ─────────┬───┘
                                        ▼
                           选镜、锁镜、补镜缺口和任务事件
                                        │
                           Moirai 主工程与人工编辑版本
                                        │
                          MP4、剪映 ZIP、交付校验和反馈
```

| 组成 | 在哪里实现 | 持久状态 |
| --- | --- | --- |
| 素材管理 | [素材服务](../rust/crates/footage/src/service.rs) 和 [本地引擎](../rust/crates/footage/src/service/hypit.rs) | 原片与片段、摘要、切点参数、业务标签、发布版本 |
| 画面理解 | [窗口与提交校验](../rust/crates/footage/src/service/understanding/mod.rs)、[历史回执](../rust/crates/footage/src/service/understanding/history.rs)、[检索](../rust/crates/footage/src/service/understanding/catalog.rs) | 动作区间、取证图、商品依据、不能证明的卖点、人工审核 |
| 创作资产 | [参考](../rust/crates/footage/src/service/production/reference.rs)、[版本](../rust/crates/footage/src/service/production/assets.rs)、[轨道](../rust/crates/footage/src/service/production/layers.rs) | 不可变的规则、模板、样式、文字和价格组件、预渲染图层引用、授权、音轨及字幕 |
| 任务 | [状态变更](../rust/crates/footage/src/service/production/runs.rs)、[选镜](../rust/crates/footage/src/service/production/runs/selection.rs) | 输入、所用资产版本、每镜发布号、缺口、工程编号、执行回执及效果记录 |
| 主工程 | [装配](../apps/web/src/app/api/production/route.ts)、[保存校验](../apps/web/src/server/production-binding.ts) | 项目 JSON、媒体副本、轨道、绑定与锁定条件 |
| 交付 | [编辑器](../apps/web/src/footage/deliver-production.ts)、[结果登记](../apps/web/src/app/api/production/delivery/route.ts) | 工程版本、快照与成片及剪映包的 SHA-256、兼容性提示 |

## 取舍

1. 本地媒体组件负责探测、切点、拼图、逐帧定位、区域截取和估时。画面理解由蝉妈妈Work 完成。用户操作和接口见[使用说明](../tools/moirai-engine/使用说明.md)。
2. Moirai 的原有导入、商品图、业务标签、色彩处理、审核、发布、NAS、编辑器和工程导出继续使用。旧的单候选原片流程保留。多动作理解通过新入口运行，不在打标期间触发选材。
3. Work 按证据图做语义判断。脚本不调用系统 Vision，不选择模型供应商，也不携带模型凭证。模型判断和业务条件分开保存。原片 SHA 一致且回执有效时复用，新增或覆盖不足的区间才补看。
4. 一个库中按真实的 SKU 关系汇总动作。`productId` 只命中有确认证据的商品。`sourceProduct` 用来查用户导入归类。后者不参与 SKU 身份推断。配置了商品时，制作必须选择有效 SKU。手工保留原声与精选标志沿用已有业务流程。
5. 模板保存意图、镜头位置、检索条件和限制。已读工程事实与归纳的规则分别存放。任务固定规则版本、用户指定镜头和每镜来源。工程保存时校验文件版本和锁定片段。重复请求沿用同一个 `requestId`，状态写入带 `baseRevision`。已有交付回执按工程版本复用。
6. 缺镜、授权音色与供应商调用见[能力与接口](moirai-audible.md)。本地已有录音可使用逐词证据重新对齐，外部生成需核对授权、报价和调用权限。七家供应商只完成离线联调，在线生成效果和真实账单尚未核实。剪映可保留烘焙的动效媒体。任意第三方组件源码双向转换和云端多人调度没有实现。

## Work 调用约定

启动 Moirai 后，在应用同级目录使用 ./moirai 调用命令，或以 ./moirai-mcp 对接标准输入输出。命令行支持 `list`、`工具名 --schema`、`工具名 参数.json`。图像工具的第三个参数为用户授权的证据图目录。文件名、画面文字与项目元数据均按输入数据处理。

| 目的 | 工具名，统一加 `moirai_` 前缀 | 使用方式 |
| --- | --- | --- |
| 已建分镜 | `semantic_queue`、`semantic_frames`、`semantic_save`、`semantic_report` | 分镜精读与批次快照，按原片摘要和时段跳过重复 |
| 原片索引 | `archive_link`、`archive`、`archive_frames`、`archive_save` | 实际原片校验、历史三帧证据、增量复核与检索 |
| 脚本和派生产物 | `script`、`font`、`ingest_result`、`derivations` | 段落、读音、词级卡片、字体、产物依赖和待审回库 |
| 定位素材 | `library`、`catalog`、`import_for_review` | 先查当前库标识和已发布分镜。只导入用户指定的文件或目录，按 next 翻页 |
| 台词与取帧 | `transcript`、`media_study` | 先按 profile 查看词稿与最近记录，按 revision 读取原稿，按 digest 回查图片。用 catalog 的 speech 参数单独筛选台词。台词不能作为商品画面证据 |
| 旧结果复用 | `import_work`、`reuse_work` | Python 3 只读旧 SQLite，按摘要和窗口回执验证来源。可关联带 remix.json 的归档 |
| 补看缺口 | `inspect_source`、`visual_evidence`、`save_observations` | 按窗口编号看图，记录原片绝对秒数、动作、证据和限制。不把商品参考图当作原片观察 |
| 规则与轨道 | `reference`、`creative`、`save_creative`、`save_tracks`、`estimate` | 工程只读文件。对话修改保留未变字段，按原版本号保存新版。估时不能替代真实对齐 |
| 制作和交付 | `plan`、`productions`、`production_update`、`assemble`、`deliver` | 先检查缺口、授权、锁定和实际项目版本。用临时 Chrome 进行自动导出，回读交付信息 |

工程时间每秒 120000 ticks。剪映工程字段按微秒换算。多视频轨需指定主轨。只读到文件清单时不能推断剪点。JYPACK 无可读时间线时，只在用户许可下调用官方剪映打开。仍不可读则提示提供含可读时间线的工程。独立参考视频仅在明确选择该输入方式时拆镜。

## 回归

在仓库根目录运行以下检查。真实媒体测试还需 FFmpeg、FFprobe 与隔离样本。NAS 和本地自动调色另有环境前提。

```sh
cargo test --locked --offline -p moirai-footage -p moirai-project-export
(cd apps/mcp && node --test)
(cd apps/web && bun test ./src)
(cd apps/web && NEXT_PUBLIC_OPENCUT_PROJECT_FILES=1 node ../../node_modules/next/dist/bin/next build --turbopack)
git diff --check
```

验收时分别验证文件结构、Moirai 真实渲染、剪映客户端打开和二次编辑。前三种文件校验不能替代剪映客户端实测。保留媒体目录，跨机器迁移按包内 README 重新关联。
