# Moirai 剪辑知识层

## 先按用户目标选择资产

| 用户需求 | 资产 | 可持久化内容 | 依赖 |
| --- | --- | --- | --- |
| 看原片怎么剪，追溯判断依据 | 参考工程 | 轨道摘要、镜头时间、字幕与声音观察、来源 | 可读工程或结构化导出 |
| 固定镜号、局部换镜、沿用原时长 | 剪辑模板 | 镜位、入出点、顺序、锁定和引用 | 指定版本的模板，锁镜要有基础制作 |
| 换商品、脚本或时长后保持风格 | 剪辑规则 | 段落角色、作用、选镜条件、时长占比、切速、少量声音与字幕偏好 | 仅需规则和新目标，选镜时再传素材观察 |

素材库按上述三类分别展示。历史固定镜头表按模板读取，保留旧编号与工程版本。新版本按模板写入。只为一次执行生成的时间线实例留在对应工程，避免混入创作资产。来源、证据与修订另存，默认展示可迁移的手法。

## 入口和边界

`rust/crates/knowledge` 只接收 JSON，不连接应用、模型、网络或数据库。`cargo build --release --locked -p moirai-knowledge` 后可通过标准输入向 `target/release/moirai-knowledge` 传一份 UTF-8 请求。桌面包 `moirai knowledge` 调用相同程序。独立调用参数见[Agent 操作说明](../rust/crates/knowledge/SKILL.md)。

1. `inspect` 提取可见主轨和字幕、放大、旁白与效果声等信息。其他编辑器可传中性 shots 数组。没有可读时间线时，告知改用可读导出。参考预览片不可代替工程证据。
2. Agent 解释工程中的转折与镜头作用，在 phases 中逐段说明依据。`distill` 检查完整覆盖、角色一致性和样本冲突，计算每段相对篇幅和镜长。单样本返回 single-example。推断的景别与意图需复核，缺乏依据时不把它们当观察事实。导出仅取 `policy`。不得向自由文本字段混入原商品、语句或路径。
3. Agent 将对话改写为最小 `patch`。`tune` 预览字段差异。全局 pace 是速度值，局部 pace 与 weight 是倍率，weight 修改后全部归一。`apply` 用目标商品、时长和按角色重写的文案生成 30 fps 时间线。按规则篇幅与文本负担分配帧数，利用节拍下限与平均镜长重算镜位，字幕单独切分。缩短时检查必要动作有没有被压缩掉。
4. 当前 Agent 或已有索引给出带来源的素材观察。`select` 采用目标 SKU、时间窗口、关键词和景别证据匹配，按需重排以避免同源冲突。缺口显式返回，不跨商品填充。必须在上游核实候选归属。无可用观察时不能靠名称判断 SKU。
5. 可选制作适配器以目标、规则版本、观察编号及新声音重建项目。Rust 在入库时复算计划，另存规则版本与实际用镜。`tools/moirai-engine/editorial.py` 验证逐句录音、动作声、使用授权、摘要与时长。音色、素材与导出属于制作环节。只有计划时不能报告已出片。

## 素材库持久化

`moirai_knowledge` 是本机工具适配器。传入 libraryId、action、payload，按需传 name、pin、save。观察记录存于 editorial_observation_v1，规则快照和当前版本分别在 editorial_policy_v1 与 editorial_policy_head_v1，来源和修订依据在 editorial_basis_v1。版本按 id 与 revision 锁定，过期写入返回 revision_conflict。纯规则可独立 import。旧 `moirai_rule` 用于固定槽位模板。兼容旧 work 标识，不从客户端名称判断可用能力。细节见[工单入口](../tools/moirai-engine/moirai-audible/配置.md)。

## 验证

执行 `cargo test --locked -p moirai-knowledge -p moirai-footage`，以及 `cd apps/web && bun test ./src/footage`。真实迁移还要在无参考记录的库中重新选镜和导出，回读主视频、字幕和音轨，验证每段占比、镜头身份与证据。节奏命中不推导音色、字体、运镜相同或商业效果。
