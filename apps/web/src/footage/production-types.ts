export type Pin = { id: string; revision: number };
export type ShotSlot = {
	key: string;
	startTicks: number;
	durationTicks: number;
	query: string;
	purpose: string;
	caption: string;
	claim: string;
	locked: boolean;
};
export type CreativeKind =
	"template" | "rule" | "component" | "style" | "voice" | "rights" | "tracks";
export type AssetBody = {
	layers?: {
		kind: string;
		mediaSha256: string;
		text: string;
		startTicks: number;
		durationTicks: number;
		trimStart: number;
	}[];
	slots: ShotSlot[];
	notes: string;
	referenceId: string;
	style?: { font: string; size: number; y: number; color: string } | null;
	component?: {
		kind: "layer" | "text" | "price";
		parameter: string;
		sourceRef: string;
		renderedReleaseId: string;
	} | null;
	grant?: {
		assetRef: string;
		authorizationRef: string;
		scope: string;
		expiresAt: number;
	} | null;
};
export type CreativeAsset = Pin & {
	name: string;
	kind: CreativeKind;
	content: AssetBody;
	at: number;
	sha256: string;
};
export type AssetSummary = Omit<CreativeAsset, "content"> & {
	slotCount: number;
	referenceId: string;
};
export type ProductionCut = {
	key: string;
	elementId: string;
	releaseId: string;
	shotId: string;
	sourceId: string;
	startTicks: number;
	durationTicks: number;
	trimStart: number;
	caption: string;
	locked: boolean;
	keepOriginalAudio: boolean;
	reason: string;
};
export type ProductionSummary = Pin & {
	projectId: string;
	projectRevision: number;
	name: string;
	mode: string;
	rule: Pin;
	at: number;
	cuts: number;
	gaps: number;
	status: string;
};
export type Production = {
	run: Omit<ProductionSummary, "cuts" | "gaps" | "name" | "mode" | "rule"> & {
		cuts: ProductionCut[];
		gaps: { key: string; reason: string }[];
		input: {
			name: string;
			mode: string;
			rule: Pin;
			parameters: Record<string, string>;
			baseTask: string;
			productId: string;
		};
		requestHash: string;
		delivery?: {
			videoName: string;
			exportRef: string;
			projectRevision: number;
			issues: string[];
		} | null;
		external: Record<string, { state: string; outputRef: string }>;
	};
	rule: CreativeAsset;
	assets: CreativeAsset[];
	events: Array<{ revision: number; status: string; at: number }>;
};
