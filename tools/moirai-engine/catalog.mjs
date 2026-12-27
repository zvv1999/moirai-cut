import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Labels are grouped by the task a creator wants to perform. IDs stay versioned upstream IDs.
const groups = {
	素材与画面: [
		"media 素材声明",
		"media-local 本机探测与取样",
		"media-operations 媒体操作",
		"image-operations 静帧处理与合成",
		"browser-capture 网页取景",
		"region-evidence 画面区域依据",
		"spatial 画布与空间坐标",
		"yt-dlp 网络素材下载",
	],
	脚本与声音: [
		"script 剧本与多音字",
		"narrative 叙事单元",
		"narrative-caption 叙事字幕",
		"narrative-temporal 叙事节奏",
		"narrative-speech-alignment 台词对齐",
		"speech-estimate 语音时长估算",
		"speech-evidence 语音与词级证据",
		"whisperx 语音识别与对齐",
	],
	剪辑与包装: [
		"timeline 主时间轴",
		"timeline-author 时间线与语义锚点",
		"temporal 时间单位与换算",
		"visual-track 画面轨",
		"audio-track 声音轨",
		"composition 多轨合成",
		"film 成片装配",
		"video 视频应用",
		"caption 字幕",
		"caption-fine 精细字幕",
		"fontsource 字体资源",
		"text 文本与模板",
		"text-fine 细粒度文字",
		"comment-sticker 评论贴纸",
		"depth-stack 景深层叠",
		"interview-emoji-reveal 访谈表情揭示",
		"ranking 排名组件",
	],
	预览与交付: [
		"studio 工程预览",
		"studio-companion 预览扩展接口",
		"html-document 网页文档合成",
		"html-program 逐帧网页程序",
		"html-video 网页视频装配",
		"result 成果与历史",
		"project 工程配置",
		"workspace 工作区与素材会话",
	],
	生成与模板: [
		"generation 生成依赖与产物",
		"seedance-kits 补镜与运镜模板",
		"gpt-image-kits 手机实拍风格模板",
		"seedance 视频模型",
		"seedream 图像模型",
		"gpt-image 图像模型接口",
		"volcengine-matting 人像抠像",
		"bach Bach 模型",
		"elevenlabs-speech 语音设计与合成",
		"fishaudio-speech 语音设计与合成",
		"mimo-speech 语音合成",
		"noiz-audio 音频模型",
		"wan 图像模型",
		"minimax-h3 视频模型",
		"grok-imagine 视觉模型",
		"happywan 视频生成",
		"nano-banana 图片模型",
		"pixverse 视频模型",
	],
	运行与服务: [
		"provider-html-local 本机网页渲染",
		"provider-image-opencv-local 本机 OpenCV 图像处理",
		"provider-whisperx-local 本机 WhisperX",
		"provider-beatapi BeatAPI",
		"provider-hiapi HiAPI",
		"provider-hypihub HypiHub",
		"provider-monid Monid",
		"provider-pollo Pollo",
		"provider-sume Sume",
		"provider-tokendance TokenDance",
		"credential-store-env 环境凭据适配",
		"credential-store-local 本地凭据适配",
		"runtime 执行环境接口",
		"runtime-local 本地队列与调度",
		"endpoint 服务接口",
	],
	引擎与工程: [
		"admission 类型语义校验",
		"atomic-file 原子文件操作",
		"author 工程编写与链接",
		"blob 二进制素材引用",
		"cli 命令行操作",
		"compiler 编译调度",
		"executor 任务执行",
		"facet 能力接口",
		"kernel 编译与构建状态",
		"loader 模块加载",
		"markup 工程标记语言",
		"producer 内容生产接口",
		"protocol 跨模块契约",
		"recipe 参数化模板",
		"run 运行图编译",
		"source 工程源文件",
	],
};
export function createCatalog(folder) {
	const file = (s) => JSON.parse(readFileSync(join(folder, s), "utf8"));
	const catalog = file("library.json"),
		manifest = file("manifest.json");
	const labels = new Map();
	for (const [group, list] of Object.entries(groups))
		for (const line of list) {
			const i = line.indexOf(" ");
			labels.set(line.slice(0, i), { group, label: line.slice(i + 1) });
		}
	assert.equal(labels.size, manifest.entries.length);
	const rows = manifest.entries.map((e) => {
		const id = e.name.slice(7),
			label = labels.get(id);
		assert(label, id);
		const pkg = JSON.parse(
			readFileSync(join(folder, e.folder, "package.json"), "utf8"),
		);
		return {
			id,
			...label,
			version: e.version,
			type: pkg.hypit?.activation
				? "可激活模块"
				: id.endsWith("-kits")
					? "模板套件"
					: "程序接口",
		};
	});
	const template = readFileSync(
		new URL("./catalog.html", import.meta.url),
		"utf8",
	);
	const payload = JSON.stringify({
		...catalog,
		rows,
		groups: Object.keys(groups),
	}).replaceAll("<", "\\u003c");
	writeFileSync(
		join(folder, "index.html"),
		template.replace("@@DATA@@", () => payload),
	);
}
