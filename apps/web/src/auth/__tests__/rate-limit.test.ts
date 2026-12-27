import { describe, expect, test } from "bun:test";
import { authLimitDecision, createLocalRateLimiter } from "../rate-limit";

describe("local rate-limit fallback", () => {
	test("bounds optional-service routes when Redis is not configured", async () => {
		let now = 1_000;
		const limit = createLocalRateLimiter({
			limit: 2,
			windowMs: 1_000,
			now: () => now,
		});

		expect(await limit("client-a")).toEqual({ success: true, limited: false });
		expect(await limit("client-a")).toEqual({ success: true, limited: false });
		expect(await limit("client-a")).toEqual({ success: false, limited: true });

		now += 1_001;
		expect(await limit("client-a")).toEqual({ success: true, limited: false });
	});
});

test("auth limits expose a positive retry delay only for blocked requests", () => {
	const times = { now: 1_000, reset: 2_001 };
	expect(authLimitDecision({ success: true, ...times })).toEqual({
		allowed: true,
		retryAfter: null,
	});
	expect(authLimitDecision({ success: false, ...times })).toEqual({
		allowed: false,
		retryAfter: 2,
	});
	expect(authLimitDecision({ success: false, now: 2_002, reset: 2_001 }).retryAfter).toBe(1);
});
