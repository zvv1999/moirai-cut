# Moirai 0.12.2 双输入 6.5.2 本机复现

使用干净的本地检出。工作区根目录需要 Node 24、Bun、Rust/Cargo、macOS SDK、Swift、Python 3.11 或更高版本及普通话系统发音人。视频工具使用配对的 FFmpeg 和 ffprobe，本次测试环境为 9.0.2。7.0 实测有多音轨文件导出帧数不一致的问题，复现推荐使用 9.0.2。应用优先从用户目录下的 .local/share/moirai-cut/bin 读取它们，也可设置 MOIRAI_MEDIA_BIN 指向二者所在目录。首次获取锁定依赖需要本机缓存或网络。

构建需要固定版本的[底层组件源码](https://github.com/hypit-ai/hypit/tree/11ddf34c5a5f20cc17e82e9277fc879d2c371fd3)。从 Moirai 仓库根目录执行以下命令，在临时目录检出源码。若已有随开发包交付的归档，也可直接把 PIN 设为归档的绝对路径，脚本会核对 SHA-256（8d0d68606b97c3e984d3a8aa4012b9ad410ccb9e53720579de7680b6ce3afca7）。OUT 必须指向新目录。可选的第三个参数是应用图标。

构建脚本在隔离目录中按 npm 锁文件安装依赖，核对浏览器采集、本地渲染、媒体处理及编辑器组件依赖的 Puppeteer、sharp 和 Vite 版本，再为应用内副本生成清单及摘要。原始检出和本机安装目录保持不变。

~~~sh
BUILD="$(mktemp -d)"
PIN="$BUILD/engine"
OUT="$BUILD/Moirai"
git clone --filter=blob:none --no-checkout https://github.com/hypit-ai/hypit.git "$PIN"
git -C "$PIN" checkout --detach 11ddf34c5a5f20cc17e82e9277fc879d2c371fd3
bun install --frozen-lockfile --ignore-scripts
python3 -B -m unittest discover -s tools/moirai-engine/tests
sh tools/moirai-engine/stage-mac.sh "$PIN" "$OUT"
python3 -B tools/moirai-engine/release_check.py "$OUT"
codesign --verify --strict "$OUT/Moirai Cut.app"
codesign --verify --strict "$OUT/Moirai 导入剪映.app"
"$OUT/moirai" production schema
~~~

release.json 记录与包内 CLI 一致的 coldRevision、导入器版本、运行文件及独立 Skill 摘要。运行包不含构建器和用户的本机接入设置。若出现文件差异，整包构建中止。保持工作树静止，从同一提交在另一个新目录重建。

将 Moirai 安装目录和其中 moirai-audible.zip 成对使用。打开应用后在支持读图及本地命令的 Agent 中选择该技能，使用新的素材目录与可读的剪映工程。不要复制参考成片做规则输入。每批生成的 inputs.json 和 brief.json 包含运行版本。检查三条 verified.json 的 narrationCheck、完成清单、交付文件摘要。客户端需要另行实测改字和重导。配置和素材库不纳入 Git。

本机合成旁白先检查每条实录的静音长度和有效声音比例。短时故障按原任务有限重试，recovery.jsonl 记录重试阶段。修订冲突、不可读工程、未授权访问、确定性约束失败均保留原结果。语义复核由同一轮任务执行。不要通过覆盖历史配音或用户工程恢复执行。


两段旁白互不重叠且每段至少 2.4 秒时，程序分别检查每段的前部、中部和尾部。六处取样中至少四处能匹配，横跨片长的 45% 且偏移一致，才会自动校正固定延迟。只有时间戳会调整，原始导出和工程保留。无法判断时的 audioSync 状态为 inconclusive。

原片取样先用工程主轨的原始切点计算最长和最短镜头。若平均切分会丢掉可用长镜，优先保留能覆盖长镜的连续区间，再分配可用的尾段。镜头区间变化后需重新看图，既有审核记录保持原样。

双输入会先检查色彩和素材修订。未配置色彩转换的 HDR 片段不会自动投入渲染。同库、同原片、同取样且归属明确的既有审核可按卡片复用，换页后仍核对证据。用户修改过的分镜会在选镜前排除。详见批次 preflight.json。
