// The Schedule freshness alert is DEMAND-GATED (2026-12-05): the durable full-season copy only refreshes when an
// app asks for it, so in the off-season it ages with ESPN healthy. Stale alone must not page; stale + a recent
// failed app refresh must.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeScheduleFreshness } from "../src/index.ts";

const H = 3600_000;
const now = Date.parse("2026-12-05T18:00:00Z");
const ago = (h: number) => new Date(now - h * H).toISOString();

test("no saved copy yet is not a failure", () => {
	assert.equal(judgeScheduleFreshness(undefined, null, now).status, "ok");
	assert.match(judgeScheduleFreshness(null, null, now).detail, /not yet warmed/);
});

test("a copy refreshed within 24h is fine", () => {
	const r = judgeScheduleFreshness(ago(5), null, now);
	assert.equal(r.status, "ok");
	assert.equal(r.detail, "refreshed 5h ago");
});

test("an old copy nobody asked to refresh does NOT page (the off-season case)", () => {
	const r = judgeScheduleFreshness(ago(72), null, now);
	assert.equal(r.status, "ok");
	assert.match(r.detail, /refreshed 72h ago; no failed refresh since/);
});

test("an old copy plus a recent failed app refresh pages", () => {
	const r = judgeScheduleFreshness(ago(30), { at: ago(2), detail: "/scoreboard upstream 403" }, now);
	assert.equal(r.status, "fail");
	assert.match(r.detail, /last refreshed 30h ago, and an app request 2h ago could not refresh it \(\/scoreboard upstream 403\)/);
});

test("a failure from BEFORE the copy was saved doesn't count (a later refresh succeeded)", () => {
	assert.equal(judgeScheduleFreshness(ago(30), { at: ago(40), detail: "x" }, now).status, "ok");
});

test("a failure older than 24h stops paging once nobody has asked again", () => {
	assert.equal(judgeScheduleFreshness(ago(80), { at: ago(26), detail: "x" }, now).status, "ok");
});

test("a fresh copy is fine even with a recent failure (a later request succeeded)", () => {
	assert.equal(judgeScheduleFreshness(ago(1), { at: ago(3), detail: "x" }, now).status, "ok");
});
