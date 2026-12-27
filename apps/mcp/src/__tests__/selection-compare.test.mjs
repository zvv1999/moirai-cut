import test from "node:test";
import assert from "node:assert/strict";
import { compareSelection } from "../director-tools.mjs";
function fixture() {
	const rule = {
		id: "demo",
		revision: 1,
		sha256: "same",
		content: {
			slots: [
				{ key: "s", query: "开箱" },
				{ key: "x", query: "特写" },
			],
		},
	};
	return [
		{
			rule,
			run: {
				input: {
					mode: "preview",
					rule: { id: "demo", revision: 1 },
					reviewSourceProduct: "礼盒",
				},
				cuts: [
					{
						key: "s",
						shotId: "S26",
						releaseId: "preview-S26",
						reason: "开箱近景",
					},
				],
				gaps: [],
			},
		},
		{
			rule,
			run: {
				input: { mode: "script", productId: "sku1" },
				cuts: [
					{
						key: "s",
						shotId: "S31",
						releaseId: "r31",
						reason: "审核通过，商品可见",
					},
				],
				gaps: [{ key: "x", reason: "时长不足" }],
			},
		},
	];
}
test("the same slot exposes eligibility and two independent reasons without auto-publishing", () => {
	const [a, b] = fixture();
	const { slots } = compareSelection(a, b);
	assert.equal(slots[0].preview.shotId, "S26");
	assert.equal(slots[0].preview.releaseId, null);
	assert.equal(slots[0].formal.shotId, "S31");
	assert.equal(slots[0].formal.eligibility, "published");
	assert.equal(slots[0].formal.reason, "审核通过，商品可见");
	assert.equal(slots[1].formal.reason, "时长不足");
	assert.equal(a.run.cuts[0].releaseId, "preview-S26");
});
test("a changed rule, a retimed transcript and an unpublished formal choice are refused", () => {
	const [a, b] = fixture();
	assert.throws(
		() => compareSelection(a, { ...b, rule: { ...b.rule, revision: 2 } }),
		/规则版本/,
	);
	b.run.input.words = [{ text: "多一句" }];
	assert.throws(() => compareSelection(a, b), /词稿/);
	b.run.input.words = [];
	b.run.cuts[0].releaseId = "preview-x";
	assert.throws(() => compareSelection(a, b), /未发布/);
});
