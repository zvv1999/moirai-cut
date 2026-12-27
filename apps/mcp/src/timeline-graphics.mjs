// Each editable clip has a closed vocabulary. No source, URL, plugin path or
// arbitrary expression from a project is executed in the rendering process.
import { z } from "zod";
import { createHash } from "node:crypto";
const copy = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[^{}|\p{Cc}]+$/u);
const color = z.string().regex(/^#[0-9a-f]{6}$/i);
export const designSchema = z
	.strictObject({
		kind: z.enum(["title", "caption", "comment", "ranking", "deck", "reveal"]),
		lines: z.array(copy).min(1).max(8),
		author: copy.optional(),
		foreground: color.default("#FFE9AD"),
		background: color.default("#192436"),
		size: z.number().int().min(14).max(220).default(42),
		width: z.number().int().min(256).max(2160).multipleOf(2).default(720),
		height: z.number().int().min(256).max(2160).multipleOf(2).default(1280),
		frames: z.number().int().min(12).max(600).default(90),
		fps: z.number().int().min(12).max(60).default(30),
		starts: z.array(z.number().int().nonnegative()).max(8).optional(),
		pictures: z
			.array(
				z
					.string()
					.max(2600000)
					.regex(/^[\w+/]+={0,2}$/),
			)
			.max(8)
			.optional(),
	})
	.superRefine((d, ctx) => {
		const fail = (message) => ctx.addIssue({ code: "custom", message });
		if (
			d.starts &&
			(d.starts.length !== d.lines.length ||
				d.starts.some((n, i) => n >= d.frames || (i && n <= d.starts[i - 1])))
		)
			fail("起始帧需逐行递增且在时长内");
		if (["title", "comment"].includes(d.kind) && d.lines.length !== 1)
			fail("标题和评论只接受一行");
		if (["deck", "ranking", "reveal"].includes(d.kind) && d.lines.length < 2)
			fail("至少填写两行");
		if (
			d.pictures &&
			(!["deck", "reveal"].includes(d.kind) ||
				d.pictures.length !== d.lines.length)
		)
			fail("请为每张卡片提供一张图片");
		if (d.width * d.height > 4200000) fail("超出画幅上限");
	});
const esc = (s) =>
	s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
export const digest = (bytes) =>
	createHash("sha256").update(bytes).digest("hex");
export async function graphics(input, sharp, captionWindows) {
	const d = designSchema.parse(input);
	const {
		kind,
		frames,
		fps,
		lines,
		foreground,
		background,
		size,
		width,
		height,
	} = d;
	const starts =
		d.starts ?? lines.map((_, i) => Math.floor((i * frames) / lines.length));
	const windows = starts.map((start, i) => [start, starts[i + 1] ?? frames]);
	const imports = {
		time: "timeline-author",
		space: "spatial",
		film: "film",
		html: "html-video",
		page: "html-document",
	};
	const map = (f) => lines.map((s, i) => f(esc(s), i)).join("\n");
	const images = new Map();
	let style = "",
		body = "",
		time = "",
		track = "<film:Track source={layer.visual}/>";
	const font = !["deck", "reveal"].includes(kind);
	if (font) imports.fonts = "fontsource";
	if (kind === "title" || kind === "caption") {
		imports.typo = "text-fine";
		style = `text.title { size: ${size}; weight: 700; }`;
		const ranges =
			kind === "caption" ? await captionWindows(d, windows) : windows;
		time = map(
			(_, i) =>
				`<time:Window id="cue${i}" from="start+${ranges[i][0]}f" for="${ranges[i][1] - ranges[i][0]}f"/>`,
		);
		body =
			`<typo:Style id="label" recipe={look.text.title} font={face}><typo:Fill color="${foreground}"/></typo:Style>` +
			map(
				(s, i) =>
					`<typo:Flow z="${40 + i}" align="center" block-align="center" id="line${i}" timeline={program.timeline} within={${kind === "title" ? "headline" : "lower"}} style={label} during={program.cue${i}}>${s}</typo:Flow>`,
			);
		track = map((_, i) => `<film:Track source={line${i}.visual}/>`);
	} else if (kind === "comment") {
		imports.media = "media";
		imports.comment = "comment-sticker";
		time = `<time:Window id="sticker" from="start+${starts[0]}f" for="${frames - starts[0]}f"/>`;
		style = `paint.social { stack-order: 60; body-size: ${size}; body-color: ${background}; background: ${foreground}; }`;
		body = `<media:FontStack id="stack" primary={face}/><comment:Style id="cs" recipe={look.paint.social} font={stack}/>
  <comment:Track id="layer" timeline={program.timeline}><comment:Sticker id="first" frame={panel} style={cs} ${d.author ? 'author="' + esc(d.author) + '"' : ""} during={program.sticker}>${esc(lines[0])}</comment:Sticker></comment:Track>`;
	} else if (kind === "ranking") {
		imports.rank = "ranking";
		const cell = Math.floor(
			Math.min(
				(height * 0.7 - 30) / lines.length - 6,
				(width * 0.9 - 32) / 2.25,
			),
		);
		const stage = Math.floor(Math.min(width * 0.34, height * 0.4));
		style = `paint.board { padding: 12; row-height: ${cell}; row-gap: 6; icon-size: ${cell}; font-size: ${Math.min(size, Math.floor(cell * 0.55))}; stage-x: 0.73; stage-y: 0.56; stage-size: ${stage}; text-color: ${foreground}; }`;
		time = map(
			(_, i) =>
				`<time:Window id="slot${i}" from="start+${starts[i]}f" for="${windows[i][1] - starts[i]}f"/>`,
		);
		body = `<rank:ColumnStyle id="cs" recipe={look.paint.board} font={face}/>
  <rank:Column id="layer" timeline={program.timeline} frame={panel} within={canvas.bounds} during={program.whole} style={cs}>${map((s, i) => `<rank:ColumnItem id="row${i}" rank="${i + 1}" label="${s}" during={program.slot${i}}/>`)}</rank:Column>`;
	} else {
		imports.media = "media";
		const deck = kind === "deck";
		const w = deck ? 720 : 320,
			h = deck ? 440 : 320;
		const names = [];
		for (const [i, s] of [...lines, "?"].entries()) {
			const pic = d.pictures?.[i];
			const svg = `<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><rect width="100%" height="100%" rx="30" fill="${foreground}"/><text x="50%" y="56%" font-family="sans-serif" font-weight="700" font-size="${Math.min(size * (deck ? 2 : 3), w / (s.length + 1))}" text-anchor="middle" fill="${background}">${esc(s)}</text></svg>`;
			const raw = pic ? Buffer.from(pic, "base64") : Buffer.from(svg);
			if (
				pic &&
				(!/^(89504e47|ffd8ff|52494646)/.test(
					raw.subarray(0, 4).toString("hex"),
				) ||
					!["png", "jpeg", "webp"].includes(
						(await sharp(raw, { limitInputPixels: 24000000 }).metadata())
							.format,
					))
			)
				throw Error("只接受位图");
			const bytes = await sharp(raw, { limitInputPixels: 24000000 })
				.resize(w, h, { fit: "contain", background })
				.png()
				.toBuffer();
			const name = digest(bytes) + ".png";
			names.push(name);
			images.set(name, bytes);
		}
		body = map((_, i) => `<media:Image id="item${i}" src="./${names[i]}"/>`);
		time = map(
			(_, i) => `<time:Instant id="show${i}" at="start+${starts[i]}f"/>`,
		);
		style = "paint.cards { stack-order: 58; }";
		if (deck) {
			imports.deck = "depth-stack";
			time += '<time:Instant id="stop" at="whole.end"/>';
			body += `<space:Extent id="measure" width="${w}" height="${h}"/><deck:DepthStack id="layer" timeline={program.timeline} frame={panel} until={program.stop} appearance={look.paint.cards}>${map((_, i) => `<deck:Card id="card${i}" source={item${i}} extent={measure} at={program.show${i}}/>`)}</deck:DepthStack>`;
		} else {
			imports.emoji = "interview-emoji-reveal";
			const slot = Math.floor(
				Math.min((width * 0.9 - 48) / lines.length - 6, height * 0.48),
			);
			style = `paint.cards { stack-order: 58; slot-size: ${slot}; icon-size: ${Math.floor(slot * 0.92)}; slot-gap: 6; top-y: 0.2; }`;
			body += `<media:Image id="question" src="./${names.at(-1)}"/><emoji:Style id="cs" recipe={look.paint.cards}/><emoji:EmojiReveal id="layer" timeline={program.timeline} within={canvas.bounds} style={cs} placeholder={question} during={program.whole}>${map((_, i) => `<emoji:Item id="icon${i}" icon={item${i}} ${!starts[i] ? 'preset="true"' : "at={program.show" + i + "}"}/>`)}</emoji:EmojiReveal>`;
		}
	}
	const source = `<?svml using="@hypit/markup@1"?>
<svml>
${Object.entries(imports)
	.map(([a, name]) => `<import as="${a}" from="@hypit/${name}@1"/>`)
	.join("\n")}
<import as="look" source="./look.svs"/>
<space:Canvas id="canvas" width="${width}" height="${height}"/>
<space:Frame id="panel" within={canvas.bounds} left="5%" right="95%" top="15%" bottom="85%"/>
${kind === "title" ? '<space:Frame id="headline" within={canvas.bounds} left="4%" right="96%" top="44%" bottom="96%"/>' : ""}
<space:Frame id="lower" within={canvas.bounds} left="4%" right="96%" top="66%" bottom="94%"/>
<time:Clock id="clock" frame-rate="${fps}"/>
<time:Timeline id="program" clock={clock} end="whole.end"><time:Window id="whole" from="start" for="${frames}f"/>${time}</time:Timeline>
${font ? '<fonts:Face id="face" package="@fontsource-variable/noto-sans-sc" weight="700" style="normal"/>' : ""}
${body}
<film:Film id="main" canvas={canvas.canvas} timeline={program.timeline} appearance={look.film.main}>${track}</film:Film>
<page:Document id="preview" composition={main.composition} timeline={program.timeline}/>
<html:Video id="final" composition={main.composition} timeline={program.timeline}/>
</svml>`;
	return {
		source: source.replaceAll("start+0f", "start"),
		images,
		style: `<?svml using="@hypit/recipe@1"?>
<sheet version="1">
${style}
film.main { background: ${background}; }
</sheet>`,
	};
}
