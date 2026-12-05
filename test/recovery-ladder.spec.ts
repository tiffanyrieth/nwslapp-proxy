// The proxyAndCache RECOVERY LADDER (2026-08-10), proven end-to-end with mocked ESPN outbound
// fetches. Why this file breaks the "route guards only" convention of index.spec.ts: the ladder
// only executes during a real ESPN failure, which live curl verification can't produce on demand —
// fetchMock is the ONLY way to prove the 502→retry→snapshot chain deterministically.
import {
	env,
	createExecutionContext,
	waitOnExecutionContext,
	fetchMock,
} from "cloudflare:test";
import { describe, it, expect, beforeAll, afterEach } from "vitest";
import worker, { contentGetJSON } from "../src/index";

const IncomingRequest = Request<unknown, IncomingRequestCfProperties>;
const ESPN = "https://site.api.espn.com";
const SB_PATH = "/apis/site/v2/sports/soccer/usa.nwsl/scoreboard";

const scoreboardBody = JSON.stringify({ events: [] });
// These cases exercise the DIRECT ESPN path, so they use the match watcher's service-binding host
// (`proxy`), which bypasses the shared ESPN fetcher exactly as in production. The shared fetcher's own
// interplay with this ladder is covered in espn-fetcher.spec.ts.
const PROXY = "https://proxy";

/** Drive the worker with waitUntil completion (the snapshot write rides ctx.waitUntil). */
async function get(url: string): Promise<Response> {
	const request = new IncomingRequest(url);
	const ctx = createExecutionContext();
	const response = await worker.fetch(request, env, ctx);
	await waitOnExecutionContext(ctx);
	return response;
}

beforeAll(() => {
	fetchMock.activate();
	fetchMock.disableNetConnect();
});

afterEach(() => {
	fetchMock.assertNoPendingInterceptors();
});

describe("proxyAndCache recovery ladder", () => {
	it("step 1: a failed _cb recompute recovers via one un-busted retry", async () => {
		// The busted fetch (what ESPN chokes on under live load) 502s…
		fetchMock
			.get(ESPN)
			.intercept({ path: (p) => p.startsWith(SB_PATH) && p.includes("_cb=") })
			.reply(502, "espn recompute failed");
		// …the un-busted retry answers from ESPN's own cache.
		fetchMock
			.get(ESPN)
			.intercept({ path: (p) => p.startsWith(SB_PATH) && !p.includes("_cb=") })
			.reply(200, scoreboardBody, { headers: { "Content-Type": "application/json" } });

		const res = await get(`${PROXY}/scoreboard?dates=20260810&limit=500`);
		expect(res.status).toBe(200);
		expect(res.headers.get("X-Proxy-Cache")).toBe("MISS");
		expect(await res.text()).toBe(scoreboardBody);
	});

	it("steps 3-4: a hard ESPN outage serves the last-known-good snapshot; scoreboard falls to an empty-200 floor", async () => {
		// No snapshot yet + total outage (busted AND retry fail). SCOREBOARD never 502s (2026-09-15
		// storm fix, step 3.6): with no snapshot for this feed it serves a valid EMPTY 200 so callers
		// (app + watcher) degrade instead of erroring — a watcher 502 storm is what tripped ESPN's WAF.
		fetchMock
			.get(ESPN)
			.intercept({ path: (p) => p.startsWith(SB_PATH) })
			.reply(502, "down")
			.times(2); // busted attempt + un-busted retry
		const bare = await get(`${PROXY}/scoreboard?dates=20260810&limit=500&_cb=1`);
		expect(bare.status).toBe(200);
		expect(bare.headers.get("X-Proxy-Cache")).toBe("STALE");
		expect(await bare.json()).toEqual({ events: [] });

		// One successful (busted) fetch writes the snapshot under the normalized key…
		fetchMock
			.get(ESPN)
			.intercept({ path: (p) => p.startsWith(SB_PATH) })
			.reply(200, scoreboardBody, { headers: { "Content-Type": "application/json" } });
		const warm = await get(`${PROXY}/scoreboard?dates=20260810&limit=500&_cb=2`);
		expect(warm.status).toBe(200);

		// …then a total outage on a NEW busted URL (unique edge key → no HIT, no stale copy)
		// still returns data: the snapshot, marked STALE, with the short 30s client TTL.
		fetchMock
			.get(ESPN)
			.intercept({ path: (p) => p.startsWith(SB_PATH) })
			.reply(502, "down")
			.times(2);
		const snap = await get(`${PROXY}/scoreboard?dates=20260810&limit=500&_cb=3`);
		expect(snap.status).toBe(200);
		expect(snap.headers.get("X-Proxy-Cache")).toBe("STALE");
		expect(snap.headers.get("Cache-Control")).toBe("public, max-age=30");
		expect(await snap.text()).toBe(scoreboardBody);
	});

	it("step 3.5: a failed scoreboard request with no snapshot of its own gets this colo's full-season snapshot", async () => {
		// A successful full-season (year-mode) fetch writes the canonical full-season snapshot…
		const yr = new Date().getUTCFullYear();
		const season = JSON.stringify({ events: [{ id: "3501" }, { id: "3502" }] });
		fetchMock
			.get(ESPN)
			.intercept({ path: (p) => p.startsWith(SB_PATH) && p.includes(`dates=${yr}`) })
			.reply(200, season, { headers: { "Content-Type": "application/json" } });
		const warm = await get(`${PROXY}/scoreboard?dates=${yr}&limit=1000`);
		expect(warm.status).toBe(200);

		// …then a different scoreboard request (no snapshot of its own) hits a total outage.
		fetchMock
			.get(ESPN)
			.intercept({ path: (p) => p.startsWith(SB_PATH) })
			.reply(502, "down")
			.times(2); // busted attempt + un-busted retry
		const res = await get(`${PROXY}/scoreboard?seasontype=2`);
		expect(res.status).toBe(200);
		expect(res.headers.get("X-Proxy-Cache")).toBe("STALE");
		const body = (await res.json()) as { events: { id: string }[]; proxyCachedAsOf?: string };
		expect(body.events.map((e) => e.id)).toEqual(["3501", "3502"]);
		// Served by step 3.5 (the per-colo snapshot), not step 3.6 (the KV last-good adds this marker).
		expect(body.proxyCachedAsOf).toBeUndefined();
	});
	it("a failed NWSL full-season refresh is recorded for the demand-gated Schedule freshness check", async () => {
		// The Schedule freshness alert pages only when an app ASKED for the season and the refresh failed
		// (2026-12-05), so that moment must be recorded. A year nothing else in this file loads, so no edge copy.
		const yr = new Date().getUTCFullYear() - 3;
		fetchMock
			.get(ESPN)
			.intercept({ path: (p) => p.startsWith(SB_PATH) && p.includes(`dates=${yr}`) })
			.reply(403, "blocked")
			.times(2); // busted attempt + un-busted retry
		const res = await get(`${PROXY}/scoreboard?dates=${yr}&limit=1000`);
		expect(res.status).toBe(200); // the ladder still serves something
		const rec = await contentGetJSON<{ at: string; detail: string }>(env, undefined, "sched-refresh-fail:usa.nwsl");
		expect(rec?.detail).toBe("/scoreboard upstream 403");
		expect(Date.now() - Date.parse(rec?.at ?? "")).toBeLessThan(60_000);
	});
});
