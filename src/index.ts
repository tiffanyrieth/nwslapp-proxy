/**
 * nwslapp-proxy — NWSLApp's ESPN caching proxy (V2 milestone 0.2.0).
 *
 * The core routes are transparent caching pass-throughs of ESPN's unofficial NWSL
 * endpoints: `GET /scoreboard` (the full-season fixture list) and `GET /summary`
 * (one match's rich detail, added in 0.3.1). Each forwards to ESPN, caches the
 * response at the edge, and fans out — so one upstream ESPN call serves every
 * app instance ("poll once, fan out"). Alongside them sit enriched endpoints that
 * add data ESPN doesn't carry (e.g. `/roster` last-known-good, and `/weather`, a
 * past match's historical kickoff temperature from Open-Meteo — see weather.ts).
 *
 * Response bodies are returned UNCHANGED (transparent pass-through), so the iOS
 * app's existing `Scoreboard` / `MatchSummary` decoders need zero changes.
 * Normalization is a later milestone. Caching uses the Workers Cache API (no KV
 * namespace), with a per-route, match-state-aware TTL (see chooseScoreboardTTL /
 * chooseSummaryTTL).
 *
 * Scope is still deliberately tiny: teams, roster, and standings continue to hit
 * ESPN directly from the app.
 */

import {
	runBracketTick,
	forceCloseActiveRound,
	handleBracketAdmin,
	ROSTER_GOOD_MIN,
	fetchStatsReport,
	fetchTeamAbbrs,
	fetchRosterResilient,
	mapEspnRosterAthletes,
	STATS_BACKOFF_PREFIX,
	type BracketEnv,
} from "./bracket-engine.ts";
import { buildHeadshotMap, handleHeadshots, normalizeName } from "./headshots.ts";
import { moderateSnapshotBatch, carryForwardVerdicts, IMGMOD_MODEL, IMGMOD_BATCH } from "./social-moderation.ts";
import {
	APIFY_ITEM_FIELDS,
	IMAGE_COPY_BATCH,
	IMAGE_COPY_CONCURRENCY,
	IMAGE_COPY_DEADLINE_MS,
	IMAGE_COPY_MAX_BATCHES,
	IMAGE_COPY_PARALLEL_BATCHES,
	acceptableImage,
	apifyWebhooksParam,
	applyImageCopies,
	chunk,
	isRetrySlot,
	mapLimit,
	nextPool,
	parseApifyWebhook,
	planImageCopies,
	resizedSource,
	retryPlan,
	stampAt,
	type Pool,
	type SnapshotStamp,
} from "./ig-scrape.ts";
import {
	buildMatchAnalytics,
	emptySeason,
	foldMatchIntoSeason, playerMatchLog,
	type AsaGame,
	type AsaGameXg,
	type AsaPlayer,
	type AsaPlayerXg,
	type AsaTeam,
	type AsaDepth,
	type AsaGkXg,
	type AsaGplusRow,
	type AsaShot,
	type AsaXpass,
	type DefAction,
	asaGameFor,
	joinCoreShots,
	matchTeams,
	type AnalyticsIndex,
	planAnalyticsBuilds,
	type MatchAnalytics,
	type TeamSeasonAnalytics,
} from "./match-analytics.ts";
import {
	FEED_REFRESH_MS,
	FeedHttpError,
	conditionalHeaders,
	healthAfterFailure,
	healthAfterSuccess,
	isDeadFeed,
	isFeedDue,
	parseRetryAfter,
	validatorsOf,
	type FeedHealth,
	type FeedValidators,
} from "./feed-polite.ts";
import {
	STATS_ESPN_BLOCK_KEY,
	STATS_ESPN_BLOCK_MS,
	nextEspnCopy,
	planStatsRefresh,
	readNumber,
	readResolvedTeamStats,
	readTeamStatsCopies,
	resolveTeamStats,
	writeStats,
	type SettledMatch,
	type TeamStatsCopy,
	STATS_REFRESH_AFTER_KICKOFF_MS,
} from "./team-stats-store.ts";
import {
	BEAT_SEED,
	NEWS_FEED_SEED,
	MAX_BEAT_PER_CLUB,
	applyBeatChanges,
	beatSourcesFor,
	isValidBeatList,
	isValidNewsFeeds,
	parseBeehiivArchive,
	parseWpJsonPosts,
	sourceTier,
	titlePasses,
	type BeatSource,
	type NewsFeedSource,
	type RawItem,
	type SourceTier,
} from "./club-beat.ts";
import {
	PODCAST_SEED,
	MAX_PODCASTS_PER_CLUB,
	MAX_EPISODES_PER_SHOW,
	PODCAST_INACTIVE_DAYS,
	parsePodcastRSS,
	normalizeDuration,
	normalizeForMatch,
	routeEpisode,
	applyPodcastChanges,
	isValidPodcastList,
	showLinks,
	type PodcastShow,
	type PodcastEpisode,
} from "./podcasts.ts";
import { adminAuthed, adminGate, adminRealm, safeEqual, type AdminAuthEnv } from "./admin-auth.ts";
import { handleAnalyticsAdmin, computeMetrics } from "./analytics-admin.ts";
import { ADMIN_PORTAL_HTML } from "./admin-portal.ts";
import {
	runRosterTruth,
	readRosterTruthReport,
	readVerdicts,
	readOverrides,
	writeOverrides,
	applyOverrides,
	activeOverrides,
	overrideExpiry,
	applyAutoRulings,
	pendingAdjudications,
	OVERRIDE_TTL_DAYS,
	type OverrideMap,
	type RosterOverride,
	type AutoRuling,
} from "./roster-truth.ts";
import {
	handleKnowHerAdmin,
	computeEligiblePlayers,
	readFeaturedIds,
	pickWeeklyFeatured,
	filterPoolByTeams,
	publishKnowHerPool,
	stageKnowHerCandidate,
	readKnowHerCandidate,
	stageBioCandidate,
	readBioCandidate,
	stageVerifiedCandidate,
	publishVerifiedPool,
	isoWeekKey,
	KNOWHER_POOL_KEY,
	type KnowHerPool,
	type KnowHerEnv,
} from "./knowher.ts";
import {
	publishTriviaPool,
	stageTriviaCandidate,
	readTriviaCandidate,
	resolveRound,
	sliceFlatPool,
	parseEditionKey,
	DEFAULT_GROUP_CONFIG,
	TRIVIA_POOL_V2_KEY,
	type TriviaPoolDoc,
	type TriviaQuestion,
	type TriviaEnv,
} from "./trivia.ts";
import { handleQuizResults } from "./quiz-results.ts";
import { handlePredictCommunity } from "./predict-community.ts";
import { handleWeather } from "./weather.ts";
import { attendanceSweep, enrichSummaryAttendance, handleAdminAttendance } from "./attendance.ts";
import { handlePlayoffOverride } from "./playoff-override.ts";
import { classifyScoreboardDates, utcYmd } from "./scoreboard-dates.ts";
import {
	exchangeAuthorizationCode,
	storeAppleRefreshToken,
	readAppleRefreshToken,
	revokeRefreshToken,
	type AppleAuthEnv,
} from "./apple-auth.ts";

// Forced-update version gate (served at GET /config). To force everyone onto a newer TestFlight
// build, raise MIN_APP_BUILD (the integer the app compares against its CFBundleVersion) and redeploy.
// MIN_APP_VERSION is the informational marketing string.
//
// ⚠️ DEPLOY ORDER IS THE WHOLE RISK: raise this ONLY once the target build is LIVE AND INSTALLABLE on
// TestFlight. Deploying ahead of the build walls every user below it — including the owner's own
// device — with nowhere to go. It is a manual FLOOR and must never auto-track the latest build
// (see docs/versioning.md).
//
// 2026-07-31: 21 → 31, the FIRST raise since introduction. Retires builds ≤30 (28 was known-broken);
// until now the gate had never fired for anyone.
const MIN_APP_VERSION = "0.4.5";
const MIN_APP_BUILD = 31;

// Fan Zone card ordering — the owner's re-merchandising lever (2026-08-27). The app's Home
// carousel reads `fanZoneOrder` from /config; the value lives in KV so flipping it (e.g.
// promoting The Bracket in the offseason) needs NO deploy and NO app update. Managed via the
// Access-gated GET /admin/fanzone-order (?set=csv | ?clear=1). Absent/invalid → /config omits
// the field and the app uses its built-in default order. The ids are the cross-repo contract
// with HomeView's FanGame mapping — never rename them.
const FANZONE_ORDER_KEY = "config:fanzone_order";

// Fan Zone KILL-SWITCH — the owner's "pull a game" lever (2026-09-17). Games listed here are
// removed ENTIRELY from the app's Home Fan Zone shelf (app FanZoneVisibilityConfig drops the
// card + its only entry point) until un-hidden. This is a DELIBERATE operator override for a
// crowd-dependent game (e.g. The Bracket, which only works with enough active users) — NOT the
// reversed auto-hide-when-empty (a dormant game keeps its card, always-visible ruling). Managed
// on the same Access-gated /admin/fanzone-order page (?hide=csv | ?show=1). Absent/invalid →
// /config omits `hiddenGames` and the app hides nothing (fail open). Same cross-repo id contract.
const FANZONE_HIDDEN_KEY = "config:fanzone_hidden";

// The schedule-derived Know Her Game calendar (2026-09-14, src/khg-calendar.ts): which biweekly KHG
// drop Mondays are PAUSED (no NWSL fixture in the round's 14-day window — offseason, World Cup, Olympics,
// international windows, the June block) and when the season ends. Served on /config (`khgCalendar`) so
// the phone's Tier-1 nudge and this proxy's Monday publish obey ONE calendar; the anchor is frozen per
// season in KV and compared against the compiled constant (drift is loud). Owner override page:
// GET /admin/khg-calendar. ⚠️ KHG_COMPILED_ANCHOR must equal scripts/assemble_knowher_prompt.mjs
// SEASON_ANCHOR and the app's FanZoneCadence.seasonAnchor — bump all three each season.
const KHG_COMPILED_ANCHOR = "2026-03-09";
const FANZONE_GAME_IDS = ["predict", "knowHer", "trivia", "bracket"] as const;

const ESPN_SCOREBOARD =
	"https://site.api.espn.com/apis/site/v2/sports/soccer/usa.nwsl/scoreboard";
const ESPN_SUMMARY =
	"https://site.api.espn.com/apis/site/v2/sports/soccer/usa.nwsl/summary";

// The KHG calendar's ESPN fetcher, passed to loadKnowHerCalendar(env, fetchKHGCalendarEvents, …).
// ⚠️ RESTORED 2026-09-17: this definition was accidentally dropped by the /spotlight-cleanup commit
// (2d1a5a6) while both its usages (/config + /admin/khg-calendar) remained, so `GET /config` threw
// `ReferenceError: fetchKHGCalendarEvents is not defined` and 500'd from the 2026-09-16 deploy onward
// — invisible because the app fails OPEN on /config (no forced-update/lever sync, no user error).
// ⚠️ Uses the YEAR-ONLY `dates=YYYY` shape: the hyphenated `dates=A-B` RANGE form (what the original
// used) is DEAD — ESPN 400s it since 2026-09-16 (docs/backend.md). Called at most once per 6h
// calendar-cache miss (loadKnowHerCalendar TTL); loadKnowHerCalendar catches any throw and fails open.
async function fetchKHGCalendarEvents(year: number): Promise<KHGCalendarEvent[]> {
	const r = await fetch(`${ESPN_SCOREBOARD}?dates=${year}&limit=1000`, {
		headers: { "User-Agent": ESPN_UA, Accept: "application/json" },
	});
	if (!r.ok) throw new Error(`scoreboard ${year} ${r.status}`);
	const json = (await r.json()) as { events?: Array<{ date?: string; season?: { slug?: string } }> };
	return (json.events ?? []).map((ev) => ({ date: ev.date, seasonSlug: ev.season?.slug ?? null }));
}

/** GET /admin/khg-calendar — the owner's calendar hatch. (Restored 2026-10-28: the 9/15 /spotlight cleanup
 *  (12fb928) deleted this handler while the route still called it, so the page threw a ReferenceError.) No param = show the derived calendar + overrides;
 *  ?pause=YYYY-MM-DD / ?live=YYYY-MM-DD add a forced Monday; ?unpause= / ?unlive= remove one; ?anchor= pins
 *  the Week-1 Monday; ?clear=1 drops every override; ?recompute=1 forces a fresh derivation now. Every
 *  action is a GET link so the whole lever works from the portal tab, like /admin/fanzone-order. */
async function handleKHGCalendarAdmin(url: URL, request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: true },
		(kind, detail) => emitDiag(env, ctx, kind, detail));
	if (gate) return gate;
	const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	const isYMD = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);
	const p = url.searchParams;
	const actionKeys = ["pause", "live", "unpause", "unlive", "anchor"];
	let status = "Know Her Game calendar";
	let override = await readKHGOverride(env);
	if (p.get("clear") === "1") {
		override = {};
		await writeKHGOverride(env, override);
		status = "Overrides cleared — the calendar is purely schedule-derived again.";
		emitDiag(env, ctx, "khgCalendarOverrideSet", "cleared");
	} else if (actionKeys.some((k) => isYMD(p.get(k)))) {
		const paused = new Set(override.forcePaused ?? []);
		const live = new Set(override.forceLive ?? []);
		const pause = p.get("pause"), forceLive = p.get("live"), unpause = p.get("unpause"), unlive = p.get("unlive"), anchor = p.get("anchor");
		if (isYMD(pause)) { paused.add(pause); live.delete(pause); }
		if (isYMD(forceLive)) { live.add(forceLive); paused.delete(forceLive); }
		if (isYMD(unpause)) paused.delete(unpause);
		if (isYMD(unlive)) live.delete(unlive);
		await writeKHGOverride(env, { forcePaused: [...paused], forceLive: [...live], anchor: isYMD(anchor) ? anchor : override.anchor });
		override = await readKHGOverride(env);
		status = `Override saved: ${JSON.stringify(override)}`;
		emitDiag(env, ctx, "khgCalendarOverrideSet", JSON.stringify(override).slice(0, 120));
	} else if (actionKeys.some((k) => p.has(k))) {
		status = "Invalid date — use YYYY-MM-DD (a Monday). Nothing changed.";
	}
	const force = p.get("recompute") === "1" || p.has("clear") || actionKeys.some((k) => p.has(k));
	const cal = await loadKnowHerCalendar(env, fetchKHGCalendarEvents, KHG_COMPILED_ANCHOR, new Date(),
		(kind, detail) => emitDiag(env, ctx, kind, detail), force);
	const thisMonday = khgYMD(khgMondayStart(new Date()));
	const rows = cal ? cal.pausedMondays.map((m) => `<li><code>${m}</code> paused · <a href="/admin/khg-calendar?live=${m}">force live</a></li>`).join("") : "";
	const calBlock = cal
		? `<p>Anchor (Week-1 Monday, frozen this season): <span class="cur">${esc(cal.anchor)}</span>${cal.anchor !== KHG_COMPILED_ANCHOR ? ` <span class="warn">≠ compiled ${KHG_COMPILED_ANCHOR} — bump the constants</span>` : ""}<br>
Season end (first KHG drop after the last fixture): <span class="cur">${esc(cal.seasonEnd ?? "unknown — no fixtures loaded")}</span><br>
This Monday <code>${thisMonday}</code>: <span class="cur">${isKHGPausedMonday(cal, thisMonday) ? "PAUSED" : "live"}</span> · derived ${esc(cal.derivedAt)} · <a href="/admin/khg-calendar?recompute=1">recompute now</a></p>
<p>Paused drop Mondays (no NWSL fixture in the 14-day round window):</p><ul>${rows || "<li>none in the horizon</li>"}</ul>`
		: `<p class="warn">Calendar unavailable (derivation failed — see diagnostics). /config omits it; the app derives from its own schedule; the publish pass proceeds.</p>`;
	const page = `<!doctype html>
<html><head><meta charset="utf-8"><style>
body{background:#111;color:#ddd;font:14px -apple-system,sans-serif;padding:18px;max-width:680px}
a{color:#9ad} code{background:#1c1c1e;padding:1px 5px;border-radius:4px;font-size:12px}
.cur{color:#fff;font-weight:600} .ok{color:#8c8} .warn{color:#fc6} p,li{line-height:1.5}
</style></head><body>
<p class="ok">${esc(status)}</p>
${calBlock}
<p>Overrides: <code>${esc(JSON.stringify(override))}</code> · <a href="/admin/khg-calendar?clear=1">clear all</a></p>
<p>Force: <code>?pause=YYYY-MM-DD</code> · <code>?live=YYYY-MM-DD</code> · remove: <code>?unpause=</code> / <code>?unlive=</code> · pin anchor: <code>?anchor=YYYY-MM-DD</code>.
A paused Monday publishes nothing (the last edition stays live) and the app schedules no nudge for it. Apps pick changes up on their next launch (config cache ≤5 min).</p>
</body></html>`;
	return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// `/scoreboard?league=<slug>` serves any of these ESPN soccer competitions (women's)
// through the same cached pass-through. NWSL is the default when `league` is absent
// (so the existing app build keeps working). The slug is ALLOWLISTED server-side —
// we never forward an arbitrary `league` into an ESPN URL (SSRF / cache hygiene).
const SCOREBOARD_LEAGUES = new Set<string>([
	"usa.nwsl",                       // NWSL (default)
	"fifa.wwc",                       // FIFA Women's World Cup
	"fifa.w.olympics",                // Olympics (women)
	"fifa.shebelieves",               // SheBelieves Cup
	"fifa.friendly.w",                // Women's international friendlies (global)
	"concacaf.w.gold",                // Concacaf W Gold Cup (national teams)
	"concacaf.womens.championship",   // Concacaf W Championship (national teams, pre-2024)
	"uefa.weuro",                     // UEFA Women's Euro (national teams — Europe's powers)
	"uefa.w.nations",                 // UEFA Women's Nations League (national teams — Euro WC/Olympic path)
	"fifa.wworldq.uefa",              // FIFA Women's World Cup Qualifying — UEFA
	"afc.w.asian.cup",                // AFC Women's Asian Cup (national teams — Asia)
	"caf.w.nations",                  // Women's Africa Cup of Nations (national teams — Africa)
	"conmebol.america.femenina",      // Copa América Femenina (national teams — South America)
	"fifa.wwcq.ply",                  // FIFA Women's World Cup Qualifying — inter-confederation playoff
	"fifa.w.concacaf.olympicsq",      // Concacaf Women's Olympic Qualifying
	"global.pinatar_cup",             // Pinatar Cup (national-team invitational)
	"global.w.finalissima",           // Women's Finalissima (Euro champ vs Copa América champ)
	"concacaf.w.champions_cup",       // Concacaf W Champions Cup (CLUB: NWSL clubs vs Liga MX)
	"usa.nwsl.cup",                   // NWSL Challenge Cup (CLUB: one annual NWSL-vs-NWSL match)
]);
const scoreboardUpstream = (slug: string) =>
	`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/scoreboard`;
// `/summary?league=<slug>` mirrors the scoreboard's allowlisted-league pattern (same set — every
// slug we serve fixtures for can serve a match summary). NWSL stays the default so existing app
// builds and the watcher's pre-2026-08 lineup poll keep working unchanged. The cache key already
// forks per-league for free: proxyAndCache keys on the FULL incoming URL (query included), and
// strips `league` from the forwarded search before ESPN sees it.
const summaryUpstream = (slug: string) =>
	`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/summary`;

// Cache TTLs (seconds).
const LIVE_TTL = 30; // a match is in progress — keep scores/lineups fresh
// v2 (2026-09-15): the STATIC fixture list barely changes (a season's schedule drops ~3×/yr), so
// re-pulling the full-season `dates=` range every 5 min was ~288 ESPN pulls/day of a "schedule
// extraction" shape — a WAF trigger. Live freshness is NOT affected: `isLive`/`nearKickoff` below
// still return LIVE_TTL (30s), so an in-progress or about-to-start match tracks ESPN within ~30s.
// 1h cuts the full-season pull to ~24/day; the only cost is a schedule *change* taking up to 1h to
// appear, which is fine for something that changes a few times a year.
const SCOREBOARD_DEFAULT_TTL = 3600; // 1h — the static fixture list; live windows use LIVE_TTL
const SUMMARY_DEFAULT_TTL = 3600; // 1hr — safe fallback when summary state can't be read
const IMMUTABLE_TTL = 31536000; // 1yr — a SETTLED, COMPLETE match's data is final (see chooseSummaryTTL)
// A settled match whose record is still filling in (attendance lands hours-to-days late for some
// venues). Long enough to be nearly free, short enough that the number appears the same day.
const SUMMARY_PENDING_TTL = 21600; // 6h
// Past this, slow the re-check from 6h to weekly — but NEVER pin a zero as immutable. The old
// giveUp→IMMUTABLE promotion froze `attendance: 0` for a year on every match >14d old (the
// frozen-attendance regression, found 2026-08-09). Most NT matches never report attendance at
// all; the cold tier caps them at ~1 demand-driven fetch/week/colo, which is effectively free,
// while a figure that lands late (or a zero frozen by a past bug) still heals within a week.
// 14d → 30d (owner 2026-08-11): ESPN's Aug-2026 attendance ingestion ran late/never for weeks,
// so keep actively trying a full month. The attendanceSweep cron (attendance.ts) is the real
// engine now — it probes proactively instead of waiting for a visitor — but the demand tier
// keeps the same 30-day shape so the two mechanisms agree on what "still worth asking" means.
const SUMMARY_PENDING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30d
const SUMMARY_PENDING_COLD_TTL = 604800; // 7d — settled, old, still incomplete: re-check weekly
// Last-known-good snapshot lifetime (recovery-ladder step 3, see proxyAndCache). 24h: long enough
// to cover a full game day's ESPN outage, short enough that a rolled-over scoreboard window or a
// long-dead entry can't be served a week later.
const SNAPSHOT_TTL = 86400; // 24h
// DURABLE full-season last-good (2026-09-16). The Cache-API snapshot above is per-colo + 24h, so a
// multi-day ESPN outage let it expire and the schedule went fully blank (the 2026-09-16 incident). This
// is its cross-colo, non-expiring twin in KV: written (throttled) whenever a full-season `dates=YYYY`
// scoreboard fetch succeeds, read at recovery-ladder step 3.6 when the Cache-API snapshot has missed.
// Keyed per league so it covers NWSL AND every NT/cup slug. NO expirationTtl — it persists until a fresh
// good copy REPLACES it (owner's backup rule: a timer must never silently drop the last-good; the
// staleness ALERT in runSyntheticChecks, not a TTL, is what surfaces a copy that has gone stale). The
// schedule is static (changes ~3×/yr), so a days-old copy is a truthful degraded-but-present schedule.
const SCHED_KV_MIN_AGE_MS = 6 * 60 * 60 * 1000; // re-archive at most every 6h/key (~4 writes/day, far under the 1k/day account KV cap even across ~18 feeds)
const SCHED_STALE_ALERT_MS = 24 * 60 * 60 * 1000; // page if the NWSL full-season last-good hasn't refreshed in 24h (owner: schedule is low-urgency; per-surface thresholds tighten for fresher feeds like club news)
const schedSnapKey = (league: string, year: number): string => `sched-snap:${league}:${year}`;
interface SchedSnapRecord {
	fetchedAt: string; // ISO — surfaced to the app as proxyCachedAsOf; drives the staleness alert
	body: unknown; // the verbatim full-season scoreboard JSON
}

// DEMAND-GATED staleness (2026-12-05). The durable copy above is refreshed ONLY when an app asks for the full
// season, so in the off-season (nobody opens the schedule for a day) it ages past 24h with ESPN perfectly
// healthy, and the alert paged every day until someone opened the app. Age alone can't tell "nobody asked"
// from "ESPN stopped answering", so the alert now also needs a FAILED refresh: an app's full-season request
// whose ESPN fetch failed and fell back. That moment is recorded in the ContentStore (never KV: the 1k/day KV
// budget is reserved for live matches), at most once per isolate per SCHED_REFRESH_FAIL_RECORD_MS.
const SCHED_REFRESH_FAIL_KEY = "sched-refresh-fail:usa.nwsl";
const SCHED_REFRESH_FAIL_RECORD_MS = 10 * 60 * 1000;
let schedRefreshFailRecordedAt = 0;
interface SchedRefreshFail {
	at: string; // ISO time of the latest failed full-season refresh
	detail: string; // e.g. "/scoreboard upstream 403"
}

/** The Schedule-freshness row. FAIL only when the copy is past `staleMs` AND an app tried to refresh it after
 *  the copy was saved AND that failed attempt is itself recent (within `staleMs`), so a single failure doesn't
 *  page forever once ESPN recovers but nobody has asked again. Pure, so the rule is unit-tested. */
export function judgeScheduleFreshness(
	fetchedAt: string | null | undefined,
	lastFail: SchedRefreshFail | null | undefined,
	now: number,
	staleMs: number = SCHED_STALE_ALERT_MS,
): { status: "ok" | "fail"; detail: string } {
	const savedAt = fetchedAt ? Date.parse(fetchedAt) : NaN;
	if (!Number.isFinite(savedAt)) return { status: "ok", detail: "not yet warmed (no KV copy yet)" };
	const ageH = Math.floor((now - savedAt) / 3_600_000);
	if (now - savedAt <= staleMs) return { status: "ok", detail: `refreshed ${ageH}h ago` };
	const failAt = lastFail?.at ? Date.parse(lastFail.at) : NaN;
	if (Number.isFinite(failAt) && failAt > savedAt && now - failAt <= staleMs) {
		const failH = Math.floor((now - failAt) / 3_600_000);
		return {
			status: "fail",
			detail: `last refreshed ${ageH}h ago, and an app request ${failH}h ago could not refresh it (${lastFail?.detail ?? "ESPN failed"}). ESPN's full-season query is failing; serving the saved copy (users unaffected; investigate the source shape)`,
		};
	}
	return { status: "ok", detail: `refreshed ${ageH}h ago; no failed refresh since (nobody has needed a fresh copy, normal in the off-season)` };
}
// What we tell the CLIENT to cache, regardless of the (much longer) edge TTL. A device that pins a
// summary for a year is unreachable: no server-side fix can reach it, because the device never even
// asks. The edge still absorbs the load — a client revalidation is an edge HIT, not an ESPN fetch.
const CLIENT_MAX_TTL = 3600; // 1h
// ⚠️ CACHE-KEY EPOCH — bump to orphan every cached summary/scoreboard on deploy. The Cache API is
// PER-COLO, so a Worker can only delete from the colo that happened to serve its own request, and
// `workers.dev` has no zone to purge through the Cloudflare API. Changing the KEY invalidates
// globally instead, at the cost of one re-fetch per distinct URL. Bumped to 2 on 2026-07-31 to
// evict summaries frozen mid-suspension by the `post`-means-final bug below (WAS @ UTA sat pinned
// at 23' with attendance 0 for a year, 1.9 days in when it was found). Bumped to 3 on 2026-08-09
// to evict settled-zero summaries pinned IMMUTABLE by the 14-day give-up (and any re-pinned via
// ESPN's own stale CDN before /summary busted upstream) — the frozen-attendance regression.
const CACHE_EPOCH = "3";
const TEAM_VIDEOS_TTL = 7200; // 2hr (read-load pass 2026-09-02: raised 1h→2h to match the club-news KV floor
// CLUBNEWS_TTL below — club news is already 2h-bounded so this adds ZERO club-news staleness, only ~2h vs ~1h
// YouTube-upload freshness; ~2× fewer /team-videos hits. NOT higher: club news is demand-refreshed at 2h with
// no cron to align a longer TTL to, so >2h would stale breaking club news across the shared cache key.)

const YT_API = "https://www.googleapis.com/youtube/v3";
const UPLOADS_PER_TEAM = 15; // recent uploads per club (official API: same 1-unit quota at any size); the app applies the window (owner 2026-10-08; was 5)

// One verified video id per club, used only to RESOLVE the club's YouTube channel
// at runtime: videos.list(part=snippet) → snippet.channelId → uploads playlist
// ("UU" + channelId without its "UC" prefix). Reusing ids the app's seed already
// verified means no separate channel-id research, and the whole response is cached
// ~1h so this resolution is cheap. (If a seed video is deleted, that club silently
// yields no live cards until re-seeded — graceful, not fatal. A future tidy could
// bake in the resolved channel ids to drop this call.)
const TEAM_SEED_VIDEO: Record<string, string> = {
	LA: "bs3r9AbiAxk", BAY: "FCt8ZY3xocY", BOS: "fnwgebaTb9k", CHI: "dLiMB5XM8U4",
	DEN: "p0cvf5-1h3Y", GFC: "xx8slc-q3s0", HOU: "khgdvraSRkY", KC: "cJMSF_oajX0",
	NC: "j5NcGy3_WQc", ORL: "gxFfPHB0hxU", POR: "_37ruj00IQw", LOU: "h_upJQCPFDU",
	SD: "qI3vFXoOEQk", SEA: "1JwgDxClwPA", UTA: "CzlPKyGe1eI", WAS: "IdSPrFaTxco",
};

// ─────────────────────────────────────────────────────────────────────────────
// Club news — Home "Club News" (newsArticle cards, the green "NEWS" pill).
//
// Every followed club's OWN recent article-news on Home, as the iMessage/Slack
// link-preview model: headline + blurb + image + tap-out, deep-linked to the club's
// site. (Supersedes the old single-URL TEAM_ARTICLES, which only ever covered WAS —
// see git history: the OG→card mechanism always worked; the source list never grew.)
//
// MAINTENANCE — tiered discovery, in priority order:
//   1) rss   — the club's own RSS/Atom feed (WordPress `/feed/`, HubSpot
//              `/<blog>/rss.xml`, …). Cleanest: structured title/date/image, no
//              scraping. PREFER whenever a valid feed exists.
//   2) index — the club SSRs a news INDEX listing article links in the raw HTML. We
//              fetch it with BROWSER_UA, take the latest links under `articlePath`,
//              then OG-scrape each (fetchOG also reads JSON-LD `datePublished` — several
//              club platforms put the date there, not in a `<meta og:>` tag).
//   3) fallback — last resort for a club whose official site is bot-blocked, JS-only, or
//              carries no machine-readable date. Filters the curated NWSL outlet RSS
//              (NEWS_FEEDS) by club name. Honest: tagged sourceType "news" (press), not
//              "club". (Google News RSS was tried first but returns EMPTY to Cloudflare
//              Workers — datacenter IPs get a consent page — so any fallback source MUST
//              be Workers-reachable; the NEWS_FEEDS already are.)
//
// RESILIENCE / NO SILENT FAILURES: an rss/index club that yields 0 cards auto-falls
// back to the outlet fallback AND emits a `clubNewsFallback` diag event, so a broken official
// source is VISIBLE (never a silently-empty club). A club empty even after fallback
// emits `clubNewsEmpty`. The deploy-time health check (scripts/health_check_club_news.mjs)
// fails if ANY club returns 0. See buildClubNewsCards + emitDiag.
//
// TO ADD / FIX A CLUB (rebrand, domain move, or the health check flags it empty):
//   1. Probe with the browser UA:
//        curl -A "<BROWSER_UA>" https://<domain>/feed/        # valid RSS → `rss`
//        curl -A "<BROWSER_UA>" https://<domain>/<newsPath>   # SSRs article links → `index`
//      Neither (403 / JS-only / no date) → `fallback`.
//   2. `npm run healthcheck` — curls all 16, fails if any returns 0 articles.
//   NOTE: several clubs live on a PARENT/shared domain under a sub-path — keep the
//   prefix in BOTH `url` and `articlePath` (see HOU/UTA/ORL).
type ClubNewsSource =
	| { kind: "rss"; url: string }
	| { kind: "index"; url: string; articlePath: string }
	| { kind: "api"; url: string } // a club JSON news API (e.g. NC's SDP dapi) → items mapped directly
	| { kind: "fallback" };

const CLUB_NEWS: Record<string, ClubNewsSource> = {
	// ── Official RSS/Atom (dated, structured) ──
	BAY: { kind: "rss", url: "https://bayfc.com/feed/" },
	// /news/feed/ (2026-10-20): the site-wide /feed/ (301 → www) stopped carrying news — newest item June 2024,
	// so every item aged out and LOU's Club News went empty. The club's News Archive has its own current feed.
	LOU: { kind: "rss", url: "https://www.racingloufc.com/news/feed/" },
	SD: { kind: "rss", url: "https://sandiegowavefc.com/feed/" },
	WAS: { kind: "rss", url: "https://washingtonspirit.com/feed/" },
	// Angel City runs on HubSpot — its blog RSS lives under the /acfc-post blog path
	// (the /news page redirects there). Owner-confirmed Jun 2026.
	LA: { kind: "rss", url: "https://angelcity.com/acfc-post/rss.xml" },

	// ── SSR news index → scrape links → OG-scrape (date via JSON-LD on these platforms) ──
	KC: { kind: "index", url: "https://www.kansascitycurrent.com/news", articlePath: "/news/" },
	// Denver's WordPress /feed/ is only the default "Hello world!" stub, but its real news
	// lives at /news/ — articles nested under a category (/news/<cat>/<slug>/) on the www
	// host, dated via microdata (<meta itemprop="datePublished"> / <time>). Owner-flagged
	// Jun 2026 (don't use /feed/).
	DEN: { kind: "index", url: "https://www.denversummitfc.com/news/", articlePath: "/news/" },
	// NC Courage is a Next.js/RSC site whose HTML carries NO article list (js-rendered), but its
	// SDP `dapi` JSON API IS Worker-reachable and has everything inline → mapped directly by
	// clubApiCards. (Found via the browser network tab, 2026-08; the /news HTML is a bot-shell.)
	NC: { kind: "api", url: "https://www.nccourage.com/api/dapi/selection/latest-news" },
	// POR (Portland/Webflow) is configured `index`, but LIVE it returns 0 and auto-falls-back to
	// press: thorns.com serves the Worker's DATACENTER IP a JS-shell (no FinSweet data) even
	// though residential IPs get the full SSR. So extractIndexDates works ONLY when fed the real
	// HTML — POR needs the app-side device-IP fetch (dynamic fallback, Phase 2b), same as CHI.
	POR: { kind: "index", url: "https://www.thorns.com/news", articlePath: "/news/" },
	SEA: { kind: "index", url: "https://www.reignfc.com/news", articlePath: "/news/" },
	// These three live on a shared PARENT domain under a club sub-path (owner-confirmed
	// Jun 2026), NOT their own *.com — keep the sub-path in url AND articlePath:
	// HOU under the Houston Dynamo site, UTA on the RSL platform, ORL under Orlando City.
	HOU: { kind: "index", url: "https://www.houstondynamofc.com/houstondash/news/", articlePath: "/houstondash/news/" },
	UTA: { kind: "index", url: "https://www.rsl.com/utahroyals/news/", articlePath: "/utahroyals/news/" },
	ORL: { kind: "index", url: "https://www.orlandocitysc.com/pride/news/", articlePath: "/pride/news/" },

	// GFC (Gotham/Sanity): article pages have NO machine date, but each index card shows a
	// visible "August 2, 2026" that extractIndexDates reads → promoted from fallback to index
	// (2026-08 audit — verified live).
	GFC: { kind: "index", url: "https://www.gothamfc.com/news", articlePath: "/news/" },
	// BOS (Boston/Shopify): Shopify auto-generates a per-blog Atom feed — the press blog is
	// dated + structured (2026-08 audit — verified live). Promoted from fallback to rss.
	BOS: { kind: "rss", url: "https://bostonlegacyfc.com/blogs/press.atom" },

	// CHI: chicagostars.com/feed/ IS a valid dated WordPress RSS from a residential IP, but the
	// Worker's datacenter IP is IP/ASN-blocked (BROWSER_UA doesn't help). Left as `rss` on
	// PURPOSE: the Worker keeps trying (fails → press fallback), so the moment CHI stops blocking
	// this auto-promotes to official with no change. Meanwhile the app's DEVICE-IP fallback
	// (dynamic, Phase 2b) fetches this same feed from a residential IP and POSTs it to
	// /club-news/normalize — so CHI followers get official news now, and it self-heals later.
	CHI: { kind: "rss", url: "https://www.chicagostars.com/feed/" },
};

// A desktop-browser UA so article fetches get the full SSR'd HTML (with OG tags)
// rather than a stripped bot page.
const BROWSER_UA =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36";

// ⚠️ ESPN bot rule: EVERY ESPN fetch needs the shared UA (ESPN 403s UA-less Worker fetches,
// 2026-08-04) — the constant + full story live in espn-ua.ts so no module can miss it again.
import { ESPN_UA, ESPN_HEADERS, PROXY_UA } from "./espn-ua.ts";
import type { CoreRelayEnv } from "./espn-core.ts";
import { decideNewDeviceAlert, hasActivityCounter, isNewInstall, isoWeekStartDay, NEW_DEVICE_DAILY_CAP, newDeviceAlertEnabled, newDeviceBaseline, osLine, type AnalyticsEvent, type NewDeviceAlertEnv } from "./new-device-alert.ts";
import { buildWatchSummariesEnvelope, parseWatchSummaryEntries, summaryUrlFor, WATCH_INTERNAL_HOST, type WatchSummaryResult } from "./watch-summaries.ts";
import { edgeTtlFor, type FetcherKind, type FetcherResult } from "./espn-fetcher.ts";
// The ESPN shared fetcher Durable Object (Option A, 2026-10-08) — exported from the main module so the
// runtime can instantiate it (wrangler.jsonc `durable_objects` binds ESPN_FETCHER to this class).
export { EspnFetcher } from "./espn-fetcher.ts";
// Non-live content state (Social snapshots, verdicts, previews, club news) — DO SQLite, never KV.
export { ContentStore } from "./content-store.ts";
// Image moderation runs inside its own Durable Object (30 s CPU, not the Worker's 10 ms) — 2026-10-20.
export { ModerationRunner } from "./moderation-runner.ts";
import type { ContentPut } from "./content-store.ts";
import {
	isPausedMonday as isKHGPausedMonday, loadKnowHerCalendar, mondayStart as khgMondayStart,
	readOverride as readKHGOverride, writeOverride as writeKHGOverride, ymd as khgYMD,
	type CalendarEvent as KHGCalendarEvent,
} from "./khg-calendar.ts";

// Bluesky AT Protocol PUBLIC API (keyless, no auth) — backs the Feed's
// reporter/league/team posts (and the team voices merged onto Home).
const BSKY_PUBLIC = "https://public.api.bsky.app/xrpc";
const BSKY_UA = "nwslapp-proxy/0.3 (+https://nwslapp-proxy.tiffany-rieth.workers.dev)";
const FEED_TTL = 900; // 15min — the Feed is conversational, fresher than Home's 1h
const POSTS_PER_HANDLE = 12; // recent posts pulled per account (app applies staleness)

/** Hang bound for /feed's upstream fetches (Bluesky author feeds, outlet RSS, OG scrapes).
 *  GENEROUS by design — these normally answer in 1-2s, so 8s only converts a HUNG connection
 *  into that one source sitting out THIS refresh (per-source isolation + a diag at the call
 *  site; the next refresh retries it fresh). It must never skip a merely-slow-normal source.
 *  Added 2026-08-16 after one hung upstream dragged a cold /feed build past the app's 60s
 *  client timeout (owner-approved: fix the hang class only, never blanket-ignore a source). */
const UPSTREAM_FETCH_MS = 8000;
// TRUE cancellation (AbortController), not a bare Promise.race: workerd allows ~6 concurrent
// outbound connections per invocation, so a hung upstream doesn't just cost itself — it
// STARVES the lane queue for healthy sources behind it. Abort actually frees the lane.
// (Proven during the 2026-08-16 Bluesky degradation: 16 hung bsky fetches at 50s+ made a
// 0.6s Guardian RSS "time out" purely from queueing. A race-only bound can't fix that.)
async function fetchBounded(url: string, init?: RequestInit): Promise<Response> {
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), UPSTREAM_FETCH_MS);
	try {
		return await fetch(url, { ...init, signal: ac.signal });
	} catch (e) {
		if ((e as Error)?.name === "AbortError") throw Object.assign(new Error(`upstream hang >${UPSTREAM_FETCH_MS}ms`), { name: "TimeoutError" });
		throw e;
	} finally {
		clearTimeout(timer);
	}
}
const isTimeout = (e: unknown): boolean => ["TimeoutError", "AbortError"].includes((e as Error)?.name ?? "");
/** Workers' hard per-invocation subrequest cap ("Too many subrequests by single Worker invocation")
 *  throws from fetch() — catch sites must surface it (`subrequestCapHit`), never swallow it. */
const isSubrequestCap = (e: unknown): boolean => /too many subrequests/i.test(String((e as Error)?.message ?? e));

// Claude Haiku relevance + team-tag (Step 2). Runs on the third-party Bluesky
// bucket — REPORTER and LEAGUE-OUTLET accounts (both post off-topic/non-NWSL and
// neither carries a team tag of its own). It gates relevance AND tags the team so a
// post about a followed club gets that club's color/label; off-topic + non-followed
// posts are dropped (decideFeedItem). Club-official and player accounts are the
// trusted FAST PATHS — they carry their own abbr and never touch the API. Each post
// is classified ONCE (verdict cached in KV by post id, ~7d); only never-seen posts
// hit Haiku on a miss. This bucket fails toward DROP when unjudged (no key / Haiku
// outage / unsure) — the club + player fast paths keep the feed populated.
const ANTHROPIC_API = "https://api.anthropic.com/v1/messages";
// Haiku 5.5 since 2026-10-08 (~6× cheaper than 4.5; side-by-side via /admin/selftest?do=classifier-compare
// agreed 88–97% with 4.5, the differences mostly 5.5 following the policy MORE closely).
const HAIKU_MODEL = "claude-haiku-5-5";
/** Effort for Haiku 5.5+ classifier calls (ignored for Haiku 4.5, which rejects the parameter). */
const CLASSIFIER_EFFORT = "medium"; // ~10% more output than "low" for steadier judgment — still fractions of a cent
/** Token usage of one classifier call — read by /admin/selftest?do=classifier-compare for cost math. */
type ClassifierUsage = { input_tokens?: number; output_tokens?: number };

/** One forced-JSON classifier call (social + news share it). Haiku 4.5 runs without thinking and
 *  rejects `effort`; Haiku 5.5+ think adaptively by default (thinking bills as output + counts toward
 *  max_tokens), so they get effort "low" — classification gains nothing from deep thinking — and a
 *  larger cap. A refusal or a truncated answer THROWS (callers emit haikuFailure + fail as designed). */
async function classifierCall(
	apiKey: string,
	model: string,
	content: string,
	schema: unknown,
	label: string,
	effort: string = CLASSIFIER_EFFORT,
): Promise<{ text: string; usage: ClassifierUsage }> {
	const legacy = model.startsWith("claude-haiku-4");
	const r = await fetch(ANTHROPIC_API, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"x-api-key": apiKey,
			"anthropic-version": "2023-06-01",
		},
		body: JSON.stringify({
			model,
			max_tokens: legacy ? 2048 : 8192,
			messages: [{ role: "user", content }],
			output_config: legacy
				? { format: { type: "json_schema", schema } }
				: { format: { type: "json_schema", schema }, effort },
		}),
	});
	if (!r.ok) throw new Error(`${label} ${r.status}`);
	const json = (await r.json()) as {
		stop_reason?: string;
		content?: Array<{ type?: string; text?: string }>;
		usage?: ClassifierUsage;
	};
	if (json.stop_reason === "refusal") throw new Error(`${label}: refused`);
	if (json.stop_reason === "max_tokens") throw new Error(`${label}: hit max_tokens`);
	const text = json.content?.find((b) => b.type === "text")?.text;
	if (!text) throw new Error(`${label}: no text block`);
	return { text, usage: json.usage ?? {} };
}
const HAIKU_BATCH = 20; // posts per Haiku call (one numbered list → array of verdicts)
const TAG_TTL = 7 * 24 * 3600; // a post's verdict is stable; cache it a week
const OG_FAIL_TTL = 24 * 3600; // a failed article-page OG fetch is retried at most once a day

// B3b — Instagram social pipe, LOAD-BALANCED across two scrape services (swapped 2026-08-14):
//   PLAYERS (→ Feed tab) = Apify sones/instagram-posts-scraper-lowcost ($0.30/1k items).
//     The cheap actor ignores postsPerProfile and returns ~12/profile; players only ever
//     serve 3/handle (capPerHandle), so the excess is harmless and cheap.
//     34 × ~12 × ~15 runs/mo ≈ 6,120 items ≈ $1.84/mo — inside Apify's free $5.
//     Budget cap: ~90 handles fit the free tier; MAX_PLAYER_HANDLES guards the ceiling.
//   CLUBS (16 handles → Home tab) = Bright Data Web Scraper API (free 5,000 records/mo,
//     recurring). BD DOES honor a per-profile cap: 16 × 6 × ~15 ≈ 1,440 records/mo = $2.16.
//     ⚠️ BD bills a record even when a handle returns EMPTY (renamed/dead account) — a stale
//     handle list silently eats the free quota, so empties emit diag (bdHandleEmpty).
//   Until BRIGHTDATA_TOKEN is set, clubs fall back to the Apify run (full all-handle scrape,
//   the pre-split behavior) so the split deploys without a flag day.
// TikTok (clockworks/tiktok-scraper, $3.70/1k, no rental) is DEFERRED but its id + mapper
// are kept ready. Apify API path uses "~" for the actor "/".
// We DON'T scrape on the user request path (an 80-account sync run is too slow and would
// risk a Worker timeout). Instead a CRON refreshes the card snapshot into KV; /feed and
// /team-videos just READ that snapshot — pinning scrape spend to ~1 run/cron regardless
// of app traffic. The app's staleness filter (Home 72h / Feed 7d) drops old posts
// client-side, so a mixed-age snapshot is fine to display.
const APIFY_API = "https://api.apify.com/v2/acts";
const APIFY_DATASETS_API = "https://api.apify.com/v2/datasets";
const APIFY_IG_ACTOR = "sones~instagram-posts-scraper-lowcost";
const APIFY_TIKTOK_ACTOR = "clockworks~tiktok-scraper"; // deferred; kept ready for re-enable
const SOCIAL_POSTS_PER_PROFILE = 4; // requested of Apify (ignored by the cheap actor — see above)
// Bright Data Web Scraper API (clubs). ASYNC: the cron POSTs /trigger with the club
// profile URLs + webhook delivery params; BD scrapes (~1–3 min) then POSTs the finished
// JSON to /brightdata-webhook, echoing BD_WEBHOOK_SECRET in the Authorization header.
const BRIGHTDATA_API = "https://api.brightdata.com/datasets/v3";
const BRIGHTDATA_IG_DATASET = "gd_lk5ns7kz21pck8jpis"; // Instagram Posts scraper dataset id
const BD_POSTS_PER_PROFILE = 6; // BD honors per-profile caps; 3/handle is the serve cap anyway
const MAX_POOL_HANDLES = 80; // per-RUN budget guardrail: ~90 fit Apify's $5 free tier; 80 leaves headroom
const MAX_PLAYER_HANDLES = 160; // TOTAL ceiling = 2 rotating pools × 80 (owner 2026-08-17); still a CEILING, never a target
// The cron has no incoming request to derive its own origin from, so the webhook endpoint
// base is pinned here (workers.dev origin; update if the worker ever moves to a custom domain).
const PROXY_PUBLIC_ORIGIN = "https://nwslapp-proxy.tiffany-rieth.workers.dev";
// SPLIT snapshot keys: clubs and players have DIFFERENT writers (Apify = the cron itself;
// BD = the webhook, minutes later), so each side owns a KV key — two writers on one key
// would race. The legacy combined key remains a read-only fallback until both exist.
const SOCIAL_CACHE_KEY = "social-cards-v1"; // legacy combined snapshot (read fallback only)
const SOCIAL_CLUB_KEY = "social-cards-club-v1"; // written by the Bright Data webhook
const SOCIAL_PLAYER_KEY = "social-cards-player-v1"; // written by the Apify cron path
const SOCIAL_CACHE_TTL = 3 * 24 * 3600; // 3d KV safety net — the every-2-day cron refreshes well within it

// Social (reporter + league-outlet) Bluesky classifier. These accounts post
// off-topic too, so each post is gated AND team-tagged: isNWSL (strict — false
// for non-NWSL incl. men's soccer, foreign leagues, personal/off-topic), teams[]
// (the NWSL clubs it's primarily about; [] for genuinely league-wide), and
// leagueNews (a HIGH bar — true only for real league-wide NWSL news, not general
// reporter chatter/opinion). The keep/drop + tag rule lives in decideFeedItem,
// which fails toward DROP when a post is unjudged (fixes the old fail-open leak).
const SOCIAL_POLICY = `You are filtering and tagging Bluesky posts for an NWSL (US National Women's Soccer League) fan app. The posts come from soccer reporters/journalists and NWSL media/league accounts, who also post off-topic things (other sports, foreign leagues, men's soccer, personal life, general chatter).

For each post (handle + text) decide three things:
1. "isNWSL": true ONLY if the post is clearly about the NWSL — an NWSL club, an NWSL match/result/standing/award, a player at an NWSL club, a transfer into or out of an NWSL club, or the US women's national team (USWNT) — OR if an NWSL-rostered player is a PRIMARY SUBJECT of the post in ANY competition, including her own country's national team (a hat trick at WAFCON, a World Cup or Olympics performance, a continental tournament, an international friendly). Soccer is worldwide and NWSL players represent many countries: the NWSL connection is the PLAYER, not the competition. "Banda scores a hat trick for Zambia at WAFCON" → isNWSL true (Barbra Banda plays for Orlando Pride). PRIMARY SUBJECT is a real bar: the post must be meaningfully about her — her performance, her news, her story. Being one name among many (a tournament preview naming dozens of players, a best-XI list, a full squad announcement for a non-US country) is a passing mention, NOT primary-subject. false for everything else, INCLUDING women's soccer that isn't NWSL with no NWSL player as a primary subject (England's WSL, Liga F, the UEFA Women's Champions League, other foreign leagues), other sports (PWHL, WNBA), men's soccer (including the men's World Cup), and the author's personal/off-topic posts. A post that only mentions another league, market, or country in passing — the size of the WSL's audience, a foreign transfer market, broadcast deals abroad — is NOT about the NWSL. Example: "Japan is the joint-largest market for the WSL outside of the UK" is about England's WSL → isNWSL false. USWNT content counts ON ITS OWN, with no NWSL club or player named: camp/training updates, roster calls, results, injuries, coverage and analysis of the US women's national team — however it's written ("USWNT", "the US", "USA", "a young US team") → isNWSL true. When you are unsure, return false.
2. "teams": if isNWSL, the NWSL club abbreviation(s) the post is primarily about; for a national-team post kept because of an NWSL player, tag HER NWSL CLUB (use the FEATURED NWSL PLAYERS list when present, plus your knowledge of current NWSL rosters); [] for genuinely league-wide/general NWSL or USWNT posts. If isNWSL is false, return [].
3. "leagueNews": true ONLY when isNWSL is true AND teams is empty AND the post is genuine league-wide NWSL NEWS — expansion, the schedule/fixtures release, awards/honors, the playoff race, rule/CBA/roster-rule changes, or other league-wide announcements. false for general opinion, hot takes, predictions, banter, or chatter not tied to hard news. If isNWSL is false or teams is non-empty, return false.

The 16 NWSL teams and their abbreviations:
LA = Angel City FC, BAY = Bay FC, BOS = Boston, CHI = Chicago Stars, DEN = Denver, GFC = Gotham FC, HOU = Houston Dash, KC = Kansas City Current, NC = North Carolina Courage, ORL = Orlando Pride, POR = Portland Thorns, LOU = Racing Louisville, SD = San Diego Wave, SEA = Seattle Reign, UTA = Utah Royals, WAS = Washington Spirit.

Rules: a single-team post → exactly that one abbreviation; a multi-team post → all clubs named; league-wide → []. Only use the 16 abbreviations above. Echo each post's id exactly.`;

/** The featured-player ↔ club map injected into BOTH classifier prompts (social + news) so
 *  Haiku can connect an international post to the player's NWSL club ("Banda scores for
 *  Zambia" → ORL). Built from the LIVE KV player list — the day the routine adds a player,
 *  the classifiers know her with no deploy. ~34–80 names ≈ trivial input tokens, and
 *  verdicts are cached per post, so cost impact is nil. */
function featuredPlayerMapBlock(players: PlayerSocialEntry[]): string {
	const pairs = players.map((p) => `${p.name} → ${p.abbr}`).join("; ");
	return `FEATURED NWSL PLAYERS (name → club; not exhaustive — any current NWSL player qualifies): ${pairs}.`;
}

// Forced structured output (output_config.format) — Haiku 4.5 returns the first
// text block as JSON matching this schema. No min/max constraints (unsupported);
// additionalProperties:false is required on every object.
const SOCIAL_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		verdicts: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					id: { type: "string" },
					isNWSL: { type: "boolean" },
					teams: { type: "array", items: { type: "string" } },
					leagueNews: { type: "boolean" },
				},
				required: ["id", "isNWSL", "teams", "leagueNews"],
			},
		},
	},
	required: ["verdicts"],
};

// ---------------------------------------------------------------------------
// Per-outlet RSS → Feed "News" chip (B1). A keyless, free pipe: pull each curated
// women's-soccer outlet's OWN RSS (real publisher URLs + description + image),
// Haiku-gate to drop non-NWSL items, tag the keepers to NWSL team(s), and OG-scrape
// the real URL to fill any missing image/blurb. (We moved off Google News: it hides
// the real article URL behind an encrypted redirect, so its links can't be
// OG-scraped for a thumbnail/summary.) Distinct from the club-site OG news on Home
// (buildArticleCards) — that's placement "home"; these are placement "feed".
// ---------------------------------------------------------------------------

// Owner-curated per-outlet RSS feeds (replaces the old Google-News-aggregator
// approach: Google hides the real article URL behind an encrypted redirect, so we
// couldn't OG-scrape a blurb/image off it. These feeds carry REAL publisher URLs
// + a description, some with an image — so cards get a summary + thumbnail and a
// tap-out straight to the source). The feed list IS the allowlist now. Adjust
// freely. (Quality bar: dedicated women's-soccer desks. Some feeds — JWS, the
// Guardian — also carry non-NWSL women's sport / WSL / men's content, so every
// item still runs the Haiku isNWSL gate below to drop off-topic pieces.)
interface NewsFeed {
	url: string;
	source: string; // display name on the card
}
const NEWS_FEEDS: NewsFeed[] = [
	{ url: "https://equalizersoccer.com/feed/", source: "The Equalizer" },
	{ url: "https://justwomenssports.com/feed/", source: "Just Women's Sports" },
	{ url: "https://www.allforxi.com/rss/index.xml", source: "All For XI" }, // Atom (SB Nation)
	{ url: "https://www.theguardian.com/football/womensfootball/rss", source: "The Guardian" },
];

// The 16 app club abbreviations — Haiku tags each article to a subset of these
// (or none → league-wide). Must match the app's club join keys exactly.
const NEWS_TEAM_ABBRS = [
	"LA", "BAY", "BOS", "CHI", "DEN", "GFC", "HOU", "KC",
	"NC", "ORL", "POR", "LOU", "SD", "SEA", "UTA", "WAS",
];
const NEWS_TEAM_ABBR_SET = new Set(NEWS_TEAM_ABBRS);

const NEWS_POLICY = `You are filtering and tagging news articles for an NWSL (US National Women's Soccer League) fan app. The articles come from women's-soccer outlets whose feeds also carry non-NWSL items (other women's sports like the PWHL/WNBA, the English WSL or other foreign leagues, men's soccer, general news).

For each article (headline + outlet) decide two things:
1. "isNWSL": true ONLY if the article is primarily about the NWSL itself — an NWSL club, an NWSL match/standing/award/power-ranking, a player AT an NWSL club, a transfer INTO or OUT OF an NWSL club, or the US women's national team (USWNT) — OR if an NWSL-rostered player is a PRIMARY SUBJECT of the article in ANY competition, including her own country's national team (WAFCON, the World Cup, the Olympics, continental tournaments, friendlies). Soccer is worldwide and NWSL players represent many countries: she plays for her club AND her country, so an article about her national-team goal is news about an NWSL club's player. "Banda hat trick sends Zambia to the WAFCON final" → isNWSL true (Barbra Banda plays for Orlando Pride). PRIMARY SUBJECT is a real bar: the article must be meaningfully about her — her performance, her news, her story. Being one name among many (a tournament preview naming dozens, a squad-list announcement for a non-US country, a best-XI round-up) is a passing mention, NOT primary-subject. false for everything else, INCLUDING: women's soccer that isn't NWSL with no NWSL player as a primary subject (England's WSL, Spain's Liga F, the UEFA Women's Champions League, other foreign leagues); players moving between two non-NWSL clubs; other sports (PWHL, WNBA); and men's soccer. USWNT content counts ON ITS OWN, with no NWSL club or player named: camp/training news, roster calls, results, injuries, coverage and analysis of the US women's national team — however it's written ("USWNT", "the US", "USA", "a young US team") → isNWSL true. When unsure, return false.
2. "teams": if isNWSL, the NWSL club abbreviation(s) it is primarily about; for a national-team article kept because of an NWSL player, tag HER NWSL CLUB (use the FEATURED NWSL PLAYERS list when present, plus your knowledge of current NWSL rosters); [] for genuinely league-wide/general NWSL or USWNT news. If isNWSL is false, return [].

The 16 NWSL teams and their abbreviations:
LA = Angel City FC, BAY = Bay FC, BOS = Boston, CHI = Chicago Stars, DEN = Denver, GFC = Gotham FC, HOU = Houston Dash, KC = Kansas City Current, NC = North Carolina Courage, ORL = Orlando Pride, POR = Portland Thorns, LOU = Racing Louisville, SD = San Diego Wave, SEA = Seattle Reign, UTA = Utah Royals, WAS = Washington Spirit.

Rules: a single-team article → exactly that one abbreviation; a multi-team article (match naming two clubs, a transfer between clubs) → all clubs named; league-wide NWSL news → []. Only use the 16 abbreviations above. Echo each article's id exactly.`;

// Forced structured output — carries the NWSL relevance gate + the tagged teams.
const NEWS_SCHEMA = {
	type: "object",
	additionalProperties: false,
	properties: {
		verdicts: {
			type: "array",
			items: {
				type: "object",
				additionalProperties: false,
				properties: {
					id: { type: "string" },
					isNWSL: { type: "boolean" },
					teams: { type: "array", items: { type: "string" } },
				},
				required: ["id", "isNWSL", "teams"],
			},
		},
	},
	required: ["verdicts"],
};

// Curated, API-VERIFIED Bluesky handles for the Feed's reporters + league outlets.
// Every handle was confirmed to currently return posts from the keyless public
// AT-Proto API; dead/dormant candidates were dropped. All render as blueskyReporter,
// placement "feed", isLeague true. (Club-official Bluesky was retired from the Feed
// 2026-08 — the app's Clubs chip is gone; a club's Home voice is its IG/YT/news.)
interface FeedHandle {
	handle: string;
	kind: "reporter" | "league" | "player";
	// Player-kind extras (2c): her NWSL club (default players; undefined for a user add) and
	// her IG id — the app's player-follow key, so bsky + IG cards toggle as ONE player.
	abbr?: string;
	playerId?: string;
}
// The default reporter list is DATA (owner 2026-08-17, reporter automation): the live list is
// KV `social:reporter-list`, written by the monthly routine through POST
// /social/reporter-audit/apply under server guardrails (MAX_FEED_HANDLES budget ceiling,
// per-call add cap, drop rules). This constant is the SEED — served until the first apply;
// never hand-edited for adds/drops after that.
const REPORTER_LIST_KEY = "social:reporter-list";
const MAX_FEED_HANDLES = 24; // classification-budget ceiling for the default list — a CEILING, never a target
const MAX_REPORTER_ADDS_PER_CALL = 2; // the routine can never go on an add spree in one run

async function loadFeedHandles(env: Env): Promise<FeedHandle[]> {
	try {
		const raw = await env.FEED_TAGS.get(REPORTER_LIST_KEY);
		if (raw) {
			const list = JSON.parse(raw) as FeedHandle[];
			if (Array.isArray(list) && list.length > 0 && list.every((h) => h.handle && (h.kind === "reporter" || h.kind === "league"))) return list;
		}
	} catch {
		/* fall through to seed */
	}
	return FEED_HANDLES;
}

const FEED_HANDLES: FeedHandle[] = [
	// Reporters / journalists (league-wide)
	{ handle: "meglinehan.com", kind: "reporter" },
	{ handle: "jeffkassouf.bsky.social", kind: "reporter" }, // Jeff Kassouf (ESPN; founder of The Equalizer)
	{ handle: "sandraherrera.bsky.social", kind: "reporter" },
	{ handle: "pcattry.bsky.social", kind: "reporter" },
	{ handle: "katiewhyatt.bsky.social", kind: "reporter" },
	// Added 2026-08 audit — each verified active on the keyless AT-Proto API. Haiku still
	// gates every post to NWSL + the reader's followed teams, so all-soccer writers (Rueter,
	// Tannenwald) only surface on their NWSL/USWNT items.
	{ handle: "scoutripley.bsky.social", kind: "reporter" }, // Claire Watkins (Just Women's Sports / The Late Sub)
	{ handle: "jennatonelli.bsky.social", kind: "reporter" }, // Jenna Tonelli (SI / broadcast)
	// caitlinmurr.bsky.social removed 2026-08-17 (routine audit #1): no original posts in 236d
	// (reposts only). The default list serves accounts that post original coverage here; an
	// account can be re-added instantly if it becomes active again.
	{ handle: "jeffrueter.bsky.social", kind: "reporter" }, // Jeff Rueter (The Guardian; formerly The Athletic)
	{ handle: "jtannenwald.bsky.social", kind: "reporter" }, // Jonathan Tannenwald (Philadelphia Inquirer)
	{ handle: "girlssoccernetwork.bsky.social", kind: "reporter" }, // Girls Soccer Network (outlet)
	// League / official outlets
	{ handle: "nwslsoccer.com", kind: "league" },
	{ handle: "equalizersoccer.bsky.social", kind: "league" },
	{ handle: "nwslthisweek.bsky.social", kind: "league" },
	{ handle: "nwslstat.bsky.social", kind: "league" },
	{ handle: "allforxi.bsky.social", kind: "league" },
];

// ---------------------------------------------------------------------------
// CLUB BEAT + curated NEWS OUTLETS (2026-09-30) — the data lists + the IO around them. Pure logic
// (seed, validation, parsers, guarded edits) lives in ./club-beat.ts. Both lists are KV overlays
// written through the guarded admin endpoints (/social/beat-audit, /social/news-feeds); the seed
// constants serve until the first write.
// ---------------------------------------------------------------------------
const BEAT_LIST_KEY = "social:beat-list";
const NEWS_FEEDS_KEY = "social:news-feeds";
/** The SOCIAL SOURCES SNAPSHOT: every Club Beat source + every News outlet, fetched OFF the request
 *  path by a refresh run (POST /social/sources/refresh — the 5-minute cron triggers it every ~60 min via
 *  the SELF service binding, so the refresh gets its OWN invocation + 50-subrequest budget). /feed
 *  reads it with ONE KV read (KV reads don't count toward the 50 external subrequests; fetch() and
 *  Cache API calls DO — measured live 2026-09-30: per-source Cache-API caching on the request path
 *  blew the cap). Owner 2026-09-30: articles may be 30–60 min old. Owner 2026-10-05: HOURLY — a 30-min
 *  cadence was more polling than a fan app needs and drew publisher rate limits (Substack 429, a
 *  Tribune paper's bot-wall 403). Can widen to 2h if hourly still trips limits. */
const SOCIAL_SOURCES_KEY = "social:sources-snapshot";
/** The longest window any Social/Home surface shows (owner 2026-10-08): 7 days, reaching back to 21 for a quiet
 *  club. Snapshots keep content this long and prune past it; the APP applies the 7-day + reach-back rule. */
const SOCIAL_KEEP_DAYS = 21;
const SOCIAL_KEEP_MS = SOCIAL_KEEP_DAYS * 24 * 60 * 60 * 1000;
/** Curated-Bluesky flood guard: max posts per account, per UTC day, per club (owner 2026-10-08). */
const CURATED_POSTS_PER_DAY_PER_CLUB = 4;
// Every 4h (owner 2026-10-20, replacing the 2026-10-05 hourly ruling): articles don't need minute-level
// freshness, an unchanged feed now answers a tiny 304 (src/feed-polite.ts), and small publishers (Substack hosts
// 4 of our feeds; one 429'd every hourly run) see a quarter of the traffic.
const SOCIAL_SOURCES_REFRESH_MS = FEED_REFRESH_MS;
/** External fetches one refresh run may spend on SOURCE fetches (the rest of the 50 covers mixed-
 *  source Haiku, a capped OG fill and the KV write). Past it, the stalest sources go first and the
 *  remainder carry forward to the next run — so the list can grow without ever breaching the cap. */
const REFRESH_SOURCE_BUDGET = 34;
const REFRESH_OG_CAP = 5; // OG fills per sources-refresh run (news keepers + Club Beat); /feed does none since 2026-10-08
const NEWS_ITEMS_PER_OUTLET = 15; // newest items carried per outlet (pre-Haiku) — bounds snapshot size
/** One source's slot in the snapshot. Beat items are FINAL cards (stamped to the club); news items
 *  are pre-Haiku NewsCards (relevance + team tag still run per /feed build). */
interface SourceSlot extends FeedHealth {
	fetchedAt: number;
	ok: boolean;
	error?: string;
	items: unknown[];
	/** Newest UPSTREAM item (ms) BEFORE any relevance/title filter — health keys on this, so a `mixed`
	 *  writer who's active but posting about another team reads 🟢 "active", not 🔴 "empty". */
	newestRaw?: number | null;
}
interface SourcesSnapshot {
	v: 1;
	updatedAt: number;
	at: number; // = updatedAt; the field dueBySnapshot() gates on
	sources: Record<string, SourceSlot>;
}
const beatSlotKey = (b: BeatSource) => `beat:${b.id}`;
const newsSlotKey = (f: NewsFeedSource) => `news:${f.url}`;

async function readSourcesSnapshot(env: Env, ctx?: ExecutionContext): Promise<SourcesSnapshot | null> {
	try {
		const snap = await contentGetJSON<SourcesSnapshot>(env, ctx, SOCIAL_SOURCES_KEY, { memo: true });
		return snap && snap.v === 1 && snap.sources ? snap : null;
	} catch {
		return null;
	}
}

async function loadBeatSources(env: Env, ctx?: ExecutionContext): Promise<BeatSource[]> {
	try {
		const raw = await env.FEED_TAGS.get(BEAT_LIST_KEY);
		if (!raw) return BEAT_SEED;
		const list = JSON.parse(raw) as unknown;
		if (isValidBeatList(list)) return list;
		// A malformed overlay must never silently hide a club's coverage → seed + LOUD.
		if (ctx) emitDiag(env, ctx, "beatListInvalid", "social:beat-list failed validation — serving seed");
	} catch {
		if (ctx) emitDiag(env, ctx, "beatListInvalid", "social:beat-list unreadable — serving seed");
	}
	return BEAT_SEED;
}

async function loadNewsFeeds(env: Env, ctx?: ExecutionContext): Promise<NewsFeedSource[]> {
	try {
		const raw = await env.FEED_TAGS.get(NEWS_FEEDS_KEY);
		if (!raw) return NEWS_FEED_SEED;
		const list = JSON.parse(raw) as unknown;
		if (isValidNewsFeeds(list)) return list;
		if (ctx) emitDiag(env, ctx, "beatListInvalid", "social:news-feeds failed validation — serving seed");
	} catch {
		if (ctx) emitDiag(env, ctx, "beatListInvalid", "social:news-feeds unreadable — serving seed");
	}
	return NEWS_FEED_SEED;
}

/** "HTTP 403 · cf-challenge" style detail for a failed upstream fetch: WHO refused (a Cloudflare bot
 *  challenge/block via `cf-mitigated`, else the `server` header), plus `retry-after` on a 429. Kept short —
 *  the snapshot slot + diag sample truncate the message at ~80 chars. */
async function describeHttpFailure(r: Response): Promise<string> {
	const mitigated = r.headers.get("cf-mitigated");
	const server = r.headers.get("server");
	const parts = [`HTTP ${r.status}`];
	parts.push(mitigated ? `cf-${mitigated}` : server ? `server=${server.slice(0, 20)}` : "server=?");
	const retry = r.headers.get("retry-after");
	if (retry) parts.push(`retry-after=${retry.slice(0, 10)}`);
	try {
		const title = /<title[^>]*>([^<]{1,60})/i.exec((await r.text()).slice(0, 4000))?.[1]?.trim();
		if (title) parts.push(`"${title.slice(0, 30)}"`);
	} catch {
		/* body unreadable — the status + responder are enough */
	}
	return parts.join(" · ");
}

/** Fetch + parse one article-type source (RSS/Atom, beehiiv archive, WP REST) → decoded items.
 *  Throws on transport/HTTP failure (caller decides the diag); an empty parse is `[]`. */
async function fetchSourceItems(kind: "rss" | "beehiiv" | "wpjson", url: string): Promise<RawItem[]> {
	const r = await fetchSourceItemsIfChanged(kind, url, undefined);
	return "notModified" in r ? [] : r.items;
}

/** One feed fetch, POLITE (2026-10-20, src/feed-polite.ts): sends the stored validators so an unchanged feed
 *  answers a tiny 304 (`{notModified:true}`), and a non-2xx throws FeedHttpError with the status + the site's
 *  Retry-After so the caller can back off instead of retrying every run. */
async function fetchSourceItemsIfChanged(
	kind: "rss" | "beehiiv" | "wpjson",
	url: string,
	cond: FeedValidators | undefined,
): Promise<{ notModified: true } | { items: RawItem[]; validators: FeedValidators }> {
	const accept =
		kind === "rss" ? "application/rss+xml, application/atom+xml, application/xml, text/xml" : kind === "wpjson" ? "application/json" : "text/html";
	// WP REST is a JSON API — it has no SSR'd page to unlock, so it gets the honest PROXY_UA rather than a
	// spoofed browser UA (a Chrome UA on a non-Chrome TLS fingerprint is a classic bot-score signal; a
	// Tribune paper's bot wall began 403ing the browser-UA WP fetch ~a day after it went live, 2026-10-01).
	const ua = kind === "wpjson" ? PROXY_UA : BROWSER_UA;
	const r = await fetchBounded(url, { headers: { "User-Agent": ua, Accept: accept, ...conditionalHeaders(cond) } });
	if (r.status === 304) return { notModified: true };
	if (!r.ok) throw new FeedHttpError(await describeHttpFailure(r), r.status, parseRetryAfter(r.headers.get("retry-after"), Date.now()));
	const validators = validatorsOf(r.headers);
	let items: RawItem[];
	if (kind === "rss") items = parseOutletRSS(await r.text());
	else if (kind === "beehiiv") items = parseBeehiivArchive(await r.text(), new URL(url).origin);
	else items = parseWpJsonPosts(await r.json());
	// Normalize to plain display text (RSS is already decoded by parseOutletRSS; beehiiv/WP carry
	// entities / HTML in title + excerpt).
	return {
		validators,
		items: items.map((it) => ({
			...it,
			title: decodeEntities(it.title).trim(),
			description: it.description ? stripHtml(it.description).slice(0, 240) || undefined : undefined,
			image: httpsImage(it.image),
		})),
	};
}

// ---------------------------------------------------------------------------
// B3b — IG social handles (the Apify scrape targets).
//
// Handles were web-VERIFIED, not inferred from names (they're routinely
// non-obvious — Rodman is `trinity_rodman`, Lavelle `lavellerose`, LaBonta
// `lomomma`; 7 clubs differ between IG and TikTok). Full provenance +
// confidence notes: app repo `Reference/Feed update/B3b candidate social
// handles.md`. The first live cron scrape is the final verification pass — a
// handle that returns zero/garbage gets pulled before it ever reaches a card.
//
// IG ONLY for now — TikTok is deferred (owner decision). Clubs' IG → placement
// "home" (the club's own voice); players' IG → placement "feed". `abbr` is the app's
// club join key; a player's abbr is her current NWSL club, which routes her posts to
// that club's followers with no Haiku (the player IS the team link). CLUB_SOCIAL still
// carries each club's TikTok handle as ready reference for when TikTok is re-enabled.
// ---------------------------------------------------------------------------
interface SocialHandle {
	handle: string; // username, no @; matched case-insensitively to scrape output
	platform: "instagram" | "tiktok";
	kind: "team" | "player";
	abbr: string; // routing key — club abbr (a player → her current NWSL club)
	name: string; // card author display ("Washington Spirit" / "Trinity Rodman")
}

// Club official accounts. `tiktok` omitted only if a club truly has none.
const CLUB_SOCIAL: Record<string, { name: string; ig: string; tiktok?: string }> = {
	LA:  { name: "Angel City FC",        ig: "weareangelcity",     tiktok: "weareangelcity" },
	BAY: { name: "Bay FC",               ig: "wearebayfc",         tiktok: "wearebayfc" },
	BOS: { name: "Boston Legacy FC",     ig: "bostonlegacyfc",     tiktok: "bostonlegacyfc" }, // 2026 expansion — re-check near launch
	CHI: { name: "Chicago Stars",        ig: "thechicagostars",    tiktok: "thechicagostars" }, // NOT legacy chicagoredstars
	DEN: { name: "Denver Summit FC",     ig: "denversummit_fc",    tiktok: "denversummitfc" },  // ⚠️ IG has underscore, TikTok doesn't
	GFC: { name: "Gotham FC",            ig: "gothamfc",           tiktok: "gothamfc" },
	HOU: { name: "Houston Dash",         ig: "houstondash",        tiktok: "houston.dash" },     // ⚠️ TikTok has a dot
	KC:  { name: "Kansas City Current",  ig: "kccurrent",          tiktok: "thekccurrent" },     // ⚠️ TikTok adds "the"
	LOU: { name: "Racing Louisville",    ig: "racinglouisvillefc", tiktok: "racingloufc" },      // ⚠️ IG spelled out, TikTok abbreviated
	NC:  { name: "NC Courage",           ig: "thenccourage",       tiktok: "thenccourage" },
	ORL: { name: "Orlando Pride",        ig: "orlpride",           tiktok: "orlandopride" },     // ⚠️ IG abbreviated, TikTok full
	POR: { name: "Portland Thorns",      ig: "thornsfc",           tiktok: "thornsfc" },
	SD:  { name: "San Diego Wave",       ig: "sandiegowavefc",     tiktok: "sandiegowavefc" },
	SEA: { name: "Seattle Reign",        ig: "reignfc",            tiktok: "reignfc" },
	UTA: { name: "Utah Royals",          ig: "utahroyalsfc",       tiktok: "utahroyalsofficial" }, // ⚠️ different TikTok
	WAS: { name: "Washington Spirit",    ig: "washingtonspirit",   tiktok: "washspirit" },        // ⚠️ TikTok abbreviated
};

// The featured-player pool is DATA, not code (owner 2026-08-16, full automation): the live
// list lives in KV (`social:player-list`), written by the self-tuning routine through
// POST /social/player-audit/apply. This constant is only the SEED — served verbatim until
// the first apply creates the KV record; never edited to add/drop players after that.
// Europe-based (Fox/Girma/A.Thompson) grandfathered per owner, tagged to last NWSL club.
// bsky was removed from the DEFAULT schema (owner 2026-08-17): the app does not self-discover
// player Bluesky — defaults are IG-only. (User adds carry their own bsky via /feed?playerBsky=.)
type PlayerSocialEntry = { name: string; abbr: string; ig: string; addedAt?: string; source?: string; pool?: "A" | "B" };
const PLAYER_LIST_KEY = "social:player-list";

// ── Pool ROTATION (owner 2026-08-17): the every-2-day scrape alternates pools A/B — same
// monthly Apify volume (cost driver = results/month, not distinct handles), DOUBLE the player
// ceiling. Serving merges both pool snapshots, so every player is in the app all week; each
// player's cards refresh every 4 days. Resilience UP vs the old single snapshot: a missed cron
// costs one pool's freshness, never the whole chip. Pool TTL = 6 days = tolerate exactly ONE
// missed cycle, then that pool goes honestly empty (the owner's one-miss canary design).
// New adds auto-assign to the LIGHTER pool (server-side — the routine needs no pool awareness).
const POOL_MARKER_KEY = "social:pool-last-scraped";
const POOL_SNAPSHOT_TTL = 60 * 60 * 24 * 6;
const poolKey = (p: "A" | "B") => `social-cards-player-pool-${p.toLowerCase()}`;
const lighterPool = (list: PlayerSocialEntry[]): "A" | "B" => {
	const a = list.filter((p) => p.pool === "A").length;
	const b = list.filter((p) => p.pool === "B").length;
	return a <= b ? "A" : "B";
};
const PLAYER_SOCIAL_SEED: PlayerSocialEntry[] = [
	{ name: "Trinity Rodman",   abbr: "WAS", ig: "trinity_rodman" },
	{ name: "Mallory Swanson",  abbr: "CHI", ig: "malpugh" },
	{ name: "Sophia Wilson",    abbr: "POR", ig: "sophiawilson" },
	{ name: "Jaedyn Shaw",      abbr: "GFC", ig: "jaedynshaw11" },
	{ name: "Reilyn Turner",    abbr: "POR", ig: "reilynturner" },
	{ name: "Olivia Moultrie",  abbr: "POR", ig: "olivia_moultrie" },
	{ name: "Rose Lavelle",     abbr: "GFC", ig: "lavellerose" },
	{ name: "Croix Bethune",    abbr: "KC",  ig: "croixbethune" },   // traded WAS→KC Feb 2026
	{ name: "Hal Hershfelt",    abbr: "WAS", ig: "halhershh" },
	{ name: "Jaelin Howell",    abbr: "GFC", ig: "jaehowell" },      // traded to Gotham
	{ name: "Lo'eau LaBonta",   abbr: "KC",  ig: "lomomma" },
	{ name: "Ashley Sanchez",   abbr: "NC",  ig: "ashley.sanchez" }, // NC Courage, not WAS
	{ name: "Maddie Dahlien",   abbr: "SEA", ig: "maddie.dahlien" },
	{ name: "Jordyn Bugg",      abbr: "SEA", ig: "jordyn.bugg" },
	{ name: "Riley Jackson",    abbr: "NC",  ig: "riley.jackson8" }, // NC Courage, not WAS
	{ name: "Sally Menti",      abbr: "SEA", ig: "sallymenti" },
	{ name: "Claudia Dickey",   abbr: "SEA", ig: "claudiadickey_" },
	{ name: "Mandy McGlynn",    abbr: "UTA", ig: "mandy_mcglynn" },
	{ name: "Jane Campbell",    abbr: "HOU", ig: "janecampbell_" },
	{ name: "Jordan Silkowitz", abbr: "BAY", ig: "jordansilkowitz" },
	{ name: "Tierna Davidson",  abbr: "GFC", ig: "tierna_davidson" },
	{ name: "Emily Sonnett",    abbr: "GFC", ig: "emilysonnett" },
	{ name: "Lilly Reale",      abbr: "GFC", ig: "lillyreale" },
	{ name: "Tara Rudd",        abbr: "WAS", ig: "taraaamckeown" },  // plays as Rudd; IG keeps maiden name
	{ name: "Gisele Thompson",  abbr: "LA",  ig: "giselethomp" },
	{ name: "Avery Patterson",  abbr: "HOU", ig: "averypatterson9" },
	{ name: "Kennedy Wesley",   abbr: "SD",  ig: "kennedywesleyy" },
	{ name: "Barbra Banda",     abbr: "ORL", ig: "barbrabandaofficial" }, // intl star (owner-approved)
	{ name: "Temwa Chawinga",   abbr: "KC",  ig: "temwa556" },            // intl star
	{ name: "Marta",            abbr: "ORL", ig: "martavsilva10" },       // intl star; real acct (many imposters)
	{ name: "Catarina Macario", abbr: "SD",  ig: "catarina_macario" },    // signed SD Wave Mar 2026
	{ name: "Emily Fox",        abbr: "NC",  ig: "___emilyfox" },         // Europe (Arsenal); tag last NWSL = NC
	{ name: "Naomi Girma",      abbr: "SD",  ig: "naomi_girma" },         // Europe (Chelsea); tag last NWSL = SD
	{ name: "Alyssa Thompson",  abbr: "LA",  ig: "alyssthomp" },          // Europe (Chelsea); last NWSL = LA
];

// IG-only for now (TikTok deferred — owner decision). CLUB_SOCIAL.tiktok handles are
// kept above as ready reference for when TikTok is re-enabled (see buildSocialCards).
// Clubs stay STATIC code (16 clubs, changes ~never); players are loaded per-use from KV.
const CLUB_HANDLES: SocialHandle[] = Object.entries(CLUB_SOCIAL).map(
	([abbr, c]): SocialHandle => ({ handle: c.ig, platform: "instagram", kind: "team", abbr, name: c.name }),
);

/** The LIVE featured-player list: KV overlay if the routine has ever written one, else the seed.
 *  Fail-open to the seed on a corrupt record (diag'd by the writer path, never silent-empty). */
async function loadPlayerSocial(env: Env): Promise<PlayerSocialEntry[]> {
	try {
		const raw = await env.FEED_TAGS.get(PLAYER_LIST_KEY);
		if (raw) {
			const list = JSON.parse(raw) as PlayerSocialEntry[];
			if (Array.isArray(list) && list.length > 0 && list.every((p) => p.name && p.abbr && p.ig)) return list;
		}
	} catch {
		/* fall through to seed */
	}
	return PLAYER_SOCIAL_SEED;
}

function playerIgHandles(players: PlayerSocialEntry[]): SocialHandle[] {
	return players.map((p): SocialHandle => ({ handle: p.ig, platform: "instagram", kind: "player", abbr: p.abbr, name: p.name }));
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		// Liveness probe: answer any HEAD with an empty 200. Uptime monitors (UptimeRobot's free
		// tier only sends HEAD) otherwise hit the GET-only guard below and read 405 as "down" — a
		// false alarm on a healthy Worker. HEAD = "are you there?", so a bare 200 is the correct
		// reply; no route runs, no body.
		if (request.method === "HEAD") return new Response(null, { status: 200 });

		// Admin-only: run one Bracket engine tick on demand (the hourly cron does this
		// automatically; this is for verification). Guarded by the BRACKET_ADMIN_KEY secret.
		if (url.pathname === "/bracket/run") {
			if (request.method !== "POST") return new Response("forbidden", { status: 403 });
			// Curl-style key endpoint (never behind Access) → constant-time key + failure throttle only.
			const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: false },
				(kind, detail) => emitDiag(env, ctx, kind, detail));
			if (gate) return gate;
			try {
				const bEnv = env as unknown as BracketEnv;
				// ?force=close → close the open round now, so this same tick tallies it
				// (verification only).
				const forced = url.searchParams.get("force") === "close"
					? `${await forceCloseActiveRound(bEnv)}; ` : "";
				const msg = await runBracketTick(bEnv);
				return new Response(`${forced}${msg}\n`);
			} catch (e) {
				const err = e as Error;
				// Redact anything secret-shaped so a misconfig can't leak a key.
				const safe = `${err.message}\n${err.stack ?? ""}`.replace(
					/sb_secret_[A-Za-z0-9_]+|sb_publishable_[A-Za-z0-9_]+|eyJ[A-Za-z0-9_.\-]+/g,
					"[redacted]",
				);
				return new Response(`bracket tick error: ${safe}\n`, { status: 500 });
			}
		}

		// Admin-only: rebuild the player-headshot map on demand (the weekly cron does this
		// automatically; this is for verification + auditing the unmatched list). Guarded by
		// the same BRACKET_ADMIN_KEY secret as /bracket/run.
		if (url.pathname === "/headshots/run") {
			if (request.method !== "POST") return new Response("forbidden", { status: 403 });
			const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: false },
				(kind, detail) => emitDiag(env, ctx, kind, detail));
			if (gate) return gate;
			try {
				const meta = await buildHeadshotMap(env);
				return new Response(`${JSON.stringify(meta, null, 2)}\n`, {
					headers: { "Content-Type": "application/json" },
				});
			} catch (e) {
				const err = e as Error;
				return new Response(`headshots build error: ${err.message}\n${err.stack ?? ""}\n`, { status: 500 });
			}
		}

		// Weekly adjudication routine (dedicated key, same blast-radius logic as KNOWHER_INGEST_KEY:
		// the routine holds ONLY this, so a leak exposes one narrow feature that rotates alone).
		// GET /roster-truth/todo = the open mismatches; POST /roster-truth/rulings = cited pins.
		if (url.pathname === "/roster-truth/todo" || url.pathname === "/roster-truth/rulings") {
			return handleAdjudication(request, env, ctx);
		}

		// The single operator portal: GET /admin (tabbed shell) + POST /admin/roster (its ops).
		// Same HTTP Basic realm as the Bracket/KHG panels, so the browser authenticates once for
		// the whole origin and the iframed tabs inherit it. Registered above the GET-only guard.
		if (url.pathname === "/admin" || url.pathname === "/admin/roster") {
			return handleAdminPortal(request, env, ctx);
		}
		if (url.pathname === "/admin/status") {
			return handleAdminStatus(request, env);
		}
		// Owner-only analytics dashboard: GET the page, POST /api the computed metrics. Admin-key gated
		// inside the handler; registered before the GET-only guard (it serves POST too).
		if (url.pathname === "/analytics/admin" || url.pathname === "/analytics/admin/api") {
			return handleAnalyticsAdmin(request, env as unknown as {
				SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string; BRACKET_ADMIN_KEY?: string;
			});
		}
		// Attendance backstop ops: the ledger + sweep state; `?sweep=1` forces a run.
		if (url.pathname === "/admin/attendance") {
			const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: true },
				(kind, detail) => emitDiag(env, ctx, kind, detail));
			if (gate) return gate;
			return handleAdminAttendance(env, (kind, detail) => emitDiag(env, ctx, kind, detail),
				url.searchParams.get("sweep") === "1");
		}
		// Alerting self-test (A-verification): force each PUSH path on demand so email delivery can be
		// proven without waiting for the ~30-min gates or the Monday digest window. Admin-gated. `?do=`
		// email | synthetic | aggregate | digest | heartbeat | imgmod.
		if (url.pathname === "/admin/selftest") {
			return handleAlertSelfTest(request, env, ctx);
		}

		// Moderation review: the drop log for the Social image-safety backstop. `{op:"list"}` returns
		// recent drops + counts; `{op:"approve", postId, postUrl}` marks an image safe (kept next scrape).
		if (url.pathname === "/admin/moderation-drops") {
			return handleModerationDrops(request, env, ctx);
		}

		// Owner lever: inspect/set the Fan Zone card order served by /config. Browser-friendly
		// GETs through the Access-gated portal: no param = show current · ?set=predict,knowHer,
		// trivia,bracket (any unique subset — the app appends omitted games in its default order,
		// so "bracket,trivia" is a valid "promote these for the offseason") · ?clear=1 = back to
		// the app default. Validation is strict (known ids, no dupes) so a typo can never ship a
		// broken order to /config.
		if (url.pathname === "/admin/fanzone-order") {
			const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: true },
				(kind, detail) => emitDiag(env, ctx, kind, detail));
			if (gate) return gate;
			const escapeHtml = (s: string) =>
				s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
			// Tiny self-contained page (renders inside the portal's iframe tab): shows the live
			// ORDER + HIDDEN values, one-click presets, and the custom recipes. Every action is a
			// GET link back to this same URL, so the whole lever works without a terminal.
			const page = (status: string, current: string, hidden: string) => new Response(`<!doctype html>
<html><head><meta charset="utf-8"><style>
body{background:#111;color:#ddd;font:14px -apple-system,sans-serif;padding:18px;max-width:640px}
a{color:#9ad} code{background:#1c1c1e;padding:1px 5px;border-radius:4px;font-size:12px}
.cur{color:#fff;font-weight:600} .ok{color:#8c8} .warn{color:#e9a} p{line-height:1.5}
hr{border:none;border-top:1px solid #333;margin:18px 0}
</style></head><body>
<p class="ok">${escapeHtml(status)}</p>
<h3>Card order</h3>
<p>Home-carousel order served to the app: <span class="cur">${escapeHtml(current)}</span></p>
<p>Presets:
<a href="/admin/fanzone-order?clear=1">Season default (Predict · Know Her · Trivia · Bracket)</a> ·
<a href="/admin/fanzone-order?set=bracket,trivia,predict,knowHer">Offseason (Bracket · Trivia first)</a></p>
<p>Custom: <code>?set=</code> a comma list of unique ids from <code>${FANZONE_GAME_IDS.join(", ")}</code>.
A partial list promotes those games; the rest follow in the default order.</p>
<hr>
<h3>Hidden games (kill-switch)</h3>
<p>Games pulled from the shelf ENTIRELY (card + screen gone until un-hidden): <span class="cur">${escapeHtml(hidden)}</span></p>
<p class="warn">This removes a game outright — it is NOT the same as an offseason/dormant game, which
stays visible with an honest quiet card. Use it only to deliberately shelve a game (e.g. a crowd game
that needs more users) until you bring it back.</p>
<p>One-click:
<a href="/admin/fanzone-order?hide=bracket">Hide The Bracket</a> ·
<a href="/admin/fanzone-order?show=1">Show all games (un-hide)</a></p>
<p>Custom: <code>?hide=</code> a comma list of unique ids to hide; <code>?show=1</code> restores all.</p>
<p>Apps apply either change on their next launch (config cache under 5 min).</p>
</body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8" } });
			const currentLabel = async () => {
				const raw = await env.FEED_TAGS.get(FANZONE_ORDER_KEY);
				return raw ?? "(not set — app default)";
			};
			const hiddenLabel = async () => {
				const raw = await env.FEED_TAGS.get(FANZONE_HIDDEN_KEY);
				return raw ?? "(none — all games visible)";
			};
			if (url.searchParams.get("clear") === "1") {
				await env.FEED_TAGS.delete(FANZONE_ORDER_KEY);
				emitDiag(env, ctx, "fanZoneOrderSet", "cleared (app default order)");
				return page("Cleared — the app uses its built-in default order.", "(not set — app default)", await hiddenLabel());
			}
			if (url.searchParams.get("show") === "1") {
				await env.FEED_TAGS.delete(FANZONE_HIDDEN_KEY);
				emitDiag(env, ctx, "fanZoneHiddenSet", "cleared (all games visible)");
				return page("All games visible — kill-switch cleared.", await currentLabel(), "(none — all games visible)");
			}
			const set = url.searchParams.get("set");
			if (set !== null) {
				const order = set.split(",").map((s) => s.trim()).filter(Boolean);
				const valid = order.length > 0 && order.length <= FANZONE_GAME_IDS.length &&
					order.every((g) => (FANZONE_GAME_IDS as readonly string[]).includes(g)) &&
					new Set(order).size === order.length;
				if (!valid) {
					return page(`Invalid order "${set}" — nothing changed. Use unique ids from the list below.`,
						await currentLabel(), await hiddenLabel());
				}
				await env.FEED_TAGS.put(FANZONE_ORDER_KEY, JSON.stringify(order));
				emitDiag(env, ctx, "fanZoneOrderSet", order.join(","));
				return page(`Order set: ${order.join(" → ")}`, JSON.stringify(order), await hiddenLabel());
			}
			const hide = url.searchParams.get("hide");
			if (hide !== null) {
				const games = hide.split(",").map((s) => s.trim()).filter(Boolean);
				// Strict, like the order lever: unique known ids only, so a typo can never ship a
				// broken hidden set. To hide NOTHING, use ?show=1 (an empty ?hide= is a mistake).
				const valid = games.length > 0 && games.length <= FANZONE_GAME_IDS.length &&
					games.every((g) => (FANZONE_GAME_IDS as readonly string[]).includes(g)) &&
					new Set(games).size === games.length;
				if (!valid) {
					return page(`Invalid hide list "${hide}" — nothing changed. Use unique ids from the list above, or ?show=1 to un-hide all.`,
						await currentLabel(), await hiddenLabel());
				}
				await env.FEED_TAGS.put(FANZONE_HIDDEN_KEY, JSON.stringify(games));
				emitDiag(env, ctx, "fanZoneHiddenSet", games.join(","));
				return page(`Hidden: ${games.join(", ")} — pulled from the shelf.`, await currentLabel(), JSON.stringify(games));
			}
			return page("Fan Zone shelf — card order + kill-switch", await currentLabel(), await hiddenLabel());
		}

		// Admin/routine-keyed social self-tuning audit surface: GET ?nt= (ledger populate),
		// GET ?section=nwsl (decision report), POST /research + /apply (routine write-back).
		// Prefix match + registered BEFORE the GET-only guard (the two POSTs need it).
		if (url.pathname === "/social/player-audit" || url.pathname.startsWith("/social/player-audit/")) {
			return handlePlayerAudit(request, env, ctx);
		}
		if (url.pathname === "/social/reporter-audit" || url.pathname.startsWith("/social/reporter-audit/")) {
			return handleReporterAudit(request, env, ctx);
		}
		// Club Beat + News-outlet source lists (2026-09-30): same auth + guarded-apply pattern.
		if (url.pathname === "/social/beat-audit" || url.pathname.startsWith("/social/beat-audit/")) {
			return handleBeatAudit(request, env, ctx);
		}
		if (url.pathname === "/social/news-feeds" || url.pathname.startsWith("/social/news-feeds/")) {
			return handleNewsFeedsAdmin(request, env, ctx);
		}
		// Rebuild the social sources snapshot (Club Beat + News outlets). The */5 cron calls this
		// through the SELF service binding so it runs in its OWN invocation (own 50-subrequest
		// budget); the owner can also hit it by hand right after a source-list edit.
		if (url.pathname === "/social/sources/refresh") {
			return withDiagFlush(env, (async () => {
			if (!auditAuthed(request, env)) {
				return new Response("Authentication required.", { status: 401, headers: { "WWW-Authenticate": adminRealm("NWSLApp Admin") } });
			}
			if (url.searchParams.get("family") === "bluesky") {
				const b = await refreshBlueskySnapshot(env, ctx);
				emitDiag(env, ctx, "blueskyRefresh", `${b.accounts - b.failed.length}/${b.accounts} ok, ${b.posts} posts, ${b.judged} newly judged${b.failed.length ? `, failed: ${b.failed.join(" ").slice(0, 80)}` : ""}`);
				return jsonResponse(b, 200);
			}
			if (url.searchParams.get("family") === "podcasts") {
				const p = await refreshPodcastsSnapshot(env, ctx);
				emitDiag(env, ctx, "podcastRefresh", `${p.refreshed}/${p.total} ok${p.failed.length ? `, ${p.failed.length} failed` : ""}`);
				return jsonResponse(p, 200);
			}
			const summary = await refreshSocialSources(env, ctx);
			emitDiag(env, ctx, "socialSourcesRefresh", `${summary.refreshed}/${summary.total} ok${summary.failed.length ? `, ${summary.failed.length} failed` : ""}${summary.carried ? `, ${summary.carried} carried` : ""}`);
			return jsonResponse(summary, 200);
			})());
		}
		// Podcast directory (public, 1h edge) — the Settings directory + Listen toggle source.
		if (url.pathname === "/podcasts/directory") {
			return handlePodcastDirectory(env);
		}
		// Sources directory (public, 1h edge) — the "Reporters & outlets" settings screen, built from
		// the CONFIGURED source lists (never transient feed cards), so every source always shows with
		// its true coverage (All For XI reads as a league Outlet, not Gotham coverage).
		if (url.pathname === "/social/sources/directory") {
			return handleSourcesDirectory(env, ctx);
		}
		// Podcast show-list admin/routine surface (guarded).
		if (url.pathname === "/social/podcasts" || url.pathname.startsWith("/social/podcasts/")) {
			return handlePodcastsAdmin(request, env, ctx);
		}

		// POST telemetry ingest must be registered BEFORE the GET-only guard below.
		if (url.pathname === "/telemetry") {
			return handleTelemetryIngest(request, env, ctx);
		}

		// POST anonymous usage counters (Level-3 analytics) — same pre-guard placement.
		if (url.pathname === "/analytics") {
			return handleAnalyticsIngest(request, env, ctx);
		}

		// POST Bright Data webhook: the async player-IG scrape's push delivery lands here
		// (~1–3 min after the cron's trigger). Before the GET-only guard; self-authenticates
		// against BD_WEBHOOK_SECRET (see handleBrightDataWebhook).
		if (url.pathname === "/brightdata-webhook") {
			return handleBrightDataWebhook(request, env, ctx);
		}

		// POST Apify webhook: the player-IG run's completion notice (2026-10-20 — the cron no longer waits
		// on Apify inside its own invocation). Self-authenticates against APIFY_WEBHOOK_SECRET.
		if (url.pathname === "/apify-webhook") {
			return handleApifyWebhook(request, env, ctx);
		}

		// POST one batch of player-image copies into R2 — called only by handleApifyWebhook through the
		// SELF binding, so each batch gets its OWN 50-subrequest budget. Admin-key gated like the other
		// SELF-invoked jobs.
		if (url.pathname === "/internal/ig-images") {
			return withDiagFlush(env, handleIgImageCopy(request, env));
		}

		// POST one club's after-match ESPN stats refresh — SELF-only (admin key), scheduled by
		// maybeScheduleStatsRefresh on the 5-min tick; its own invocation = its own subrequest budget.
		if (url.pathname === "/internal/team-stats/refresh") {
			return withDiagFlush(env, handleTeamStatsRefresh(request, url, env, ctx));
		}

		// POST one match's analytics build (shots, xG, season rollups, heat) — SELF-only (admin key), scheduled by
		// scheduleMatchAnalytics on the 5-min tick's :00/:30 check; its own invocation = its own budget.
		if (url.pathname === "/internal/match-analytics/build") {
			return withDiagFlush(env, handleMatchAnalyticsBuild(request, url, env, ctx));
		}

		// Admin-only: refresh the IG social snapshot on demand (the every-2-day cron does
		// this automatically; this forces an immediate pull after a token swap or an aborted
		// run). Same BRACKET_ADMIN_KEY gate as /headshots/run.
		// `?side=clubs` triggers ONLY the Bright Data club scrape — same capped `num_of_posts`
		// per club the cron uses (16 clubs × BD_POSTS_PER_PROFILE ≈ 96 records), NO Apify player
		// run. The safe manual catch-up for a missed biweekly cron: a raw BD /trigger omits the
		// cap and over-fetches (owner hit >1k). Default (no `side`) does BOTH, exactly like the cron.
		if (url.pathname === "/refresh-social") {
			if (request.method !== "POST") return new Response("forbidden", { status: 403 });
			const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: false },
				(kind, detail) => emitDiag(env, ctx, kind, detail));
			if (gate) return gate;
			const side = url.searchParams.get("side");
			try {
				if (side === "clubs") {
					const clubs = await triggerBrightDataClubs(env, ctx);
					return new Response(`${JSON.stringify({ clubs })}\n`, {
						headers: { "Content-Type": "application/json" },
					});
				}
				if (side === "players") {
					// PLAYERS ONLY (Apify) — never touches Club News (Bright Data). `pool=A|B` forces a
					// specific pool so both pools can be refreshed deterministically (call once per pool).
					// ASYNC since 2026-10-20: returns once Apify accepts the run; /apify-webhook saves it.
					const pParam = url.searchParams.get("pool");
					const poolArg = pParam === "A" || pParam === "B" ? pParam : undefined;
					const playersSummary = await startSocialScrape(env, ctx, { playersOnly: true, pool: poolArg });
					return new Response(`${JSON.stringify(playersSummary)}\n`, {
						headers: { "Content-Type": "application/json" },
					});
				}
				const summary = await startSocialScrape(env, ctx);
				return new Response(`${JSON.stringify(summary)}\n`, {
					headers: { "Content-Type": "application/json" },
				});
			} catch (e) {
				const err = e as Error;
				return new Response(`refresh-social error: ${err.message}\n`, { status: 500 });
			}
		}

		// POST account deletion: the privileged "right to be forgotten" route. Verifies the
		// caller's Supabase JWT, then service-role deletes their auth.users row (cascading
		// every per-user table). The client can't do this — deleting an auth user needs the
		// service-role key. Registered before the GET-only guard (it's POST + self-checks).
		if (url.pathname === "/account/delete") {
			return handleAccountDelete(request, env, ctx);
		}

		// POST SIWA token exchange: trade Apple's short-lived authorizationCode for a
		// refresh_token (stored on the user's profiles row) so account deletion can revoke
		// the Apple credential (guideline 5.1.1(v)). Verifies the caller's Supabase JWT;
		// before the GET-only guard (it's POST + self-checks secrets).
		if (url.pathname === "/auth/apple-token-exchange") {
			return handleAppleTokenExchange(request, env, ctx);
		}

		// Operator-only Bracket Battle admin: GET /bracket/admin = the page (public shell),
		// POST /bracket/admin/api = key-gated control. Before the GET-only guard (it serves
		// both methods + does its own BRACKET_ADMIN_KEY check).
		if (url.pathname === "/bracket/admin" || url.pathname === "/bracket/admin/api") {
			return handleBracketAdmin(request, env as unknown as BracketEnv & { BRACKET_ADMIN_KEY?: string });
		}

		// Operator-only Know Her Game admin: GET /knowher/admin = the page, POST /knowher/admin/api
		// = key-gated content ops (paste pool → KV, flip manual/auto, view eligible players). Before
		// the GET-only guard (it serves both methods + does its own BRACKET_ADMIN_KEY check).
		if (url.pathname === "/knowher/admin" || url.pathname === "/knowher/admin/api") {
			return handleKnowHerAdmin(request, env as unknown as KnowHerEnv);
		}

		// Automated weekly Know Her Game publish (docs §5): the scheduled Claude routine POSTs the
		// generated pool here. Gated by the DEDICATED KNOWHER_INGEST_KEY (x-ingest-key) — never the
		// master admin key — and reuses the ONE publish path (validate → KV → markFeatured), so the
		// once-per-season pick rotation always advances. Before the GET-only guard (it's POST +
		// self-checks its key). Every outcome emits a diag — an automated pipeline's failures must
		// be loud, never a silent non-publish.
		if (url.pathname === "/knowher/ingest") {
			return handleKnowHerIngest(request, env, ctx);
		}
		if (url.pathname === "/knowher/candidate") {
			return handleKnowHerCandidate(request, env, ctx);
		}
		// The 3-routine split (2026-09-07): the BIO routine stages its career/bio-only partial here; the FUN
		// routine reads it back, appends its fun facts, and stages the combined pool at /knowher/candidate.
		if (url.pathname === "/knowher/candidate/bio") {
			return handleKnowHerBioCandidate(request, env, ctx);
		}
		// The weekend/Monday split (2026-08-12): the VERIFIER stages its cleaned human-only pool here;
		// the MONDAY watcher pass reads it, injects fresh stats + Lever 1, and publishes.
		if (url.pathname === "/knowher/candidate/verified") {
			return handleKnowHerVerifiedCandidate(request, env, ctx);
		}
		if (url.pathname === "/knowher/publish-verified") {
			return handleKnowHerPublishVerified(request, env, ctx);
		}
		// NWSL Trivia content pipeline (roadmap #2): the GENERATOR stages category batches, the VERIFIER
		// reads them back + publishes the yearly grouped pool. Both serve non-GET methods (POST stage/ingest,
		// GET candidate-read), so they MUST precede the GET-only guard.
		if (url.pathname === "/trivia/ingest") {
			return handleTriviaIngest(request, env, ctx);
		}
		if (url.pathname === "/trivia/candidate") {
			return handleTriviaCandidate(request, env, ctx);
		}

		// Operator escape hatch: a KV JSON the app layers over its ESPN-derived playoff bracket,
		// so an ESPN data/format break during the postseason is a server edit, not an App Store
		// release. Dormant unless set. GET public; POST gated by x-admin-key. MUST be before the
		// GET-only guard (it serves both methods + self-checks the key) — else POST 405s and the
		// override can never be SET.
		if (url.pathname === "/playoff-override") {
			return handlePlayoffOverride(request, url, env as unknown as { FEED_TAGS: KVNamespace; BRACKET_ADMIN_KEY?: string });
		}
		// The device-IP club-news fallback POSTs residentially-fetched bytes here (Phase 2b) — a
		// POST route, so it MUST precede the GET-only guard.
		if (url.pathname === "/club-news/normalize") {
			return handleClubNewsNormalize(request, url);
		}
		if (url.pathname === "/club-news/device-report") {
			return handleClubNewsDeviceReport(request, env, ctx);
		}

		// All other routes are GET-only; reject early so the 405 is shared.
		if (request.method !== "GET") {
			return new Response("Method not allowed. Use GET.", {
				status: 405,
				headers: { Allow: "GET" },
			});
		}

		// Forced-update version gate + the Fan Zone order lever. The app calls this at launch and
		// blocks itself if its CFBundleVersion < minBuild. The gate numbers stay hardcoded (bump +
		// redeploy, deliberately trivial); `fanZoneOrder` rides KV so the owner can re-merchandise
		// the Home shelf with no deploy. Short cache so either change propagates within minutes;
		// the app applies the order on its next launch.
		if (url.pathname === "/config") {
			const body: Record<string, unknown> = { minVersion: MIN_APP_VERSION, minBuild: MIN_APP_BUILD };
			try {
				const raw = await env.FEED_TAGS.get(FANZONE_ORDER_KEY);
				if (raw) {
					const order: unknown = JSON.parse(raw);
					if (
						Array.isArray(order) && order.length > 0 &&
						order.every((g) => (FANZONE_GAME_IDS as readonly string[]).includes(g as string))
					) {
						body.fanZoneOrder = order;
					} else {
						// Invalid stored value: omit the field (app falls back) but say so — a
						// silently-ignored lever reads as "the lever is broken".
						emitDiag(env, ctx, "fanZoneOrderInvalid", `stored value rejected: ${raw.slice(0, 120)}`);
					}
				}
			} catch (e) {
				emitDiag(env, ctx, "fanZoneOrderInvalid",
					`read/parse failed: ${e instanceof Error ? e.message : String(e)}`);
			}
			// The Fan Zone kill-switch. Same fail-open contract as the order lever: an absent/invalid
			// value omits `hiddenGames` and the app hides nothing (a game stays on the shelf), and any
			// problem diags LOUD — a silently-ignored kill-switch reads as "the lever is broken".
			try {
				const raw = await env.FEED_TAGS.get(FANZONE_HIDDEN_KEY);
				if (raw) {
					const hidden: unknown = JSON.parse(raw);
					if (
						Array.isArray(hidden) && hidden.length > 0 &&
						hidden.every((g) => (FANZONE_GAME_IDS as readonly string[]).includes(g as string))
					) {
						body.hiddenGames = hidden;
					} else {
						emitDiag(env, ctx, "fanZoneHiddenInvalid", `stored value rejected: ${raw.slice(0, 120)}`);
					}
				}
			} catch (e) {
				emitDiag(env, ctx, "fanZoneHiddenInvalid",
					`read/parse failed: ${e instanceof Error ? e.message : String(e)}`);
			}
			// The schedule-derived KHG calendar. Fails open: any derivation problem omits the field (the app
			// then derives the same rule from its own loaded fixtures) and diags — never blocks /config.
			const khgCalendar = await loadKnowHerCalendar(
				env, fetchKHGCalendarEvents, KHG_COMPILED_ANCHOR, new Date(),
				(kind, detail) => emitDiag(env, ctx, kind, detail));
			if (khgCalendar) body.khgCalendar = khgCalendar;
			return new Response(JSON.stringify(body), {
				status: 200,
				headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" },
			});
		}

		// Owner override for the KHG calendar (Access-gated, portal iframe tab): force a drop Monday
		// paused/live regardless of ESPN, pin the anchor, or clear — and see the live derived calendar.
		if (url.pathname === "/admin/khg-calendar") {
			return handleKHGCalendarAdmin(url, request, env, ctx);
		}

		// The two ESPN routes are transparent caching pass-throughs (shared
		// proxyAndCache). /team-videos is different: it *builds* a response by
		// calling the YouTube Data API and normalizing to ContentCard JSON.
		if (url.pathname === "/scoreboard") {
			// `?league=<slug>` selects the competition (default NWSL). Allowlisted so an
			// arbitrary slug can't be forwarded into an ESPN URL. `league` rides the
			// cache key (independent per competition) but is stripped before ESPN (its
			// scoreboard doesn't take it — the league lives in the path).
			const league = url.searchParams.get("league") ?? "usa.nwsl";
			if (!SCOREBOARD_LEAGUES.has(league)) {
				return new Response(`Unknown league "${league}".`, { status: 400 });
			}
			const upstream = scoreboardUpstream(league);
			// ESPN broke hyphenated `dates=A-B` ranges (2026-09-16) — rewrite to a form it accepts BEFORE
			// hitting it. See classifyScoreboardDates. Non-range shapes pass through unchanged. This rewrite is
			// EXPECTED, not a failure (every current app build still sends the range), so it does NOT emit a
			// diagnostic — it fired on every scoreboard request as constant `scoreboardDateRewrite` telemetry
			// noise (removed 2026-09-18). A genuinely FAILED rewrite still surfaces via apiFailure/staleServe.
			const shape = classifyScoreboardDates(url.searchParams.get("dates"));
			if (shape.mode === "year") {
				const yearURL = new URL(url);
				yearURL.searchParams.set("dates", shape.year);
				return proxyAndCache(yearURL, upstream, chooseScoreboardTTL, ctx, env, true);
			}
			if (shape.mode === "window") {
				return proxyScoreboardWindow(url, upstream, chooseScoreboardTTL, ctx, env, shape.days);
			}
			// bustUpstream: ESPN serves the full-season scoreboard STALE for tens of minutes during
			// live games; force a recompute on every MISS so the app's 30s poll gets fresh data.
			return proxyAndCache(url, upstream, chooseScoreboardTTL, ctx, env, true);
		}
		if (url.pathname === "/summary") {
			// Missing `?event=` isn't validated here — forwarded verbatim, letting
			// ESPN return its own error, exactly as scoreboard doesn't police
			// `dates`/`limit`. `league` IS validated (allowlist — never forward an
			// arbitrary slug into an ESPN URL), defaulting to NWSL for old callers.
			const league = url.searchParams.get("league") ?? "usa.nwsl";
			if (!SCOREBOARD_LEAGUES.has(league)) {
				return new Response(`Unknown league "${league}".`, { status: 400 });
			}
			// bustUpstream: the pending-summary re-check (attendance still 0 after FT) only works if
			// ESPN recomputes — its own CDN serves /summary stale just like /scoreboard, and an
			// unbusted re-check can re-pin the FT-time zero for another 6h window indefinitely.
			// enrich: the attendance-backstop ledger fills a settled match's missing crowd figure
			// (attendance.ts — the one allowed pass-through mutation).
			return proxyAndCache(url, summaryUpstream(league), chooseSummaryTTL, ctx, env, true,
				(body) => enrichSummaryAttendance(env, url.searchParams.get("event"), body));
		}
		if (url.pathname === "/watch/summaries") {
			// The watcher's ONE call per poll for all the /summary bodies it needs (src/watch-summaries.ts).
			return handleWatchSummaries(url, env, ctx);
		}
		if (url.pathname === "/team-videos") {
			return handleTeamVideos(url, env, ctx);
		}
		if (url.pathname === "/feed") {
			return handleFeed(url, env, ctx);
		}
		if (url.pathname === "/feed/players") {
			return handlePlayerDirectory(env);
		}
		if (url.pathname === "/feed/validate-reporter") {
			return handleValidateReporter(request, url, env, ctx);
		}
		if (url.pathname === "/club-news/sources") {
			return handleClubNewsSources();
		}
		if (url.pathname === "/trivia") {
			return handleTrivia(url, env, ctx);
		}
		if (url.pathname === "/knowher") {
			return handleKnowHer(url, env, ctx);
		}
		if (url.pathname === "/knowher/eligible") {
			return handleKnowHerEligible(url, env, ctx);
		}
		if (url.pathname === "/knowher/todo") {
			return handleKnowHerTodo(url, env, ctx);
		}
		if (url.pathname === "/quiz-results") {
			return handleQuizResults(url, env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string }, ctx);
		}
		if (url.pathname === "/predict/community") {
			// Predict the XI community pick distribution. This route is the DEADLINE GATE — it
			// refuses to serve per-player percentages before kickoff − 2h, because readable
			// percentages during picking would flatten the very distribution the feature needs.
			// Kickoff comes from this worker's OWN edge-cached /summary (same closure as /weather;
			// only the immutable header date is read, so no `w=near` and no extra ESPN load).
			const getSummary = async (eventId: string) => {
				const summaryUrl = new URL(`/summary?event=${eventId}`, url);
				// bustUpstream + enrich match the /summary route: this shares its edge cache key, so
				// a MISS here must populate the shared cache exactly as the route would (fresh ESPN
				// bytes, attendance filled from the backstop ledger).
				const resp = await proxyAndCache(summaryUrl, ESPN_SUMMARY, chooseSummaryTTL, ctx, env, true,
					(body) => enrichSummaryAttendance(env, eventId, body));
				return resp.ok ? ((await resp.json()) as never) : null;
			};
			return handlePredictCommunity(
				url,
				env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string },
				ctx,
				getSummary,
				emitDiag as never,
			);
		}
		if (url.pathname === "/headshots") {
			return handleHeadshots(url, env, ctx);
		}
		if (url.pathname === "/crest/manifest") {
			return handleAssetManifest(env);
		}
		if (url.pathname === "/national-teams") {
			return handleNationalTeams(ctx);
		}
		// `/crest/{ABBR}` (preferred) or legacy `/crest?team=ABBR`. `/crest/manifest` is
		// matched earlier, so it never reaches here.
		if (url.pathname === "/crest" || url.pathname.startsWith("/crest/")) {
			return handleCrest(url, env, ctx);
		}
		if (url.pathname === "/roster") {
			return handleRoster(url, env, ctx);
		}
		if (url.pathname === "/match-analytics") {
			return handleMatchAnalyticsGet(url, env, ctx);
		}
		if (url.pathname === "/team-analytics") {
			return handleTeamAnalyticsGet(url, env, ctx);
		}
		if (url.pathname === "/team-stats") {
			return handleTeamStats(url, env, ctx);
		}
		if (url.pathname === "/weather") {
			// Historical kickoff weather for a past match (see weather.ts). The event →
			// (venue, kickoff, state) lookup reuses this worker's OWN edge-cached /summary
			// pass-through — the byte-identical URL the app itself requests, so it's almost
			// always a warm HIT. emitDiag is injected to keep weather.ts self-contained.
			const getSummary = async (eventId: string) => {
				const summaryUrl = new URL(`/summary?event=${eventId}`, url);
				// bustUpstream + enrich match the /summary route (shared edge cache key — see /predict/community).
				const resp = await proxyAndCache(summaryUrl, ESPN_SUMMARY, chooseSummaryTTL, ctx, env, true,
					(body) => enrichSummaryAttendance(env, eventId, body));
				return resp.ok ? ((await resp.json()) as never) : null;
			};
			return handleWeather(url, env, ctx, getSummary, emitDiag);
		}
		if (url.pathname === "/telemetry/recent") {
			return handleTelemetryRecent(request, env);
		}

		return new Response(
			"Not found. This proxy serves GET /scoreboard, /summary, /weather, /team-videos, /feed, /trivia, /knowher, /knowher/eligible, /knowher/todo, /quiz-results, /predict/community, /headshots, /crest, /crest/manifest, /roster, /team-stats, /national-teams, /playoff-override, and POST /telemetry, /analytics.",
			{ status: 404 },
		);
	},

	// B3b — every-other-day cron (`0 12 */2 * *`): START the IG scrapes (Bright Data clubs first, then the
	// async Apify player run) and return; results land at /brightdata-webhook + /apify-webhook in their own
	// invocations (2026-10-20 — waiting on Apify here 524'd on 10/17 and died on 10/19, src/ig-scrape.ts).
	// Decoupled from user requests so Apify spend is pinned to ~1 run per cron (see wrangler.jsonc crons);
	// a failed scrape leaves the last good snapshot serving, and the 15:00 UTC check retries it once.
	async scheduled(controller, env, ctx): Promise<void> {
		// The every-5-min cron drives the Bracket Battle engine (manual-action pickup / auto
		// tally + advance / rotate). The every-other-day cron refreshes the Instagram social
		// cache. The full env is cast to BracketEnv — it carries FEED_TAGS too, so the engine
		// can emit NO-SILENT-FAILURES diag telemetry.
		if (controller.cron === "*/5 * * * *") {
			try {
				await runBracketTick(env as unknown as BracketEnv);
			} catch {
				/* swallow — the next 5-min tick retries; the engine is idempotent */
			}
			// The 15-min error-spike email pager was RETIRED here 2026-09-18: proxy diagnostics moved off KV
			// into the Supabase `server_diagnostics` rollup and now surface in the ONCE-A-DAY digest instead of
			// a sub-hourly page (owner: "a single alert per day"). Genuine core outages still page IMMEDIATELY
			// via runSyntheticChecks below (ESPN down / empty game pool / breaker open), and a dead */5 cron
			// still pages via healthchecks.io — so "the app is actually down" is never quiet, only the routine
			// error-breadcrumb chatter is. A force-flush of this cron isolate's accumulator runs at the end of
			// the tick (after the passes below emit), so a cron-isolate diag isn't lost to eviction.
			// Proxy self-heartbeat (A3, 2026-08-23): the ONE external backstop, extended to the proxy. A
			// dead */5 cron stops these pings → healthchecks.io emails the owner — the failure class no
			// self-hosted alert can cover (a dead worker can't email itself). The watcher pings its own
			// check every minute; this covers the proxy's cron the same way.
			try {
				const hc = (env as unknown as { HEALTHCHECK_URL_PROXY?: string }).HEALTHCHECK_URL_PROXY;
				// BOUNDED (2026-09-12 audit): this was a bare `await fetch(hc)` — the only unbounded external
				// await in the */5 path. A hung healthchecks.io connection would hold the whole scheduled
				// invocation open. fetchBounded aborts at UPSTREAM_FETCH_MS and frees the connection lane.
				if (hc) await fetchBounded(hc);
			} catch {
				/* best-effort; a missed ping just delays a dead-cron alert by one tick */
			}
			// One-shot IG scrape retry (2026-10-20): ONLY the 15:00 UTC tick on a scrape day does anything
			// (a pure time check otherwise — no KV read). Early in the tick so a later pass's CPU kill can't
			// skip it; the re-run itself is two small API calls (the work lands in the webhooks).
			try {
				await maybeRetrySocialScrape(env, ctx, controller.scheduledTime);
			} catch (e) {
				emitDiag(env, ctx, "socialScrapeRetryFail", String((e as Error)?.message ?? e).slice(0, 80));
			}
			// After-match player-stats refresh (2026-10-20): the :00/:30 ticks only; zero ESPN calls to decide,
			// each due club refreshes in its own SELF invocation. Early so a later pass's CPU kill can't skip it.
			try {
				await maybeScheduleStatsRefresh(env, ctx, controller.scheduledTime);
			} catch (e) {
				emitDiag(env, ctx, "teamStatsScheduleFail", String((e as Error)?.message ?? e).slice(0, 80));
			}
			// Scheduled synthetic checks (A4) + client crash/feature aggregate (A5), each internally gated
			// to ~30 min so they ride the shared tick without a new cron trigger, and isolated so an
			// alerting bug can never affect the bracket engine.
			// Gate on each pass's own `:last` result key (written every run) instead of a separate
			// `:due` marker — one KV write/cycle, not two (KV budget; see dueBySnapshot).
			try {
				if (await dueBySnapshot(env, SYNTHETIC_LAST_KEY, 30 * 60 * 1000)) await runSyntheticChecks(env, ctx);
			} catch {
				/* best-effort; the next gated tick retries */
			}
			try {
				if (await dueBySnapshot(env, CLIENTAGG_LAST_KEY, 30 * 60 * 1000)) await scanClientAggregate(env, ctx);
			} catch {
				/* best-effort; the next gated tick retries */
			}
			// Daily digest (A6) — self-gated to the 09:xx UTC window, once/day (owner: "a single alert per
			// day"). The health rollup + analytics pulse + today's proxy-diagnostics error-class total.
			try {
				await maybeSendDailyDigest(env, ctx);
			} catch {
				/* best-effort; retries next day's tick */
			}
			// Attendance backstop: internally gated to ~every 6h (attendance-sweep:last), so this
			// is a no-op on almost every tick. Isolated like the pager — a sweep bug can never
			// affect the bracket engine or alerting.
			try {
				await attendanceSweep(env, (kind, detail) => emitDiag(env, ctx, kind, detail));
			} catch {
				/* swallow — best-effort; the next gated tick retries */
			}
			// Social sources snapshot refresh (Club Beat + News outlets), gated to every 4h (owner 2026-10-20, was
			// hourly per 2026-10-05; gentler on publishers — src/feed-polite.ts). ONE subrequest here: the work runs in its OWN invocation
			// via the SELF service binding, so it never competes with this tick's alerting budget.
			try {
				await triggerSocialSourcesRefresh(env, ctx);
			} catch {
				/* best-effort; the next gated tick retries (staleness shows on the Status board) */
			}
			// Podcasts snapshot refresh — its OWN hourly SELF invocation (own 50-subrequest budget),
			// independent of the 30-min family above so the 23 feed fetches never compete with it.
			try {
				await triggerPodcastsRefresh(env, ctx);
			} catch {
				/* best-effort; the next gated tick retries (staleness shows on the Status board) */
			}
			// Curated Bluesky snapshot (reporters + league accounts): every 15 min, its OWN invocation via
			// SELF — Bluesky is an official API, so the hourly ceiling for unofficial sources doesn't apply.
			try {
				await triggerBlueskyRefresh(env, ctx);
			} catch {
				/* best-effort; the next quarter hour retries (staleness shows on /feed diags) */
			}
			// Image-safety backstop (decoupled from the scrape): classify a small batch of unjudged player
			// thumbnails from the CACHED snapshot — no Apify. Runs EVERY tick (idle-skips when a pool is
			// fully judged, so it's ~1 read when there's no work) to clear a backlog within a few hours and
			// keep steady-state catch well under an hour. Runs LAST so a FREE-tier CPU/subrequest kill can
			// never affect the bracket engine or alerting above (their KV writes are already done). Drops →
			// the Supabase moderation log. Starts on the FIRST tick after deploy (≤5 min = effectively now).
			// 2026-10-20: the pass now runs in its OWN invocation via SELF (own 10ms CPU budget). Run inline as the
			// LAST pass it got only what the bracket + alerting passes left, and most window ticks were killed with
			// exceededCpu (13:15–13:50 UTC on 10/20, 12:05/12:10 on 10/19) — no verdicts saved on those ticks. The
			// window check stays here (a clock check, no KV), so outside 12–14 UTC this costs nothing.
			try {
				await triggerModerationTick(env, ctx);
			} catch {
				/* swallow — best-effort; the next tick retries the remaining unjudged images */
			}
			// End-of-tick: flush any diagnostics this cron isolate accumulated above (synthetic checks, the
			// aggregate scan, attendance sweep) to Supabase, so a cron-isolate diag isn't lost to eviction.
			try {
				flushDiags(env, ctx, true);
			} catch {
				/* best-effort; the accumulator flushes again next tick */
			}
			return;
		}
		// Weekly → rebuild the NWSL↔ESPN player-headshot map. Idempotent; a failure leaves
		// the last good map in KV serving, and the next week retries.
		if (controller.cron === "0 9 * * 1") {
			try {
				await buildHeadshotMap(env);
			} catch {
				/* swallow — next weekly run retries; the stale map stays serving */
			}
			return;
		}
		// Nightly → OBSERVE-MODE roster verification (ESPN × NWSL). Writes a report + diags and
		// changes nothing users see. Nightly rather than weekly because the cost is identical
		// (~36 fetches either way) and ESPN breakage should surface in hours, not up to six days.
		// ⚠️ This explicit branch is REQUIRED: the fall-through below runs the Apify social scrape,
		// so a new cron string without a branch would silently trigger paid scraping every night.
		if (controller.cron === "0 8 * * *") {
			// Respect a deliberate ESPN pause (kill switch) — a nightly ~36-fetch cross-check must not
			// break a maintenance silence. It's observe-only, so skipping a night costs nothing.
			if (await isEspnManuallyPaused(env)) {
				emitDiag(env, ctx, "rosterTruthPaused", "ESPN paused — skipped nightly verification");
				return;
			}
			try {
				await runRosterTruth(env, (events) => emitDiagBatch(env, ctx, events), (copies, unmatched) => saveNwslStatsBackup(env, ctx, copies, unmatched));
			} catch (e) {
				emitDiag(env, ctx, "rosterTruthRunFail", (e as Error).message.slice(0, 80));
			}
			return;
		}
		// Every-other-day IG scrape: starts Bright Data (clubs) then the async Apify run (players), and
		// returns — the results land at the two webhooks. A throw here used to be swallowed silently.
		try {
			await startSocialScrape(env, ctx);
		} catch (e) {
			emitDiag(env, ctx, "socialScrapeStartFail", String((e as Error)?.message ?? e).slice(0, 80));
		}
	},
} satisfies ExportedHandler<Env>;

// ── ESPN upstream circuit breaker (2026-09-15 incident) ───────────────────────────────────────────
// ESPN's endpoints are unofficial; their WAF penalty-boxes an IP that keeps hitting it WHILE blocked
// (429/403 → escalation toward a permanent ban — exactly what a retry storm looks like). So after a run
// of consecutive upstream failures we STOP calling ESPN for a cooldown and serve last-known-good, giving
// the block room to lift and keeping our aggregate footprint on the fandom-app side of ESPN's line.
// GLOBAL via KV so one colo's discovery backs off ALL colos; a per-isolate memo keeps it to ~1 KV read
// per isolate per 30s, not one per request (which would burn the KV read budget at scale).
interface EspnBreakerState { openUntil: number; level: number }
const ESPN_BREAKER_KEY = "espn:breaker:v1";
// A DELIBERATE, owner-set pause (kill switch) — distinct from the AUTO breaker so the health alert can
// page on a real auto-open (ESPN failing) without crying wolf during an intentional maintenance pause.
// Value: `{ until: <ms> }`. Checked by every ESPN path so the pause is COMPLETE, not just scoreboard.
const ESPN_PAUSE_KEY = "espn:pause:until";
let espnPauseMemo: { until: number; at: number } | null = null;

/** Is ESPN deliberately paused (owner kill switch)? 30s in-isolate memo, like the breaker. */
export async function isEspnManuallyPaused(env: Env): Promise<boolean> {
	const now = Date.now();
	if (!espnPauseMemo || now - espnPauseMemo.at >= 30_000) {
		let until = 0;
		try {
			const raw = await env.FEED_TAGS.get(ESPN_PAUSE_KEY);
			if (raw) until = (JSON.parse(raw) as { until?: number }).until ?? 0;
		} catch {
			/* fail open — a KV read error must never itself block ESPN */
		}
		espnPauseMemo = { until, at: now };
	}
	return espnPauseMemo.until > now;
}

// ESPN SHARED FETCHER switch (Option A, 2026-10-08 — see src/espn-fetcher.ts). Setting this KV key (any
// value) sends every app ESPN pass-through back to the old per-data-center direct path within ~30s, with
// no deploy — the rollback lever. Delete the key to turn sharing back on.
const ESPN_FETCHER_OFF_KEY = "espn:fetcher:off";
let espnFetcherOffMemo: { off: boolean; at: number } | null = null;
/** How long the edge waits on the shared fetcher before falling back to its own direct ESPN fetch. Long
 *  enough for a cold 2.6 MB full-season pull through the fetcher; a hang never strands the request. */
const ESPN_FETCHER_TIMEOUT_MS = 10_000;

/** Test hook: drop the 30s kill-switch memo so a test can flip `espn:fetcher:off` and see it at once. */
export function resetEspnFetcherSwitchMemo(): void {
	espnFetcherOffMemo = null;
}

async function isEspnFetcherOff(env: Env): Promise<boolean> {
	const now = Date.now();
	if (!espnFetcherOffMemo || now - espnFetcherOffMemo.at >= 30_000) {
		let off = false;
		try {
			off = (await env.FEED_TAGS.get(ESPN_FETCHER_OFF_KEY)) !== null;
		} catch {
			/* a KV read error leaves sharing ON — the fetcher itself falls back on any failure */
		}
		espnFetcherOffMemo = { off, at: now };
	}
	return espnFetcherOffMemo.off;
}

/** Does this pass-through read go through the shared fetcher? NOT for the match watcher (its service-
 *  binding host is `proxy`) and NOT for `_lc` forced-fresh reads — the watcher's live polls are the
 *  device-proven, owner-sanctioned exception and stay byte-for-byte on the direct path. */
async function useSharedFetcher(url: URL, env: Env): Promise<boolean> {
	if (!env.ESPN_FETCHER) return false;
	if (url.hostname === "proxy" || url.searchParams.has("_lc")) return false;
	return !(await isEspnFetcherOff(env));
}

function espnFetcherStub(env: Env) {
	const ns = env.ESPN_FETCHER!;
	// Pinned to East North America: the hop from US data centers stays ~20–80 ms.
	return ns.get(ns.idFromName("espn"), { locationHint: "enam" });
}

/** Ask the shared fetcher, bounded by ESPN_FETCHER_TIMEOUT_MS. Throws on timeout/unavailable — the
 *  caller treats any throw as "fall back to the direct path". */
async function fetchViaShared(env: Env, upstreamUrl: string, kind: FetcherKind, bust: boolean, windowBucket: string | null): Promise<FetcherResult> {
	return withFetcherTimeout(
		espnFetcherStub(env).fetchShared(upstreamUrl, kind, bust, windowBucket) as Promise<FetcherResult>,
		ESPN_FETCHER_TIMEOUT_MS,
	);
}

/** A shared COMPUTED aggregate (team stats / KHG eligible: ~29 ESPN calls each) takes longer than one
 *  pass-through fetch, so it gets a longer bound before the edge falls back to computing it itself. */
const ESPN_FETCHER_COMPUTE_TIMEOUT_MS = 25_000;

// ── CONTENT STORE ACCESS (2026-10-08 — src/content-store.ts) ───────────────────────────────────────────
// Non-live content state lives in the ContentStore Durable Object, never KV: KV writes are reserved for live
// matches (docs/decisions.md; test/kv-write-guard.spec.ts fails the build on a new KV write). Every content
// read/write goes through these helpers. A write that can't reach the store emits a diag and returns false —
// it NEVER falls back to KV. A read that can't reach it falls back to a KV READ (reads don't touch the cap).
const CONTENT_STORE_TIMEOUT_MS = 8_000;
// (The 2026-10-08 KV→store read-through migration window closed 2026-10-17 and was removed 2026-10-20; the old
// KV copies had all expired. A KV READ now happens only when the store itself is unreachable.)
/** Per-isolate memo for the three Social snapshots, so each /feed build doesn't cost a store request. */
const CONTENT_MEMO_MS = 60_000;
const contentMemo = new Map<string, { value: string | null; at: number }>();
export function resetContentMemo(): void {
	contentMemo.clear();
}

function contentStoreStub(env: Env) {
	const ns = env.CONTENT_STORE!;
	// Pinned next to the ESPN fetcher (East North America): the hop from US data centers stays short.
	return ns.get(ns.idFromName("content"), { locationHint: "enam" });
}

/** Values for these keys (null = missing). `memo` serves from / fills the per-isolate snapshot memo. */
export async function contentGet(
	env: Env,
	ctx: ExecutionContext | undefined,
	keys: string[],
	opts: { memo?: boolean } = {},
): Promise<Map<string, string | null>> {
	const out = new Map<string, string | null>();
	const now = Date.now();
	let remaining = [...new Set(keys)];
	if (opts.memo) {
		remaining = remaining.filter((k) => {
			const m = contentMemo.get(k);
			if (m && now - m.at < CONTENT_MEMO_MS) {
				out.set(k, m.value);
				return false;
			}
			return true;
		});
	}
	if (remaining.length === 0) return out;

	let fromStore: Record<string, string | null> | null = null;
	if (env.CONTENT_STORE) {
		try {
			fromStore = (await withFetcherTimeout(
				contentStoreStub(env).getMany(remaining) as Promise<Record<string, string | null>>,
				CONTENT_STORE_TIMEOUT_MS,
			)) as Record<string, string | null>;
		} catch (e) {
			if (ctx) emitDiagCoalesced(env, ctx, "contentStoreUnavailable", `read: ${String((e as Error)?.message ?? e).slice(0, 80)}`, "content");
		}
	} else if (ctx) {
		emitDiagCoalesced(env, ctx, "contentStoreUnavailable", "read: no CONTENT_STORE binding", "content");
	}

	const kvReadAll = fromStore === null; // store unreachable → KV READ fallback for everything
	await Promise.all(
		remaining.map(async (k) => {
			let v = fromStore?.[k] ?? null;
			if (v === null && kvReadAll) v = await env.FEED_TAGS.get(k).catch(() => null);
			out.set(k, v);
			if (opts.memo) contentMemo.set(k, { value: v, at: now });
		}),
	);
	return out;
}

/** Parse a stored JSON value (null on missing / unparseable). */
function parseJSON<T>(v: string | null | undefined): T | null {
	if (v == null) return null;
	try {
		return JSON.parse(v) as T;
	} catch {
		return null;
	}
}

/** One JSON value (null on missing / unparseable). */
export async function contentGetJSON<T>(env: Env, ctx: ExecutionContext | undefined, key: string, opts: { memo?: boolean } = {}): Promise<T | null> {
	const v = (await contentGet(env, ctx, [key], opts)).get(key) ?? null;
	if (v === null) return null;
	try {
		return JSON.parse(v) as T;
	} catch {
		return null;
	}
}

/** Store these values. Returns false (after a diag) when the store couldn't take them — never writes KV. */
export async function contentPut(env: Env, ctx: ExecutionContext, entries: ContentPut[]): Promise<boolean> {
	if (entries.length === 0) return true;
	if (!env.CONTENT_STORE) {
		emitDiagCoalesced(env, ctx, "contentStoreUnavailable", "write: no CONTENT_STORE binding", "content");
		return false;
	}
	try {
		const res = (await withFetcherTimeout(
			contentStoreStub(env).putMany(entries) as Promise<{ stored: number; oversize: string[] }>,
			CONTENT_STORE_TIMEOUT_MS,
		)) as { stored: number; oversize: string[] };
		const at = Date.now();
		for (const e of entries) if (contentMemo.has(e.key)) contentMemo.set(e.key, { value: e.value, at });
		if (res.oversize.length) emitDiag(env, ctx, "contentStoreOversize", res.oversize.join(", ").slice(0, 200));
		return res.oversize.length === 0;
	} catch (e) {
		emitDiagCoalesced(env, ctx, "contentStoreUnavailable", `write: ${String((e as Error)?.message ?? e).slice(0, 80)}`, "content");
		return false;
	}
}

/** Store a Social snapshot. Throws when the store can't take it (contentPut already emitted the diag), so the
 *  refresh run reports failure instead of looking like success; the previous snapshot keeps serving. */
async function putSnapshot(env: Env, ctx: ExecutionContext, key: string, snap: unknown): Promise<void> {
	if (!(await contentPut(env, ctx, [{ key, value: JSON.stringify(snap) }]))) {
		throw new Error(`content store write failed: ${key}`);
	}
}

/** When `key` was last written (ms), or null when it has never been. On a store failure this answers
 *  "just now" so a due-check can't turn into a retry loop against unofficial sources (hourly-max policy). */
export async function contentWrittenAt(env: Env, ctx: ExecutionContext, key: string): Promise<number | null> {
	if (!env.CONTENT_STORE) return Date.now();
	try {
		const res = (await withFetcherTimeout(
			contentStoreStub(env).writtenAt([key]) as Promise<Record<string, number | null>>,
			CONTENT_STORE_TIMEOUT_MS,
		)) as Record<string, number | null>;
		return res[key] ?? null;
	} catch (e) {
		emitDiagCoalesced(env, ctx, "contentStoreUnavailable", `writtenAt: ${String((e as Error)?.message ?? e).slice(0, 80)}`, "content");
		return Date.now();
	}
}

async function withFetcherTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			p,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`shared fetcher timeout >${ms}ms`)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Ask the shared fetcher for a computed aggregate. Returns null when sharing is off/unavailable (the
 *  caller computes directly, as before); emits `espnFetcherFallback` when the fetcher failed to answer. */
/** An upstream-error response the edge caches for a few minutes, so a blocked ESPN isn't re-asked on every
 *  team-page open in every data center. The app falls back to its own per-athlete path on any non-2xx. */
const AGGREGATE_ERROR_EDGE_TTL = 10 * 60;
function cacheableUpstreamError(ctx: ExecutionContext, cacheKey: Request, res: Response): Response {
	const out = new Response(res.body, res);
	out.headers.set("Cache-Control", `public, max-age=${AGGREGATE_ERROR_EDGE_TTL}`);
	ctx.waitUntil(caches.default.put(cacheKey, out.clone()));
	return out;
}

const ESPN_BREAKER_THRESHOLD = 3; // consecutive upstream failures before opening
// EXPONENTIAL BACKOFF (Gemini: WAF blocks run 15-60 min; polling one WHILE blocked escalates toward a
// ban). A transient ESPN blip opens the breaker once, its first successful probe closes it and resets
// `level` → fast recovery; a SUSTAINED block keeps failing its probes → the cooldown doubles each
// consecutive re-open (10→20→40→60), so we poke the WAF only ~once/hour at steady state.
const ESPN_BREAKER_BASE_COOLDOWN_MS = 10 * 60 * 1000; // 10 min at level 0
const ESPN_BREAKER_MAX_COOLDOWN_MS = 60 * 60 * 1000; // capped at 60 min
const ESPN_BREAKER_KV_TTL = 2 * 60 * 60; // 2h — > max cooldown so `level` survives between probes
const ESPN_BREAKER_MEMO_TTL_MS = 30 * 1000;
let espnBreakerMemo: { openUntil: number; at: number } | null = null;
let espnBreakerFails = 0; // in-isolate consecutive-failure counter (openUntil is the global signal)

/** Pure open/skip decision for a given now vs the last-read openUntil. Exported for tests. */
export function espnBreakerIsOpen(openUntil: number, now: number): boolean {
	return openUntil > now;
}

/** Pure exponential-backoff cooldown for a given re-open level (0 = first open). Exported for tests. */
export function espnBackoffMs(level: number): number {
	return Math.min(ESPN_BREAKER_BASE_COOLDOWN_MS * 2 ** Math.max(0, level), ESPN_BREAKER_MAX_COOLDOWN_MS);
}

/** Is ESPN currently in the penalty box? Reads the global KV flag through a 30s in-isolate memo. */
async function isEspnBreakerOpen(env: Env): Promise<boolean> {
	const now = Date.now();
	if (!espnBreakerMemo || now - espnBreakerMemo.at >= ESPN_BREAKER_MEMO_TTL_MS) {
		let openUntil = 0;
		try {
			const raw = await env.FEED_TAGS.get(ESPN_BREAKER_KEY);
			if (raw) openUntil = (JSON.parse(raw) as EspnBreakerState).openUntil ?? 0;
		} catch {
			/* fail open — a KV read error must never itself block ESPN */
		}
		espnBreakerMemo = { openUntil, at: now };
	}
	return espnBreakerIsOpen(espnBreakerMemo.openUntil, now);
}

/** Record the outcome of an ESPN call. Success → reset + close; `ESPN_BREAKER_THRESHOLD` consecutive
 *  failures → open for the cooldown. KV is written only on the open/close TRANSITION, so a sustained
 *  block costs a handful of writes, not one per request. */
async function recordEspnResult(env: Env, ctx: ExecutionContext, ok: boolean): Promise<void> {
	const now = Date.now();
	if (ok) {
		espnBreakerFails = 0;
		if (espnBreakerMemo && espnBreakerMemo.openUntil > 0) {
			espnBreakerMemo = { openUntil: 0, at: now };
			// Recovery resets the backoff level to 0 → the next block starts short again.
			try { await env.FEED_TAGS.put(ESPN_BREAKER_KEY, JSON.stringify({ openUntil: 0, level: 0 } satisfies EspnBreakerState), { expirationTtl: ESPN_BREAKER_KV_TTL }); } catch { /* best-effort */ }
			emitDiag(env, ctx, "espnBreakerClosed", "ESPN recovered — breaker closed");
		}
		return;
	}
	espnBreakerFails += 1;
	if (espnBreakerFails >= ESPN_BREAKER_THRESHOLD) {
		espnBreakerFails = 0;
		// Grow the cooldown on a SUSTAINED block: read the current re-open level from KV (a transient
		// blip closed on its first good probe, so level is back to 0 and recovery is fast).
		let level = 0;
		try {
			const raw = await env.FEED_TAGS.get(ESPN_BREAKER_KEY);
			if (raw) level = (JSON.parse(raw) as EspnBreakerState).level ?? 0;
		} catch { /* treat as level 0 */ }
		const cooldown = espnBackoffMs(level);
		const openUntil = now + cooldown;
		espnBreakerMemo = { openUntil, at: now };
		try { await env.FEED_TAGS.put(ESPN_BREAKER_KEY, JSON.stringify({ openUntil, level: level + 1 } satisfies EspnBreakerState), { expirationTtl: ESPN_BREAKER_KV_TTL }); } catch { /* best-effort */ }
		emitDiag(env, ctx, "espnBreakerOpen", `ESPN failing — backing off ${Math.round(cooldown / 60000)}m (level ${level}) to avoid a WAF escalation`);
	}
}

// ─── ESPN scoreboard date-shape rewrite (2026-09-16 incident) ──────────────────────────────────
// ESPN broke the hyphenated `dates=A-B` RANGE form on the scoreboard endpoint — every range 400s
// ("Failed to get events endpoint", verified live from a clean IP), which blanked the schedule and the
// live watcher (both send ranges). NON-range forms still work: year-only `dates=YYYY` (full season)
// and single-day `dates=YYYYMMDD`. We rewrite the shapes the app + watcher send BEFORE hitting ESPN
// (classification is pure, in ./scoreboard-dates.ts):
//   • full-season range `YYYY0101-YYYY1231`  → `dates=YYYY`               (one fetch)
//   • live window `<yesterday>-<tomorrow>`   → per-UTC-day fetch + MERGE  (proxyScoreboardWindow)
// This is the central fix: app (all leagues) + watcher all route through /scoreboard, so this one
// rewrite restores every consumer. Callers get cleaned up to stop sending ranges (app build 43,
// watcher) as belt-and-suspenders; this stays the safety net.

// Live window: fetch each UTC day the range spans as a single-day query (which ESPN accepts) and MERGE
// by event id. Cache-bust ONLY the current UTC day — yesterday is settled and tomorrow hasn't started,
// so they cache cheaply; today stays fresh for live scores. This holds the watcher's per-minute
// footprint at ~1 fresh ESPN call, NOT a per-day fan-out. ⚠️ Never rewrite this path to
// `dates=YYYY`-and-filter: a ~2MB uncacheable pull every minute is the wide extraction footprint that
// tripped the WAF. Merging also covers the West-Coast/UTC-midnight straddle (a Sat-night PT game is
// dated Sunday-UTC), so a game live across the boundary is never dropped.
async function proxyScoreboardWindow(
	url: URL,
	upstreamBase: string,
	chooseTTL: (body: ArrayBuffer) => number,
	ctx: ExecutionContext,
	env: Env,
	days: string[],
): Promise<Response> {
	const today = utcYmd(new Date());
	const parts = await Promise.all(
		days.map(async (day) => {
			const dayUrl = new URL(url);
			dayUrl.searchParams.set("dates", day);
			dayUrl.searchParams.delete("_cb"); // we control per-day busting, not the caller
			// ⚠️ STRIP limit: `dates=YYYYMMDD&limit=500` is the "schedule-extraction" shape ESPN serves
			// from its 25–47-min-STALE cache, so a live match reads `pre` for its opening ~half hour (the
			// app's live poll appends limit=500 to the window query). Plain single-day `dates=YYYYMMDD` is
			// FRESH, and a single day is ≤6 games — far under ESPN's 100 default — so limit is never needed
			// here. Live-proven 2026-09-26 (POR–HOU: with limit → pre/0'; without → in). Fixes every shipped
			// app build with no update. See docs/backend.md SCOREBOARD CACHING & FALLBACK.
			dayUrl.searchParams.delete("limit");
			const res = await proxyAndCache(dayUrl, upstreamBase, chooseTTL, ctx, env, day === today);
			try {
				return (await res.json()) as { events?: Record<string, unknown>[]; leagues?: unknown };
			} catch {
				return { events: [] as Record<string, unknown>[] };
			}
		}),
	);
	const seen = new Set<string>();
	const events: Record<string, unknown>[] = [];
	for (const p of parts) {
		for (const e of p.events ?? []) {
			const id = String((e as { id?: unknown }).id ?? "");
			if (id && seen.has(id)) continue;
			if (id) seen.add(id);
			events.push(e);
		}
	}
	const body = JSON.stringify({ leagues: parts.find((p) => p.leagues)?.leagues, events });
	const buf = new TextEncoder().encode(body);
	const headers = new Headers({ "Content-Type": "application/json" });
	headers.set("Cache-Control", `public, max-age=${chooseTTL(buf.buffer as ArrayBuffer)}`);
	return withClientTTL(new Response(body, { status: 200, headers }));
}

/**
 * The shared caching pass-through. Checks the edge cache, and on a MISS forwards
 * the incoming query string verbatim to `upstreamBase`, caches the bytes with a
 * TTL from `chooseTTL`, and returns them unchanged.
 *
 * On an upstream failure it walks a RECOVERY LADDER (2026-08-10 — ESPN 502s its live-window
 * recomputes intermittently; a failed watcher tick delayed V2-LA goal pushes, owner-observed):
 *   1. bust-enabled routes retry once WITHOUT `_cb` — ESPN's own cached copy is near-fresh for
 *      windowed queries and beats any snapshot we could hold (diag: `espnRetryRecovered`, quiet);
 *   2. a stale edge copy under the SAME key (useless for the watcher — its `_cb` URLs are
 *      unique keys that never have one) (diag: `staleServe`, PAGES on a sustained burst);
 *   3. the last-known-good SNAPSHOT: written on every successful bust-route fetch under a
 *      normalized key (`_cb`/`w` stripped), so the watcher's busted polls and the app's clean
 *      polls share it (diag: `staleServe`, pages; served with a 30s client TTL so devices
 *      re-ask as soon as ESPN recovers);
 *   4. else 502 (diag: `apiFailure`, pages) — before this ladder, upstream failures emitted NO
 *      diagnostics at all: the pager was blind to an ESPN outage on the app's hottest routes.
 */
async function proxyAndCache(
	url: URL,
	upstreamBase: string,
	chooseTTL: (body: ArrayBuffer) => number,
	ctx: ExecutionContext,
	env: Env,
	// When true, append a per-fetch `_cb` cache-buster to the UPSTREAM (ESPN) URL only — the edge
	// cache key stays the clean incoming URL, so app traffic still collapses to ≤2 ESPN hits/min. Used
	// by /scoreboard: ESPN's own cache serves the full-season `dates=` query STALE for 25–47 min during
	// live games (device-proven 2026-07-11 — a game stuck at `pre`/`HT`/`70'` while reality was 90'+),
	// and only a query it hasn't cached forces a recompute. `_cb` is the same mechanism the watcher's
	// VAR re-poll uses; every un-stuck moment that night came from exactly this poke. Also used by
	// /summary (2026-08-09): the pending-attendance re-check is pointless if ESPN's CDN answers it
	// with the same stale FT-time snapshot — the zero just gets re-pinned every 6h window.
	bustUpstream = false,
	// The ONE allowed body mutation on this pass-through (owner-approved 2026-08-11): the
	// /summary route fills a settled match's missing attendance from the backstop ledger
	// (enrichSummaryAttendance). Runs BEFORE chooseTTL, so a filled figure settles immutable
	// and both the edge entry and the snapshot store the patched bytes. Anything else must
	// leave this unset — the bytes-unchanged contract stands for every other route and field.
	enrich?: (body: ArrayBuffer) => Promise<ArrayBuffer>,
): Promise<Response> {
	// Cache key = the incoming URL (query string included), so different
	// `dates`/`limit` or `event` values are cached independently — plus CACHE_EPOCH, which is
	// how we invalidate globally (see its comment; the Cache API can't be purged per-colo).
	// ESPN never sees this: the upstream URL is rebuilt from `url.search` below.
	const cache = caches.default;
	const keyURL = new URL(url.toString());
	keyURL.searchParams.set("_e", CACHE_EPOCH);
	const cacheKey = new Request(keyURL.toString(), { method: "GET" });

	const hit = await cache.match(cacheKey);
	if (hit) {
		return withCacheStatus(withClientTTL(hit), "HIT");
	}

	// MISS — forward to ESPN, preserving the incoming query string verbatim.
	const upstream = new URL(upstreamBase);
	upstream.search = url.search;
	// `league` (scoreboard only) is encoded in `upstreamBase`'s path, not an ESPN
	// query param — strip it from the forwarded search. No-op for routes without it.
	upstream.searchParams.delete("league");
	// `w` is a CACHE-KEY-ONLY window bucket (the app sends `w=near` on /summary inside the 2h
	// pre-kickoff window). It forks the edge-cache key so entering the lineup window is a
	// guaranteed MISS → fresh fetch under the short near TTL — an empty pre-lineup shell cached
	// HOURS earlier (with a TTL running to ~kickoff) can no longer mask a freshly posted XI.
	// ESPN must never see it; the caller computes it because only the caller knows kickoff
	// at request time (the proxy would need the body it hasn't fetched yet).
	upstream.searchParams.delete("w");

	// `bust` appends `_cb` per-fetch so ESPN must recompute rather than serve its own stale cache
	// (see bustUpstream). Cache-key unaffected — added AFTER `cacheKey` was built from the clean URL.
	const fetchUpstream = (bust: boolean): Promise<Response> => {
		const u = new URL(upstream.toString());
		if (bust) u.searchParams.set("_cb", String(Date.now()));
		return fetch(u.toString(), {
			headers: { "User-Agent": ESPN_UA, Accept: "application/json" },
		});
	};

	// Circuit breaker (ESPN-fragile routes only): if ESPN is in its penalty box, DON'T call it — go
	// straight to the fallback ladder with the last-known-good. This is what keeps a retry storm from
	// hammering (and escalating) an active WAF block.
	const breakerOpen = bustUpstream && (await isEspnBreakerOpen(env) || await isEspnManuallyPaused(env));
	let espnResponse: Response | null = null;
	// Set when the body came through the SHARED fetcher (Option A): its fetch time + TTL, so the edge copy
	// never outlives the shared one (edgeTtlFor). `fetcherTag` is surfaced as `X-Espn-Fetcher`.
	let sharedLife: { fetchedAt: number; ttlSec: number } | null = null;
	let fetcherTag = "bypass";
	if (breakerOpen) {
		emitDiagCoalesced(env, ctx, "espnBreakerSkip", `${url.pathname} — ESPN paused/broken, skipped`, url.pathname);
	} else {
		// SHARED FETCHER first (one ESPN copy for every data center — src/espn-fetcher.ts). It runs the same
		// `_cb` bust + un-busted retry as the direct path below and never caches a failure, so a non-OK
		// answer drops into the unchanged recovery ladder. ANY problem reaching it → the direct path.
		let sharedHandled = false;
		if (await useSharedFetcher(url, env)) {
			try {
				const kind: FetcherKind = chooseTTL === chooseSummaryTTL ? "summary" : "scoreboard";
				const r = await fetchViaShared(env, upstream.toString(), kind, bustUpstream, url.searchParams.get("w"));
				sharedHandled = true;
				fetcherTag = r.source;
				for (const n of r.notes) emitDiagCoalesced(env, ctx, n.kind, n.detail, url.pathname);
				if (r.retryRecovered) emitDiag(env, ctx, "espnRetryRecovered", `${url.pathname} upstream ${r.retryRecovered} (shared)`);
				if (r.ok && r.body) {
					espnResponse = new Response(r.body, { status: 200, headers: { "Content-Type": r.contentType ?? "application/json" } });
					sharedLife = { fetchedAt: r.fetchedAt, ttlSec: r.ttlSec };
				} else if (r.status >= 200 && r.status <= 599) {
					// Rebuild ESPN's rejection so the espnUpstreamBody diag below reads exactly as before.
					const fi = r.failInfo;
					espnResponse = new Response(fi?.snippet ?? "", {
						status: r.status,
						headers: { server: fi?.server ?? "", "retry-after": fi?.retryAfter ?? "", "cf-ray": fi?.cfRay ?? "" },
					});
				}
				// Feed the breaker ONCE per real ESPN call (coalesced joiners report calledUpstream=false).
				if (bustUpstream && r.calledUpstream) ctx.waitUntil(recordEspnResult(env, ctx, r.ok));
			} catch (e) {
				fetcherTag = "fallback";
				emitDiagCoalesced(env, ctx, "espnFetcherFallback",
					`${url.pathname} — shared fetcher unavailable (${String((e as Error)?.message ?? e).slice(0, 80)}), direct ESPN`, url.pathname);
			}
		}
		if (!sharedHandled) {
			try {
				espnResponse = await fetchUpstream(bustUpstream);
			} catch {
				espnResponse = null;
			}

			// Recovery ladder step 1 — the `_cb` recompute is what ESPN chokes on under live load, so an
			// un-busted retry usually succeeds from ESPN's own cache: near-fresh for windowed queries,
			// strictly better than any snapshot, and it un-blinds a watcher tick that would otherwise skip.
			if (!espnResponse?.ok && bustUpstream) {
				const firstFail = espnResponse ? String(espnResponse.status) : "threw";
				try {
					const retry = await fetchUpstream(false);
					if (retry.ok) {
						emitDiag(env, ctx, "espnRetryRecovered", `${url.pathname} upstream ${firstFail}`);
						espnResponse = retry;
					}
				} catch {
					// fall through to steps 2-4
				}
			}

			// Feed the breaker the definitive ESPN outcome for this call (only when we actually called it).
			if (bustUpstream) ctx.waitUntil(recordEspnResult(env, ctx, !!espnResponse?.ok));
		}
	}

	if (!espnResponse?.ok) {
		const failDetail = `${url.pathname} upstream ${espnResponse ? espnResponse.status : "threw"}`;
		// An app's NWSL full-season request just failed to refresh: record it for the demand-gated Schedule
		// freshness check (see judgeScheduleFreshness). ContentStore, throttled per isolate, never KV.
		if (url.pathname === "/scoreboard" && (url.searchParams.get("league") ?? "usa.nwsl") === "usa.nwsl"
			&& /^\d{4}$/.test(url.searchParams.get("dates") ?? "")
			&& Date.now() - schedRefreshFailRecordedAt > SCHED_REFRESH_FAIL_RECORD_MS) {
			schedRefreshFailRecordedAt = Date.now();
			const rec: SchedRefreshFail = { at: new Date().toISOString(), detail: failDetail };
			ctx.waitUntil(contentPut(env, ctx, [{ key: SCHED_REFRESH_FAIL_KEY, value: JSON.stringify(rec), ttlSec: 7 * 86_400 }]));
		}
		// Diagnose (2026-09-15): capture a BOUNDED snippet of ESPN's rejection + WAF-signalling headers so
		// we can tell a WAF pattern-block (self-heals once traffic drops) from an endpoint change (needs a
		// query fix). Coalesced, so it can't spam; only fires on a real ESPN response (not a throw/skip).
		if (espnResponse) {
			try {
				const body = (await espnResponse.clone().text()).slice(0, 160).replace(/\s+/g, " ").trim();
				const h = (k: string) => espnResponse!.headers.get(k) ?? "";
				emitDiagCoalesced(env, ctx, "espnUpstreamBody",
					`${failDetail} server=${h("server")} retry-after=${h("retry-after")} cf-ray=${h("cf-ray")} body="${body}"`,
					url.pathname);
			} catch {
				/* body read is best-effort — never let it mask the fallback */
			}
		}
		// Step 2 — stale copy under the same key (expired-but-not-evicted edge entry).
		const stale = await serveStale(cache, cacheKey);
		if (stale) {
			emitDiagCoalesced(env, ctx, "staleServe", `${failDetail} — served stale`, url.pathname);
			return withClientTTL(stale);
		}
		// Step 3 — the last-known-good snapshot (normalized key, see snapshotKeyURL). Short client
		// TTL: a device must not pin outage-era data for the usual hour once ESPN recovers.
		const snap = await cache.match(new Request(snapshotKeyURL(url), { method: "GET" }));
		if (snap) {
			emitDiagCoalesced(env, ctx, "staleServe", `${failDetail} — served snapshot`, url.pathname);
			const out = new Response(snap.body, snap);
			out.headers.set("Cache-Control", "public, max-age=30");
			return withCacheStatus(out, "STALE");
		}
		// Step 3.5 — SCOREBOARD ONLY: fall back to the FULL-SEASON snapshot for this league. A windowed
		// live-poll (app) or per-feed watcher query has a snapshot key that SHIFTS daily (dates are kept
		// in the key), so its own snapshot rarely exists — but the full-season snapshot is stable and kept
		// warm by the app's full-season (`dates=YYYY`) load. Serving it (whole schedule, degraded-but-present)
		// beats 502ing, which is what turns an ESPN scoreboard outage into an app error AND a watcher retry
		// storm (2026-09-15 incident: ESPN 400'd every fresh fetch; the watcher re-swept all feeds every tick).
		if (url.pathname === "/scoreboard") {
			const yr = new Date().getUTCFullYear();
			// The canonical full-season snapshot (fullSeasonSnapshotURL) — written by every successful
			// year-mode season fetch. (Until 2026-10-08 this looked up the old `dates=YYYY0101-YYYY1231&limit=500`
			// shape, which nothing has written since the 2026-09-16 year rewrite, so this step never fired.)
			const fullSnap = await cache.match(new Request(fullSeasonSnapshotURL(url.searchParams.get("league") ?? "usa.nwsl", yr), { method: "GET" }));
			if (fullSnap) {
				emitDiagCoalesced(env, ctx, "staleServe", `${failDetail} — served full-season snapshot`, url.pathname);
				const out = new Response(fullSnap.body, fullSnap);
				out.headers.set("Cache-Control", "public, max-age=30");
				return withCacheStatus(out, "STALE");
			}
			// Step 3.6 — DURABLE KV full-season last-good (cross-colo, non-expiring). The per-colo Cache-API
			// snapshot above is 24h + per-colo, so a multi-day ESPN outage expired it and blanked the app
			// (the 2026-09-16 incident). This KV copy survives that. Serve the whole schedule
			// (degraded-but-present) with an honest `proxyCachedAsOf` marker and a 30s client TTL so devices
			// re-ask once ESPN recovers. This is why the NWSL floor is NEVER empty.
			{
				const league = url.searchParams.get("league") ?? "usa.nwsl";
				const kvRec = (await env.FEED_TAGS.get(schedSnapKey(league, yr), "json").catch(() => null)) as SchedSnapRecord | null;
				if (kvRec?.body && typeof kvRec.body === "object") {
					emitDiagCoalesced(env, ctx, "staleServe", `${failDetail} — served durable KV last-good (as of ${kvRec.fetchedAt})`, url.pathname);
					const withMarker = { ...(kvRec.body as Record<string, unknown>), proxyCachedAsOf: kvRec.fetchedAt };
					return withCacheStatus(new Response(JSON.stringify(withMarker), {
						status: 200,
						headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=30" },
					}), "STALE");
				}
			}
			// Step 3.7 — no snapshot ANYWHERE (an aux competition never full-season-loaded, or every copy
			// expired). Serve a VALID EMPTY scoreboard at 200 rather than 502: the watcher reads
			// `events ?? []` so its sweep COMPLETES and its fixture index rebuilds (ending the retry storm),
			// and a feed with no fixtures this window is honestly empty anyway. For NWSL this should be
			// unreachable now (the durable KV last-good at 3.6 always answers). Tag it `X-Proxy-Degraded:
			// outage` so the app can tell a true outage from a genuine "no games" and show an honest retry.
			emitDiagCoalesced(env, ctx, "staleServe", `${failDetail} — served empty (no snapshot)`, url.pathname);
			const empty = new Response(JSON.stringify({ events: [] }), {
				status: 200,
				headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=30", "X-Proxy-Degraded": "outage" },
			});
			return withCacheStatus(empty, "STALE");
		}
		// Step 4 — nothing to serve. This is the only outcome the caller sees as an error.
		emitDiagCoalesced(env, ctx, "apiFailure", `${failDetail} (no fallback)`, url.pathname);
		return upstreamError(espnResponse?.status);
	}

	// Read the body once as bytes so we can both cache it and return it
	// unchanged (modulo the narrowly-scoped `enrich` hook above). Peek at the JSON only to
	// pick a TTL.
	let body = await espnResponse.arrayBuffer();
	if (enrich) body = await enrich(body);
	// Through the shared fetcher, the edge keeps the copy only for the time the SHARED copy has left (so a
	// live copy is never older than the 30s live TTL). Without `enrich` the fetcher's TTL is the edge's own
	// chooser on the same bytes, so the 2.6 MB season isn't re-parsed here; `enrich` can change the TTL
	// (a filled attendance settles a summary), so that path still asks the chooser.
	const ttl = sharedLife
		? edgeTtlFor(enrich ? chooseTTL(body) : sharedLife.ttlSec, sharedLife.fetchedAt, sharedLife.ttlSec, Date.now())
		: chooseTTL(body);

	const headers = new Headers();
	headers.set(
		"Content-Type",
		espnResponse.headers.get("Content-Type") ?? "application/json",
	);
	headers.set("Cache-Control", `public, max-age=${ttl}`);

	// Store a copy in the edge cache (don't block the response on the write). The EDGE entry keeps
	// the full `ttl`; only the client-facing copy is capped.
	const toCache = new Response(body, { status: 200, headers });
	ctx.waitUntil(cache.put(cacheKey, toCache.clone()));

	// Bust-enabled (ESPN-fragile) routes also refresh the last-known-good snapshot — the Cache API
	// costs nothing per write (unlike KV's 1k/day free-tier budget) and is per-colo, which is fine:
	// the watcher's every-minute polls keep ITS colo's snapshot warm, and that colo is exactly where
	// its future failures will look.
	// Skipped for the watcher's `_lc` forced-fresh reads: their snapshot key carries the unique `_lc`, so no
	// later request could ever look it up — the write was pure waste (one dead entry per live poll).
	if (bustUpstream && !url.searchParams.has("_lc")) {
		const snapHeaders = new Headers(headers);
		snapHeaders.set("Cache-Control", `public, max-age=${SNAPSHOT_TTL}`);
		ctx.waitUntil(
			cache.put(
				new Request(snapshotKeyURL(url), { method: "GET" }),
				new Response(body, { status: 200, headers: snapHeaders }),
			),
		);
	}

	// DURABLE full-season last-good → KV (cross-colo, non-expiring; the twin of the per-colo Cache-API
	// snapshot above). ONLY the full-season year-only scoreboard query writes it — after Fix 1 the app's
	// season load arrives as `dates=YYYY`; windowed/live per-day queries never do. Throttled by reading
	// the existing record's `fetchedAt` first (KV reads are free; writes are the scarce 1k/day budget),
	// and it NEVER overwrites a good copy with an empty one. No `expirationTtl` — persists until replaced.
	if (bustUpstream && url.pathname === "/scoreboard" && /^\d{4}$/.test(url.searchParams.get("dates") ?? "")) {
		const league = url.searchParams.get("league") ?? "usa.nwsl";
		const year = Number(url.searchParams.get("dates"));
		// Per-colo canonical full-season snapshot for recovery-ladder step 3.5 (Cache API: free, no KV write).
		// Host- and limit-agnostic, so a failed window/day request in this colo can find it.
		const fullHeaders = new Headers(headers);
		fullHeaders.set("Cache-Control", `public, max-age=${SNAPSHOT_TTL}`);
		ctx.waitUntil(cache.put(
			new Request(fullSeasonSnapshotURL(league, year), { method: "GET" }),
			new Response(body, { status: 200, headers: fullHeaders }),
		));
		const bytes = body; // ArrayBuffer of the (possibly enriched) response
		ctx.waitUntil((async () => {
			try {
				const key = schedSnapKey(league, year);
				const existing = (await env.FEED_TAGS.get(key, "json")) as SchedSnapRecord | null;
				const ageMs = existing?.fetchedAt ? Date.now() - Date.parse(existing.fetchedAt) : Infinity;
				if (ageMs < SCHED_KV_MIN_AGE_MS) return; // write-throttle
				const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { events?: unknown[] };
				if (!parsed.events?.length) return; // never archive an empty season over a good one
				const record: SchedSnapRecord = { fetchedAt: new Date().toISOString(), body: parsed };
				await env.FEED_TAGS.put(key, JSON.stringify(record));
			} catch { /* best-effort — never fail the response on a KV hiccup */ }
		})());
	}

	const out = withCacheStatus(withClientTTL(toCache), "MISS");
	out.headers.set("X-Espn-Fetcher", fetcherTag);
	return out;
}

/**
 * The last-known-good snapshot's cache key: the incoming URL with the per-fetch noise stripped —
 * `_cb` (the watcher's cache-buster makes every busted URL unique, so busted polls could never
 * share a cached entry) and `w` (the pre-kickoff window bucket) — plus the epoch and a `_snap`
 * marker so it can never collide with the live entry. One snapshot per (route, league, dates,
 * limit), shared by the watcher's busted polls and the app's clean ones.
 */
/** Recovery-ladder step 3.5's key: ONE full-season snapshot per (league, year) per colo, independent of the
 *  caller's host and `limit` — written on each successful year-mode season fetch, read when a scoreboard
 *  request fails with no snapshot of its own. Never a real URL; the Cache API only needs a stable key. */
export function fullSeasonSnapshotURL(league: string, year: number): string {
	return `https://snapshot.internal/scoreboard-full?league=${encodeURIComponent(league)}&year=${year}&_e=${CACHE_EPOCH}`;
}

export function snapshotKeyURL(url: URL): string {
	const k = new URL(url.toString());
	k.searchParams.delete("_cb");
	k.searchParams.delete("w");
	k.searchParams.set("_e", CACHE_EPOCH);
	k.searchParams.set("_snap", "1");
	return k.toString();
}

/**
 * Cap what the CLIENT is told to cache, WITHOUT shortening the edge entry's own TTL.
 *
 * ⚠️ Why this exists: a device that caches a response for a year is beyond our reach — no
 * server-side fix can correct it, because the device never asks again. That's not theoretical;
 * `URLSession.shared` honours `max-age`, and we were handing out `max-age=31536000` on match
 * summaries, so the frozen WAS @ UTA copy would have outlived the server fix on any phone that
 * had opened it. Revalidating hourly costs a Worker request but almost never an ESPN fetch (the
 * edge entry is still valid and answers the revalidation), so correctness here is nearly free.
 */
function withClientTTL(response: Response, cap = CLIENT_MAX_TTL): Response {
	const current = Number(/max-age=(\d+)/.exec(response.headers.get("Cache-Control") ?? "")?.[1]);
	if (!Number.isFinite(current) || current <= cap) return response;
	const out = new Response(response.body, response);
	out.headers.set("Cache-Control", `public, max-age=${cap}`);
	return out;
}

/** Return a clone of `response` with an `X-Proxy-Cache` status header set. */
function withCacheStatus(response: Response, status: "HIT" | "MISS" | "STALE"): Response {
	const out = new Response(response.body, response);
	out.headers.set("X-Proxy-Cache", status);
	return out;
}

/** Serve a stale cached copy if one exists, marked `STALE`; else null. */
async function serveStale(cache: Cache, cacheKey: Request): Promise<Response | null> {
	const stale = await cache.match(cacheKey);
	return stale ? withCacheStatus(stale, "STALE") : null;
}

function upstreamError(status?: number): Response {
	const detail = status ? ` (ESPN returned ${status})` : "";
	return new Response(`Upstream ESPN request failed${detail}.`, { status: 502 });
}

/** The stale-or-502 fallback WITH no-silent-failures telemetry (A2, 2026-08-23): serve a stale edge copy
 *  if one exists, else emit a pageable `apiFailure` diag and 502. Before this, the `serveStale(...) ??
 *  upstreamError()` sites returned a BARE 502 with no diagnostic, so an outage on those routes (team
 *  videos, feed, trivia, know-her) was invisible to the error-spike pager. `route` is the
 *  request pathname, so the diag says WHICH surface is down. */
async function serveStaleOr502(env: Env, ctx: ExecutionContext, cache: Cache, cacheKey: Request, route: string): Promise<Response> {
	const stale = await serveStale(cache, cacheKey);
	if (stale) return stale;
	emitDiagCoalesced(env, ctx, "apiFailure", `${route} upstream failed (no fallback)`, route);
	return upstreamError();
}

/**
 * Scoreboard TTL: peek for an in-progress match. ESPN marks each event's state
 * as "pre" | "in" | "post"; any "in" means scores are changing, so cache
 * briefly. If the body isn't the JSON we expect, fall back to the default TTL —
 * the raw bytes are still returned unchanged regardless.
 */
export function chooseScoreboardTTL(body: ArrayBuffer): number {
	try {
		const json = JSON.parse(new TextDecoder().decode(body)) as {
			events?: Array<{
				date?: string;
				status?: { type?: { state?: string } };
				competitions?: Array<{ status?: { type?: { state?: string } } }>;
			}>;
		};
		const events = json.events ?? [];
		const isLive = events.some(
			(event) =>
				event.status?.type?.state === "in" ||
				(event.competitions ?? []).some((c) => c.status?.type?.state === "in"),
		);
		if (isLive) return LIVE_TTL;
		// KICKOFF WINDOW (2026-07-05, BOS vs BAY lesson): the flat 300s pre-match TTL let a stale
		// "everything is pre" snapshot straddle kickoff — the watcher, the V2 Live Activity flip,
		// AND the app's schedule tab (all reading this one cache) lagged the live transition by up
		// to 5 EXTRA minutes on top of ESPN's own late flip (ESPN went "in" ~10 min after the real
		// whistle, clock reset to ~1'). While any match sits "pre" with a kickoff between 2 min out
		// and 45 min AGO (ESPN's observed flip lag), cache at the live cadence so we track ESPN's
		// transition within ~30s instead of ~5 min. ESPN's own lateness is not ours to fix.
		const now = Date.now();
		const leadMs = 2 * 60 * 1000;
		let nearKickoff = false;
		// NEVER STRADDLE A KICKOFF (2026-10-13, USA–ESP): the default TTL went 300 s → 1 h in the 2026-09-15
		// ESPN-footprint pass, but this guard's 2-min lead was sized for 300 s. A "pre" snapshot fetched anywhere
		// in the hour before kickoff was then cached THROUGH kickoff: USA–ESP read "pre" for ~45 min after the
		// whistle in the app AND the watcher (the per-day window merge strips `_cb`). So a pre-match entry now
		// expires no later than its earliest upcoming kickoff's lead point, where the live-cadence window below
		// takes over. Cost: ~1 extra ESPN fetch per day key per kickoff — still 1 h whenever no kickoff is near.
		let untilNextLeadMs = Infinity;
		for (const event of events) {
			const state = event.status?.type?.state ?? (event.competitions ?? [])[0]?.status?.type?.state;
			if (state !== "pre" || !event.date) continue;
			// Normalize ESPN's seconds-less timestamps ("…T17:00Z") before parsing, mirroring the
			// watcher's fixtures.kickoffMs. (V8's Date.parse actually accepts "17:00Z" today, so this is
			// parity + future-proofing on a live-transition-critical path — a silent parse miss here would
			// cache at the default across kickoff and lag the live flip — not a current-format fix.)
			const rawDate = /T\d{2}:\d{2}Z$/.test(event.date) ? event.date.replace("Z", ":00Z") : event.date;
			const kickoff = Date.parse(rawDate);
			if (!Number.isFinite(kickoff)) continue;
			if (now >= kickoff - leadMs && now <= kickoff + 45 * 60 * 1000) nearKickoff = true;
			else if (kickoff - leadMs > now) untilNextLeadMs = Math.min(untilNextLeadMs, kickoff - leadMs - now);
		}
		if (nearKickoff) return LIVE_TTL;
		return Math.max(LIVE_TTL, Math.min(SCOREBOARD_DEFAULT_TTL, Math.floor(untilNextLeadMs / 1000)));
	} catch {
		return SCOREBOARD_DEFAULT_TTL;
	}
}

/** `post` statuses that mean "play stopped but the RESULT IS NOT SETTLED". Mirrors the watcher's
 *  set in `nwslapp-match-watcher/src/events.ts` — keep the two in sync. */
const NON_FINAL_POST_STATUSES = new Set([
	"STATUS_SUSPENDED",
	"STATUS_POSTPONED",
	"STATUS_DELAYED",
	"STATUS_CANCELED",
	"STATUS_CANCELLED",
	"STATUS_ABANDONED",
]);
/** Of those, the ones play can RESUME from within the hour — worth polling at live cadence. */
const RESUMABLE_POST_STATUSES = new Set([
	"STATUS_SUSPENDED",
	"STATUS_DELAYED",
]);

/**
 * Summary TTL: one match, so the state lives at a single path —
 * `header.competitions[0].status.type.state` (NOT the scoreboard's
 * `events[].status…`). Live → 30s; future → once-daily BUT capped at kickoff (see
 * `preKickoffTTL`) so a pre-kickoff shell can't be served stale through the whole live game.
 * Parse failure → safe 1hr default.
 *
 * ⚠️ `post` DOES NOT MEAN FINISHED, and caching it as if it does is uniquely destructive here:
 * unlike the scoreboard (which self-corrects on the next poll) a year-long TTL FREEZES the match
 * permanently. Live-proven 2026-07-31 on WAS @ UTA: suspended for weather at 23', cached at that
 * instant for a year, and 1.9 days later the app was still showing a 23-minute play-by-play and
 * attendance 0 while ESPN had the full 90'+7' and 9,538. The scoreboard healed on resume; the
 * summary could not, because nothing ever asked ESPN again. So "settled" is checked exactly the
 * way the app (`Event.isFinalResult`) and the watcher (`isUnfinishedPost`) check it, FAIL-OPEN:
 * only positive evidence of non-completion downgrades the TTL.
 *
 * ⚠️ And settled is NOT the same as COMPLETE. Attendance arrives late at some venues — hours,
 * occasionally days (verified 2026-07-31: GFC @ BAY was a normal final with attendance still 0
 * two days on). An immutable cache means a number that lands on Tuesday is never seen. So a
 * settled-but-incomplete record re-checks every 6h, and only becomes immutable once the field is
 * actually there — the same "write-once, but only when it's real" rule the kickoff-weather cache
 * uses. Past SUMMARY_PENDING_MAX_AGE_MS the re-check slows to weekly (SUMMARY_PENDING_COLD_TTL)
 * — most NT matches never report attendance at all, and 6h forever would be wasteful — but an
 * incomplete record is NEVER promoted to immutable: pinning a zero for a year is exactly the
 * frozen-attendance regression (2026-08-09), and a weekly demand-driven re-check is nearly free.
 */
export function chooseSummaryTTL(body: ArrayBuffer, now: number = Date.now()): number {
	try {
		const json = JSON.parse(new TextDecoder().decode(body)) as {
			header?: {
				competitions?: Array<{
					date?: string;
					status?: { type?: { state?: string; name?: string; completed?: boolean } };
				}>;
			};
			gameInfo?: { attendance?: number };
		};
		const competition = json.header?.competitions?.[0];
		const type = competition?.status?.type;
		switch (type?.state) {
			case "post": {
				const namedNonFinal = !!type.name && NON_FINAL_POST_STATUSES.has(type.name);
				if (type.completed === false || namedNonFinal) {
					// Not settled. Step DOWN to the hourly tier only when the name explicitly says
					// this won't restart (postponed/canceled/abandoned) — those would otherwise hold a
					// permanent 30s hot path, and they still can't be immutable because the page can
					// gain a rescheduled date. Anything else unsettled — including `completed: false`
					// under a name we don't recognise or one that looks final — stays at live cadence:
					// we don't know why it stopped, and being wrong in that direction costs one fetch
					// per 30s, while being wrong the other way freezes the match (WAS @ UTA).
					const resumable = !namedNonFinal || RESUMABLE_POST_STATUSES.has(type.name!);
					return resumable ? LIVE_TTL : SUMMARY_DEFAULT_TTL;
				}
				// Settled. Immutable only once the record is complete — or old enough that whatever
				// is missing is never coming.
				if ((json.gameInfo?.attendance ?? 0) > 0) return IMMUTABLE_TTL;
				const kickoff = competition?.date ? Date.parse(competition.date) : NaN;
				const giveUp =
					Number.isFinite(kickoff) && now - kickoff > SUMMARY_PENDING_MAX_AGE_MS;
				return giveUp ? SUMMARY_PENDING_COLD_TTL : SUMMARY_PENDING_TTL;
			}
			case "in":
				return LIVE_TTL;
			case "pre":
				return preKickoffTTL(competition?.date);
			default:
				return SUMMARY_DEFAULT_TTL;
		}
	} catch {
		return SUMMARY_DEFAULT_TTL;
	}
}

/**
 * TTL for a "pre" (pre-kickoff) summary — the empty shell ESPN serves before a
 * match starts (no lineups, no plays). We cap it at kickoff so it can NEVER
 * outlive the pre→in transition: otherwise a shell cached minutes before kickoff
 * is served — empty — for the ENTIRE live game and past full-time, until the next
 * daily refresh (the "stale summary" bug). Once this expires around kickoff, the
 * next fetch sees state "in" → LIVE_TTL → the real, populated summary flows.
 *
 * Far-future matches are unaffected: their kickoff is further out than the daily
 * refresh, so the `min` keeps the original once-daily preview cadence.
 *   - missing/unparseable `date` → original daily-refresh behavior (safe fallback).
 *   - kickoff already passed but still "pre" (ESPN status lag / delayed start) →
 *     a short TTL so we re-check and catch the live transition within seconds.
 */
const PRE_KICKOFF_BUFFER = 120;
const LINEUP_WINDOW_SECONDS = 7200;   // 2h out — ESPN posts the starting XI ~1h before kickoff
const LINEUP_WINDOW_TTL = 600;        // 10-min freshness so the app + watcher catch the lineup drop

function preKickoffTTL(date?: string): number {
	const daily = secondsUntilDailyRefresh();
	if (!date) return daily;
	const kickoff = Date.parse(date);
	if (Number.isNaN(kickoff)) return daily;
	const untilKickoff = Math.floor((kickoff - Date.now()) / 1000);
	if (untilKickoff <= 0) return LIVE_TTL;
	// Inside the final ~2h, poll ~every 10 min: a summary cached hours out (capped at kickoff) would
	// otherwise sleep through the ~1h-pre lineup publish, so the app's pre-match view would show a stale
	// pre-lineup shell until kickoff. Still expires by kickoff (the +buffer never overshoots meaningfully).
	if (untilKickoff <= LINEUP_WINDOW_SECONDS) {
		return Math.max(60, Math.min(LINEUP_WINDOW_TTL, untilKickoff + PRE_KICKOFF_BUFFER));
	}
	return Math.max(60, Math.min(daily, untilKickoff + PRE_KICKOFF_BUFFER));
}

/**
 * Seconds until the next daily cache refresh — 07:00 UTC. Future-match preview
 * data (both teams' season averages) only shifts once the day's other matches are
 * final; a west-coast 7pm PT kickoff ends ~1am ET (~05:00 UTC), so 07:00 UTC sits
 * just after the last possible game wraps and converges every future-match cache
 * on one daily refresh.
 *
 * 07:00 UTC is 03:00 US Eastern during the NWSL season (EDT, UTC−4, in effect
 * Mar–Nov) — so this keeps the original "3am ET, after the games settle" intent,
 * but as plain UTC arithmetic with no timezone string-reparse or DST math. The lone
 * edge is a late-season EST date, where 07:00 UTC is 02:00 ET — still early morning,
 * still after games settle, harmless for a once-daily cache. 60s floor avoids a
 * near-zero TTL right at the boundary.
 */
const REFRESH_HOUR_UTC = 7;

function secondsUntilDailyRefresh(): number {
	const now = Date.now();
	const target = new Date(now);
	target.setUTCHours(REFRESH_HOUR_UTC, 0, 0, 0);
	if (target.getTime() <= now) target.setUTCDate(target.getUTCDate() + 1);
	return Math.max(Math.floor((target.getTime() - now) / 1000), 60);
}

// ---------------------------------------------------------------------------
// /team-videos — Home Module 1 "From your teams" (the first ALIVE pipeline).
//
// `GET /team-videos?teams=WAS,POR,…` returns each followed club's recent YouTube
// uploads as `ContentCard` JSON (the app decodes it directly — see the iOS
// `ContentCard` model + `ContentService`). Unlike the ESPN routes this NORMALIZES:
// it resolves each club's uploads playlist, pulls recent videos via the YouTube
// Data API, and maps them to the card shape. The whole response is edge-cached ~1h
// (keyed by the normalized, sorted team list), so one build serves every caller and
// quota use stays trivial.
// ---------------------------------------------------------------------------

/** Minimal shapes for the YouTube Data API responses we read. */
interface YTSnippet {
	title?: string;
	publishedAt?: string;
	channelId?: string;
	resourceId?: { videoId?: string };
}
interface YTItem {
	id?: string;
	snippet?: YTSnippet;
	contentDetails?: { duration?: string };
}

async function handleTeamVideos(
	url: URL,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	const teams = normalizeTeams(url.searchParams.get("teams"));

	const cache = caches.default;
	const cacheUrl = new URL(url);
	cacheUrl.searchParams.set("teams", teams.join(","));
	const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");

	if (!env.YOUTUBE_API_KEY) {
		// Misconfiguration (secret not set) — 503 so the app falls back to its seed.
		return new Response("team-videos unavailable: YOUTUBE_API_KEY not set.", {
			status: 503,
		});
	}

	let cards: unknown[];
	try {
		// YouTube uploads + each club's own article-news (per-club CLUB_NEWS discovery,
		// all 16 clubs) + the club's own IG (read from the cron-built KV snapshot,
		// placement "home"), merged newest-first. News + social are best-effort (neither
		// throws); only a YouTube outage trips the stale/502 fallback below. Club Bluesky
		// lives in the Feed now — IG is the club's Home voice.
		const [videos, articles, social] = await Promise.all([
			buildTeamCards(teams, env.YOUTUBE_API_KEY),
			buildClubNewsCards(teams, env, ctx),
			readSocialCards(env),
		]);
		cards = dedupeByContent(
			[...videos, ...articles, ...socialFor(social, teams, new Set(["home"]))].sort(byTimestampDesc),
		);
	} catch {
		// A YouTube outage serves a stale copy if we have one, else 502 (the app
		// falls back to its seed on any non-2xx).
		return serveStaleOr502(env, ctx, cache, cacheKey, url.pathname);
	}

	const headers = new Headers();
	headers.set("Content-Type", "application/json");
	headers.set("Cache-Control", `public, max-age=${TEAM_VIDEOS_TTL}`);

	const toCache = new Response(JSON.stringify(cards), { status: 200, headers });
	ctx.waitUntil(cache.put(cacheKey, toCache.clone()));
	return withCacheStatus(toCache, "MISS");
}

/** Build the `ContentCard` array for the requested clubs (newest first). */
async function buildTeamCards(teams: string[], apiKey: string): Promise<unknown[]> {
	// Only clubs we have a seed video for can be resolved.
	const known = teams.filter((t) => TEAM_SEED_VIDEO[t]);
	if (known.length === 0) return [];

	// 1. Resolve each club's channel → uploads playlist (one batched call).
	const seedSnippets = await ytVideos(known.map((t) => TEAM_SEED_VIDEO[t]), "snippet", apiKey);
	const channelByVideo = new Map<string, string>();
	for (const v of seedSnippets) {
		if (v.id && v.snippet?.channelId) channelByVideo.set(v.id, v.snippet.channelId);
	}
	const uploadsByTeam = new Map<string, string>();
	for (const abbr of known) {
		const channelId = channelByVideo.get(TEAM_SEED_VIDEO[abbr]);
		// A channel's uploads playlist id is its channel id with "UC" → "UU".
		if (channelId && channelId.startsWith("UC")) {
			uploadsByTeam.set(abbr, "UU" + channelId.slice(2));
		}
	}

	// 2. Recent uploads per club, in parallel (one playlistItems call each). A
	//    single club failing drops only its own cards.
	const perTeam = await Promise.all(
		[...uploadsByTeam.entries()].map(async ([abbr, playlist]) => {
			try {
				const items = await ytPlaylistItems(playlist, UPLOADS_PER_TEAM, apiKey);
				return items
					.filter((it) => it.snippet?.resourceId?.videoId)
					.map((it) => ({ abbr, snippet: it.snippet as YTSnippet }));
			} catch {
				return [];
			}
		}),
	);
	const uploads = perTeam.flat();
	if (uploads.length === 0) return [];

	// 3. Durations (one batched call; optional — a failure just omits them).
	const durationById = new Map<string, string>();
	try {
		const details = await ytVideos(
			uploads.map((u) => u.snippet.resourceId!.videoId!),
			"contentDetails",
			apiKey,
		);
		for (const v of details) {
			const formatted = formatDuration(v.contentDetails?.duration);
			if (v.id && formatted) durationById.set(v.id, formatted);
		}
	} catch {
		/* durations are optional */
	}

	// 4. Map to ContentCard JSON. `undefined` fields are dropped by JSON.stringify,
	//    which the Swift decoder reads as nil. Newest first.
	return uploads
		.map((u) => {
			const vid = u.snippet.resourceId!.videoId!;
			return {
				id: `yt-${vid}`,
				layout: "youtube",
				platform: "youtube",
				placement: "home",
				teamAbbreviation: u.abbr,
				isLeague: false,
				title: u.snippet.title,
				thumbnailURL: `https://img.youtube.com/vi/${vid}/hqdefault.jpg`,
				duration: durationById.get(vid),
				igFallback: false,
				timestamp: u.snippet.publishedAt,
				url: `https://www.youtube.com/watch?v=${vid}`,
				ctaLabel: "Watch on YouTube",
			};
		})
		.sort((a, b) => (a.timestamp ?? "") < (b.timestamp ?? "") ? 1 : -1);
}

/** Just the field the merged-sort needs off a built card. */
type Card = { timestamp?: string };

/**
 * League-news cards for the requested clubs: fetch each curated nwslsoccer.com
 * article and scrape its Open Graph tags into a `newsArticle` ContentCard.
 * Best-effort — a fetch or a missing title drops only that one card (never
 * throws), so a news hiccup can't take down the YouTube cards it's merged with.
 */
const CLUBNEWS_TTL = 2 * 60 * 60; // 2h per-club cache (Home's own route cache is 1h)
// Club News = everything the club published in the window (owner 2026-10-08; was the newest 4). This is a
// SAFETY ceiling, never a target — the 21-day window (SOCIAL_KEEP_DAYS) is what decides; the app shows 7
// days on Home's "See more", reaching back to 21 for a quiet club.
const CLUBNEWS_MAX_PER_CLUB = 30;
/** OG fills one club-news build may spend (each article is filled once, ever — KV `ogn-`): with every
 *  article in the window now kept, an uncapped fill on a cold cache could crowd the 50-subrequest budget. */
const CLUBNEWS_OG_CAP = 8;

/** Home "Club News": each followed club's own recent article-news, via its configured
 *  CLUB_NEWS strategy (rss / index-scrape / fallback). Per-club + best-effort: one
 *  club failing never breaks the others or the route. */
async function buildClubNewsCards(teams: string[], env: Env, ctx: ExecutionContext): Promise<unknown[]> {
	const per = await Promise.all(teams.map((abbr) => clubNewsFor(abbr, env, ctx)));
	return per.flat();
}

/** Resolve one club's news cards: KV cache → primary strategy → outlet fallback,
 *  emitting `diag` telemetry on any official-source miss (NO SILENT FAILURES). */
async function clubNewsFor(abbr: string, env: Env, ctx: ExecutionContext): Promise<unknown[]> {
	const src = CLUB_NEWS[abbr];
	if (!src) return [];

	// CHI/POR block our datacenter IP, so the proxy can NEVER fetch their official club news — the APP
	// fetches it from the device's residential IP instead (ClubNewsFallbackService). Hand Club News to
	// that device path by returning [] here, and deliberately DON'T inject the outlet press fallback: it
	// duplicated the outlet NEWS already shown in Social → Reporters (`buildNewsCards`, placement "feed").
	// Their YT/IG (a separate, unblocked scrape) still fills the section, so it's never blank; a doomed
	// official fetch + its "fallback/empty" diags are pure noise, and device-fallback health is tracked
	// by the Status tab's deviceFallbackCheck (line ~2693), not a per-request diag.
	if (DEVICE_FALLBACK_CLUBS.has(abbr)) return [];

	const cacheKey = `clubnews-${abbr}`;
	const cached = await contentGetJSON<NewsCard[]>(env, ctx, cacheKey);
	if (cached) return cached;

	let cards: NewsCard[] = [];
	try {
		if (src.kind === "rss") cards = await clubRssCards(abbr, src.url);
		else if (src.kind === "index") cards = await clubIndexCards(abbr, src.url, src.articlePath);
		else if (src.kind === "api") cards = await clubApiCards(abbr, src.url);
		// kind === "fallback": handled by the outlet-fallback path below.
	} catch {
		cards = [];
	}

	// A configured OFFICIAL source returning nothing is a failure — surface it (visible in
	// Diagnostics), then fall back so the club is never empty.
	if (cards.length === 0 && src.kind !== "fallback") {
		emitDiag(env, ctx, "clubNewsFallback", abbr);
	}
	if (cards.length === 0) {
		try {
			cards = await buildOutletFallbackCards(abbr);
		} catch {
			cards = [];
		}
	}

	// Fill any MISSING article thumbnail by OG-scraping the article's og:image — WordPress
	// club feeds (e.g. Washington Spirit) don't put the post's FEATURED image in the RSS body,
	// so an article whose image isn't inline lands here text-only. This is the same best-effort,
	// KV-cached enrichment the league/outlet feeds already use; run it BEFORE caching so the
	// recovered image persists in the club cache. Cards that already have an image are skipped.
	// Keep everything in the window, newest first (owner 2026-10-08).
	const cutoff = Date.now() - SOCIAL_KEEP_MS;
	cards = cards.filter((c) => Date.parse(String(c.timestamp)) >= cutoff).sort(byTimestampDesc) as NewsCard[];
	if (cards.length > 0) {
		cards = (await enrichNewsOG(cards, env, ctx, CLUBNEWS_OG_CAP)).cards;
	}

	// Cache the result EITHER WAY (an empty `[]` too). Uncached, an empty club re-scraped its site + the
	// outlet fallbacks on every /team-videos miss — far past the hourly ceiling for unofficial sources
	// (owner policy 2026-10-08, docs/decisions.md). Same 2h TTL as a full result. Stored in the ContentStore,
	// not KV (KV writes are reserved for live matches). The app's device-IP fallback still keys on "no official news".
	if (cards.length === 0) emitDiag(env, ctx, "clubNewsEmpty", abbr); // true miss — flagged, not hidden
	ctx.waitUntil(contentPut(env, ctx, [{ key: cacheKey, value: JSON.stringify(cards), ttlSec: CLUBNEWS_TTL }]).then(() => undefined));
	return cards;
}

/** GET /club-news/sources — each club's official news source (abbr, kind, url). Backs the app's
 *  DYNAMIC device-IP fallback (Phase 2b): when the proxy returns no official news for a followed
 *  club (a datacenter-IP block like CHI), the app looks up the club's URL here, fetches it from
 *  the device's residential IP, and POSTs the bytes to /club-news/normalize. Only clubs with a
 *  url (rss/index/api). */
function handleClubNewsSources(): Response {
	const sources = Object.entries(CLUB_NEWS)
		.filter(([, s]) => "url" in s)
		.map(([abbr, s]) => ({ abbr, kind: s.kind, url: (s as { url: string }).url, deviceFallback: DEVICE_FALLBACK_CLUBS.has(abbr) }));
	const headers = new Headers({ "Content-Type": "application/json" });
	headers.set("Cache-Control", "public, max-age=3600");
	return new Response(JSON.stringify(sources), { status: 200, headers });
}

/** POST /club-news/normalize?abbr=CHI — the device-IP fallback's brains. The app fetched the
 *  club's RSS from a residential IP (bypassing the datacenter block) and POSTs the raw bytes; we
 *  parse them into cards with the SAME logic the proxy uses. RSS-only today (the clean case that
 *  covers CHI + any future RSS-blocked club); an index-blocked club (POR) needs per-article OG
 *  which its own site also blocks, so it isn't supported here — it stays on press fallback. The
 *  user's own device is the only caller and the cards land only in that user's feed. */
async function handleClubNewsNormalize(request: Request, url: URL): Promise<Response> {
	const abbr = (url.searchParams.get("abbr") ?? "").toUpperCase();
	const src = CLUB_NEWS[abbr];
	if (!src || (src.kind !== "rss" && src.kind !== "index")) return jsonResponse([], 200);
	const body = await request.text();
	if (!body || body.length > 900_000) return jsonResponse([], 200); // size-cap a hostile/huge POST
	// No OG-enrich: the club's OWN pages are the very thing the Worker is blocked from, so an
	// OG-scrape would just waste fetches on shells. Cards carry whatever's inline (RSS image / none).
	const cards = src.kind === "rss"
		? rssTextToClubCards(abbr, body)
		: indexHtmlToClubCards(abbr, body, src.url, src.articlePath);
	return jsonResponse(cards, 200);
}

/** POST /club-news/device-report — RETIRED 2026-09-02. The device beacon moved to Supabase
 *  (`club_news_device_health`, upserted by the app directly), off the Worker request budget. This route
 *  is kept as a harmless 200 no-op ONLY so app builds <=39 (which still POST here) don't error during
 *  the transition; the admin Status tab now reads the beacon from Supabase (see fetchDeviceBeacon).
 *  Retire this route entirely once the fleet is on build 40+. */
async function handleClubNewsDeviceReport(_request: Request, _env: Env, _ctx: ExecutionContext): Promise<Response> {
	return jsonResponse({ ok: true }, 200);
}

/** Parse an already-fetched club NEWS INDEX (HTML) into cards — for the device-IP fallback on an
 *  index-kind club that shells the Worker but SSRs the full page to a residential IP (POR/Webflow,
 *  2026-08). Everything is in the index card: the article link + a TITLE-text anchor
 *  (`<a href="/news/…">Title</a>`, ≥10 chars — the cover link holds an <img>, no text) + a hidden
 *  FinSweet `fs-cmssort-field="date"` ISO (via extractIndexDates). No per-article fetch (the club's
 *  article pages are Worker-blocked too). `sourceUrl` gives the origin for absolute links. */
function indexHtmlToClubCards(abbr: string, html: string, sourceUrl: string, articlePath: string): NewsCard[] {
	let origin = "";
	try { origin = new URL(sourceUrl).origin; } catch { return []; }
	const name = CLUB_SOCIAL[abbr]?.name ?? abbr;
	const dates = extractIndexDates(html, articlePath);
	const esc = articlePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`<a\\b[^>]*href="(${esc}[^"?#]+)"[^>]*>\\s*([^<]{10,})\\s*</a>`, "gi");
	const cards: NewsCard[] = [];
	const seen = new Set<string>();
	let m: RegExpExecArray | null;
	while ((m = re.exec(html)) !== null) {
		const path = m[1].replace(/\/$/, "");
		if (seen.has(path)) continue;
		seen.add(path);
		const title = decodeBasicEntities(m[2]).replace(/\s+/g, " ").trim();
		const timestamp = dates.get(path);
		if (!title || !timestamp || isPlaceholderArticle(title)) continue;
		cards.push(clubNewsCard(abbr, origin + path, title, undefined, name, undefined, timestamp, "club"));
		if (cards.length >= CLUBNEWS_MAX_PER_CLUB) break;
	}
	return cards;
}

/** Decode the handful of HTML entities a scraped title actually carries. */
function decodeBasicEntities(s: string): string {
	// Named-punctuation replaces run after `&amp;`→"&" so double-encoded `&amp;mdash;` resolves
	// (same fix as decodeEntities). `&#8211;`/`&#8212;` cover the numeric en/em-dash; the named
	// `&mdash;`/`&ndash;` cover the entity form outlets also emit.
	return s
		.replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").replace(/&#8217;/g, "’")
		.replace(/&quot;/g, '"').replace(/&#8211;/g, "–").replace(/&#8212;/g, "—")
		.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
		.replace(/&mdash;/g, "—").replace(/&ndash;/g, "–")
		.replace(/&rsquo;/g, "’").replace(/&lsquo;/g, "‘")
		.replace(/&ldquo;/g, "“").replace(/&rdquo;/g, "”")
		.replace(/&hellip;/g, "…").replace(/&nbsp;/g, " ");
}

/** Strategy: the club's own RSS/Atom feed → cards (structured, dated; no scraping). */
async function clubRssCards(abbr: string, url: string): Promise<NewsCard[]> {
	const r = await fetch(url, {
		headers: { "User-Agent": BROWSER_UA, Accept: "application/rss+xml, application/xml, text/xml" },
	});
	if (!r.ok) return [];
	return rssTextToClubCards(abbr, await r.text());
}

/** Parse an already-fetched RSS/Atom body into club cards. Split out from clubRssCards so the
 *  device-fallback (POST /club-news/normalize) can reuse it on bytes the APP fetched from a
 *  residential IP when the Worker's datacenter IP is blocked (e.g. CHI). */
function rssTextToClubCards(abbr: string, xml: string): NewsCard[] {
	const name = CLUB_SOCIAL[abbr]?.name ?? abbr;
	const cards: NewsCard[] = [];
	for (const it of parseOutletRSS(xml)) {
		const timestamp = isoNoFraction(it.pubDate);
		if (!timestamp) continue; // undatable → skip rather than fake "now"
		if (isPlaceholderArticle(it.title)) continue; // stub-site default post → not real news
		cards.push(clubNewsCard(abbr, it.link, it.title, it.description, name, it.image, timestamp, "club"));
		if (cards.length >= CLUBNEWS_MAX_PER_CLUB) break;
	}
	return cards;
}

/** Strategy: scrape the club's SSR'd news index for the latest article links, then
 *  OG-scrape each (fetchOG reads JSON-LD dates too). The date gate doubles as the
 *  "is this a real article?" filter — section/category pages carry no date → dropped. */
async function clubIndexCards(abbr: string, indexUrl: string, articlePath: string): Promise<NewsCard[]> {
	const r = await fetch(indexUrl, { headers: { "User-Agent": BROWSER_UA, Accept: "text/html" } });
	if (!r.ok) return [];
	const html = await r.text();
	const links = extractArticleLinks(html, indexUrl, articlePath);
	// Fallback dates for platforms whose article pages carry no machine date but whose index
	// cards do (Gotham/Sanity, Portland/Webflow) — empty for clubs that date off the article.
	const indexDates = extractIndexDates(html, articlePath);
	const name = CLUB_SOCIAL[abbr]?.name ?? abbr;
	const built = await Promise.all(
		links.map(async (link) => {
			try {
				const og = await fetchOG(link);
				const timestamp = isoNoFraction(og.published) ?? indexDates.get(new URL(link).pathname.replace(/\/$/, ""));
				if (!og.title || !timestamp || isPlaceholderArticle(og.title)) return null;
				return clubNewsCard(abbr, link, og.title, og.description, name, og.image, timestamp, "club");
			} catch {
				return null;
			}
		}),
	);
	return built.filter((c): c is NewsCard => c !== null).slice(0, CLUBNEWS_MAX_PER_CLUB);
}

/** Strategy: a club's JSON news API. NC Courage is a Next.js/RSC site whose HTML carries no
 *  article list, but its SDP `dapi` endpoint (`/api/dapi/selection/latest-news`) returns clean
 *  JSON that IS reachable from the Worker (unlike the bot-shell HTML), with everything inline:
 *  `title`, `url`, `contentDate`, `summary`, and a `thumbnail.templateUrl` (a Cloudinary URL with
 *  a `{formatInstructions}` size slot). Map items → cards directly; no per-article OG scrape. */
async function clubApiCards(abbr: string, url: string): Promise<NewsCard[]> {
	const r = await fetch(url, { headers: { "User-Agent": BROWSER_UA, Accept: "application/json" } });
	if (!r.ok) return [];
	const data = (await r.json()) as { items?: Array<Record<string, unknown>> };
	const name = CLUB_SOCIAL[abbr]?.name ?? abbr;
	const cards: NewsCard[] = [];
	for (const it of data.items ?? []) {
		if (typeof it.type === "string" && it.type !== "story") continue; // articles only, not photo/video widgets
		const title = typeof it.title === "string" ? it.title : undefined;
		const link = typeof it.url === "string" ? it.url : undefined;
		const timestamp = isoNoFraction(typeof it.contentDate === "string" ? it.contentDate : undefined);
		if (!title || !link || !timestamp || isPlaceholderArticle(title)) continue;
		const summary = typeof it.summary === "string" ? it.summary : undefined;
		const thumb = it.thumbnail as { templateUrl?: string; thumbnailUrl?: string } | undefined;
		// `{formatInstructions}` is a Cloudinary transformation string, NOT a named transform: the
		// width transform is `w_768`. A `t_` prefix means "named transformation called w_768", which
		// this account doesn't define → Cloudinary 400s (a 0-byte error gif) and the card renders a
		// broken image. Live-verified 2026-09-04: `t_w_768` → 400, `w_768` → 200. (NC Courage.)
		const image = thumb?.templateUrl?.replace("{formatInstructions}", "w_768") ?? thumb?.thumbnailUrl;
		cards.push(clubNewsCard(abbr, link, title, summary, name, image, timestamp, "club"));
		if (cards.length >= CLUBNEWS_MAX_PER_CLUB) break;
	}
	return cards;
}

/** Strategy / fallback: a club's recent news filtered from the curated NWSL outlet RSS
 *  feeds (NEWS_FEEDS — the same feeds /feed already pulls successfully from the Worker).
 *  Press, not club-official → sourceType "news". NOTE: this replaced a per-club Google
 *  News RSS fallback, which returns EMPTY to Cloudflare Workers (datacenter IPs get a
 *  consent/empty page) — caught only by the deploy-time health check + clubNewsEmpty
 *  telemetry, never locally. Use a Workers-reachable source here, always. */
async function buildOutletFallbackCards(abbr: string): Promise<NewsCard[]> {
	const match = clubNewsMatcher(abbr);
	const perFeed = await Promise.all(
		NEWS_FEEDS.map(async (feed) => {
			try {
				const r = await fetchBounded(feed.url, {
					headers: {
						"User-Agent": BROWSER_UA,
						Accept: "application/rss+xml, application/xml, text/xml",
					},
				});
				if (!r.ok) return [] as NewsCard[];
				const xml = await r.text();
				// Match each RAW item block (title + body/content:encoded + categories), not
				// just parseOutletRSS's excerpt — outlets often name a club only in the
				// article body, which the <description> excerpt omits (that hid NC's coverage).
				const blocks = xml.match(/<(?:item|entry)[\s>][\s\S]*?<\/(?:item|entry)>/g) ?? [];
				const out: NewsCard[] = [];
				for (const block of blocks) {
					if (!match(block)) continue;
					const it = parseOutletRSS(block)[0];
					if (!it) continue;
					const timestamp = isoNoFraction(it.pubDate);
					if (!timestamp) continue;
					out.push(clubNewsCard(abbr, it.link, it.title, it.description, feed.source, it.image, timestamp, "news"));
				}
				return out;
			} catch {
				return [] as NewsCard[];
			}
		}),
	);
	return perFeed.flat().sort(byTimestampDesc).slice(0, CLUBNEWS_MAX_PER_CLUB) as NewsCard[];
}

/** Match an article's text to a club for the outlet fallback: the club's name (with and
 *  without an FC/SC suffix) plus a distinctive press nickname where the name and the way
 *  outlets refer to the club differ. Terms <4 chars are dropped (too generic). */
function clubNewsMatcher(abbr: string): (text: string) => boolean {
	const name = CLUB_SOCIAL[abbr]?.name ?? abbr;
	const terms = new Set<string>([name, name.replace(/\s+(FC|SC)$/i, "")]);
	const nick: Record<string, string> = { GFC: "Gotham", NC: "Courage", POR: "Thorns" };
	if (nick[abbr]) terms.add(nick[abbr]);
	const lowered = [...terms].map((t) => t.toLowerCase()).filter((t) => t.length >= 4);
	return (text) => {
		const low = text.toLowerCase();
		return lowered.some((t) => low.includes(t));
	};
}

/** One Home club-news card (newsArticle layout). `sourceType` is "club" for the club's
 *  own site, "news" for the outlet fallback. */
/** Normalize a club-news thumbnail: (a) a BLANK/whitespace image → `undefined` so the field is
 *  OMITTED, never emitted as `""`. An empty-string `thumbnailURL` crashes the app's decode
 *  (Swift's `URL: Decodable` throws on ""), and because the content routes decode `[ContentCard]`
 *  all-or-nothing, one thumbnail-less article blanked a follower's whole Club News module
 *  (live 2026-09-06, NC Courage). The app now also coerces "" → nil defensively, but the field
 *  should never leave here blank. (b) Upgrade a cleartext `http://` image to `https://`: iOS App
 *  Transport Security blocks cleartext image loads by DEFAULT, so an `http://` thumbnail never
 *  loads in-app (silent blank box) — and since it can't load either way, upgrading is strictly
 *  safe. Live-verified 2026-09-04: Seattle Reign's Squarespace og:image is
 *  `http://static1.squarespace.com/...`, which 301s to the same asset on
 *  `https://images.squarespace-cdn.com/...` (200). Leaves https/relative as-is. */
function httpsImage(url: string | undefined): string | undefined {
	const u = url?.trim();
	if (!u) return undefined;
	return u.startsWith("http://") ? "https://" + u.slice("http://".length) : u;
}

function clubNewsCard(
	abbr: string,
	url: string,
	headline: string,
	blurb: string | undefined,
	sourceName: string,
	image: string | undefined,
	timestamp: string,
	sourceType: "club" | "news",
): NewsCard {
	image = httpsImage(image);
	return {
		id: `clubnews-${hashId(url)}`,
		layout: "newsArticle",
		platform: "article",
		placement: "home",
		sourceType,
		teamAbbreviation: abbr,
		isLeague: false,
		headline,
		blurb,
		sourceName,
		thumbnailURL: image,
		igFallback: false,
		timestamp,
		url,
		ctaLabel: sourceType === "club" ? "Read more" : "Read article",
	};
}

/** Extract candidate article URLs from a club's news-index HTML: links under `articlePath`
 *  whose FINAL path segment looks like an article slug (a long, multi-word title), minus
 *  obvious non-articles (tag/author/page/category/video/search/feed). Host match is
 *  www-insensitive and the slug may be NESTED under a section (e.g. some sites file
 *  articles as `/news/<category>/<slug>/`). Permissive by design — the date gate in
 *  clubIndexCards is the final article filter. */
export function extractArticleLinks(html: string, indexUrl: string, articlePath: string, max = 12): string[] {
	const origin = new URL(indexUrl).origin;
	const host = new URL(indexUrl).hostname.replace(/^www\./, "");
	const deny = /\/(tags?|authors?|page|categor(?:y|ies)|videos?|search|archive|feed|rss)(\/|$|\.)/i;
	const seen = new Set<string>();
	const out: string[] = [];
	const hrefRe = /href="([^"#?]+)"/gi;
	let m: RegExpExecArray | null;
	while ((m = hrefRe.exec(html)) !== null && out.length < max) {
		let abs: URL;
		try {
			abs = m[1].startsWith("http") ? new URL(m[1]) : new URL(m[1], origin);
		} catch {
			continue;
		}
		if (abs.hostname.replace(/^www\./, "") !== host) continue; // same site, www-insensitive
		if (!abs.pathname.startsWith(articlePath)) continue;
		const rest = abs.pathname.slice(articlePath.length).replace(/\/$/, "");
		if (!rest) continue; // the index itself
		if (deny.test(abs.pathname)) continue;
		// An article slug is a long, multi-word title; a section/category segment is short.
		// This (not "direct child only") is what tells an article from a listing page and
		// allows nested `/news/<category>/<slug>/` paths.
		const lastSeg = rest.split("/").pop() ?? "";
		const hyphens = (lastSeg.match(/-/g) ?? []).length;
		if (lastSeg.length < 24 && hyphens < 3) continue;
		const u = abs.origin + abs.pathname;
		if (seen.has(u)) continue;
		seen.add(u);
		out.push(u);
	}
	return out;
}

const MONTH_NUM: Record<string, number> = (() => {
	const full = "january february march april may june july august september october november december".split(" ");
	const m: Record<string, number> = {};
	full.forEach((name, i) => {
		m[name] = i + 1;
		m[name.slice(0, 3)] = i + 1; // 3-letter abbreviations (Jul, Aug, Sept→sep)
	});
	m["sept"] = 9;
	return m;
})();

/** The first publish date found in a chunk of index HTML, as a strict `…Z` datetime at
 *  noon UTC (date-only sources have no time; noon keeps same-day ordering sane). Tries a
 *  machine field first (Webflow/FinSweet hidden `fs-cmssort-field="date">2026-07-31`), then
 *  a visible "August 2, 2026" / "Jul 31, 2026". Returns undefined if neither is present. */
function firstIndexDate(block: string): string | undefined {
	const iso = block.match(/fs-cmssort-field="date"[^>]*>\s*(20\d\d-\d\d-\d\d)/);
	if (iso) return `${iso[1]}T12:00:00Z`;
	const vis = block.match(/\b([A-Z][a-z]{2,8}) (\d{1,2}), (20\d\d)\b/);
	if (vis) {
		const mo = MONTH_NUM[vis[1].toLowerCase()];
		if (mo) return `${vis[3]}-${String(mo).padStart(2, "0")}-${String(Number(vis[2])).padStart(2, "0")}T12:00:00Z`;
	}
	return undefined;
}

/** Map each index article link → its publish date, for platforms whose ARTICLE pages carry
 *  no machine-readable date but whose INDEX cards do (Gotham's Sanity site shows a visible
 *  date per card; Portland's Webflow/FinSweet grid carries a hidden ISO sort field). Keys are
 *  the article PATHNAME (trailing slash stripped) to match `clubIndexCards`. Used ONLY as a
 *  fallback when `fetchOG` finds no date, so it can't disturb clubs that date fine off their
 *  article pages (their index carries neither pattern → empty map → no-op). Exported for tests. */
export function extractIndexDates(html: string, articlePath: string): Map<string, string> {
	const links: { pos: number; path: string }[] = [];
	const seen = new Set<string>();
	const esc = articlePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const re = new RegExp(`href="(${esc}[^"?#]+)"`, "gi");
	let m: RegExpExecArray | null;
	while ((m = re.exec(html)) !== null) {
		const path = m[1].replace(/\/$/, "");
		if (seen.has(path)) continue;
		seen.add(path);
		links.push({ pos: m.index, path });
	}
	const out = new Map<string, string>();
	for (let i = 0; i < links.length; i++) {
		const end = i + 1 < links.length ? links[i + 1].pos : Math.min(html.length, links[i].pos + 3000);
		const d = firstIndexDate(html.slice(links[i].pos, end));
		if (d) out.set(links[i].path, d);
	}
	return out;
}

/** Supabase secrets the account-delete route needs. They're Worker secrets (set via
 *  `wrangler secret`, used by the bracket engine too) but may not be in the generated
 *  Env typing, so we read them through a narrow cast. */
type SupabaseAdminEnv = { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string };

const jsonResponse = (body: unknown, status: number): Response =>
	new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** POST /account/delete — permanently delete the caller's account (App Store "account
 *  deletion" requirement + GDPR right-to-be-forgotten). Flow:
 *    1. Require a `Bearer <supabase-jwt>` — the caller's session token.
 *    2. Verify it against Supabase Auth (`GET /auth/v1/user`) → the real user id. We
 *       NEVER trust a client-supplied id; the token is the only identity source.
 *    3. Service-role hard-delete that auth user (`DELETE /auth/v1/admin/users/{id}`),
 *       which cascades every per-user row (the cascade migration backs this).
 *  Fails LOUD: every error path emits diag + returns a non-2xx, so the app never reports
 *  a successful delete while the data still exists. */
async function handleAccountDelete(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") {
		return jsonResponse({ error: "use POST" }, 405);
	}
	// Secrets checked first (before auth) so a tokenless health probe can tell apart
	// route-missing (404) / secret-missing (500) / ready (401). Leaks only "configured
	// or not", never a value.
	const cfg = env as unknown as SupabaseAdminEnv;
	if (!cfg.SUPABASE_URL || !cfg.SUPABASE_SERVICE_ROLE_KEY) {
		emitDiag(env, ctx, "accountDeleteMisconfig", "missing supabase secrets");
		return jsonResponse({ error: "server misconfigured" }, 500);
	}
	const base = cfg.SUPABASE_URL.replace(/\/$/, "");

	const authz = request.headers.get("Authorization") ?? "";
	const token = authz.startsWith("Bearer ") ? authz.slice(7).trim() : "";
	if (!token) {
		return jsonResponse({ error: "missing bearer token" }, 401);
	}

	// 2. Verify the JWT → user id.
	let userId: string;
	try {
		const userResp = await fetch(`${base}/auth/v1/user`, {
			headers: { Authorization: `Bearer ${token}`, apikey: cfg.SUPABASE_SERVICE_ROLE_KEY },
		});
		if (!userResp.ok) {
			emitDiag(env, ctx, "accountDeleteAuth", `verify ${userResp.status}`);
			return jsonResponse({ error: "invalid or expired session" }, 401);
		}
		const user = (await userResp.json()) as { id?: string };
		if (!user.id) {
			emitDiag(env, ctx, "accountDeleteAuth", "no user id in token");
			return jsonResponse({ error: "invalid session" }, 401);
		}
		userId = user.id;
	} catch (e) {
		emitDiag(env, ctx, "accountDeleteAuth", `verify threw: ${(e as Error).message.slice(0, 40)}`);
		return jsonResponse({ error: "could not verify session" }, 502);
	}

	// 2b. Revoke the Sign in with Apple credential (guideline 5.1.1(v)) BEFORE deleting,
	// so Apple stops treating the user as linked. Best-effort and fully non-fatal: a
	// missing token (existing users pre-migration), unconfigured SIWA secrets, or Apple
	// being down must NEVER block the delete — the user's data always gets removed. Every
	// branch emits a diag (no silent failures), then we fall through to the cascade.
	const appleEnv = env as unknown as AppleAuthEnv;
	try {
		if (!appleEnv.SIWA_PRIVATE_KEY || !appleEnv.SIWA_KEY_ID || !appleEnv.APPLE_TEAM_ID) {
			emitDiag(env, ctx, "appleRevokeSkip", "siwa not configured");
		} else {
			const refreshToken = await readAppleRefreshToken(appleEnv, userId);
			if (!refreshToken) {
				emitDiag(env, ctx, "appleRevokeSkip", `no token ${userId.slice(0, 8)}`);
			} else {
				await revokeRefreshToken(appleEnv, refreshToken);
				emitDiag(env, ctx, "appleRevoked", userId.slice(0, 8));
			}
		}
	} catch (e) {
		emitDiag(env, ctx, "appleRevokeFail", `${(e as Error).message.slice(0, 60)}`);
	}

	// 3. Hard-delete the auth user (default is a hard delete → FK cascade fires).
	try {
		const delResp = await fetch(`${base}/auth/v1/admin/users/${userId}`, {
			method: "DELETE",
			headers: {
				apikey: cfg.SUPABASE_SERVICE_ROLE_KEY,
				Authorization: `Bearer ${cfg.SUPABASE_SERVICE_ROLE_KEY}`,
			},
		});
		if (!delResp.ok) {
			const body = (await delResp.text()).slice(0, 60);
			emitDiag(env, ctx, "accountDeleteFail", `${delResp.status} ${body}`);
			return jsonResponse({ error: `deletion failed (${delResp.status})` }, 502);
		}
	} catch (e) {
		emitDiag(env, ctx, "accountDeleteFail", `delete threw: ${(e as Error).message.slice(0, 40)}`);
		return jsonResponse({ error: "deletion failed" }, 502);
	}

	emitDiag(env, ctx, "accountDeleted", userId.slice(0, 8));
	return jsonResponse({ ok: true }, 200);
}

/** POST /auth/apple-token-exchange — trade Apple's short-lived authorizationCode for a
 *  refresh_token and store it on the caller's profiles row (for later SIWA revocation).
 *  Body: { authorizationCode: string, userId: string }. Flow:
 *    1. Require Bearer <supabase-jwt>; verify against Supabase Auth → the real user id.
 *       We NEVER trust the client-supplied userId; it must match the token's id.
 *    2. Exchange the code at Apple (ES256 client_secret JWT), then upsert the
 *       refresh_token onto profiles.
 *  Fire-and-forget on the app side: failures emit diag + a non-2xx (the user's account
 *  still works; they just get a token on their next sign-in). */
async function handleAppleTokenExchange(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") {
		return jsonResponse({ error: "use POST" }, 405);
	}
	// Secrets checked before auth so a tokenless health probe tells apart route-missing
	// (404) / secret-missing (500) / ready (401). Leaks only "configured or not".
	const cfg = env as unknown as AppleAuthEnv;
	if (!cfg.SUPABASE_URL || !cfg.SUPABASE_SERVICE_ROLE_KEY) {
		emitDiag(env, ctx, "appleExchangeMisconfig", "missing supabase secrets");
		return jsonResponse({ error: "server misconfigured" }, 500);
	}
	if (!cfg.SIWA_PRIVATE_KEY || !cfg.SIWA_KEY_ID || !cfg.APPLE_TEAM_ID) {
		emitDiag(env, ctx, "appleExchangeMisconfig", "missing siwa secrets");
		return jsonResponse({ error: "server misconfigured" }, 500);
	}
	const base = cfg.SUPABASE_URL.replace(/\/$/, "");

	const authz = request.headers.get("Authorization") ?? "";
	const token = authz.startsWith("Bearer ") ? authz.slice(7).trim() : "";
	if (!token) {
		return jsonResponse({ error: "missing bearer token" }, 401);
	}

	// 1. Verify the JWT → user id (same pattern as handleAccountDelete).
	let userId: string;
	try {
		const userResp = await fetch(`${base}/auth/v1/user`, {
			headers: { Authorization: `Bearer ${token}`, apikey: cfg.SUPABASE_SERVICE_ROLE_KEY },
		});
		if (!userResp.ok) {
			emitDiag(env, ctx, "appleExchangeAuth", `verify ${userResp.status}`);
			return jsonResponse({ error: "invalid or expired session" }, 401);
		}
		const user = (await userResp.json()) as { id?: string };
		if (!user.id) {
			emitDiag(env, ctx, "appleExchangeAuth", "no user id in token");
			return jsonResponse({ error: "invalid session" }, 401);
		}
		userId = user.id;
	} catch (e) {
		emitDiag(env, ctx, "appleExchangeAuth", `verify threw: ${(e as Error).message.slice(0, 40)}`);
		return jsonResponse({ error: "could not verify session" }, 502);
	}

	// Parse the body; the client-supplied userId must match the token's id.
	let body: { authorizationCode?: string; userId?: string };
	try {
		body = (await request.json()) as { authorizationCode?: string; userId?: string };
	} catch {
		return jsonResponse({ error: "invalid JSON body" }, 400);
	}
	if (!body.authorizationCode) {
		return jsonResponse({ error: "missing authorizationCode" }, 400);
	}
	// Case-insensitive: Supabase returns a lowercase UUID, while the app's
	// UUID.uuidString is uppercase — same id, different case. The stored row keys off
	// the authoritative token-derived `userId`, never the body value.
	if (body.userId && body.userId.toLowerCase() !== userId.toLowerCase()) {
		emitDiag(env, ctx, "appleExchangeAuth", "body userId != token userId");
		return jsonResponse({ error: "user mismatch" }, 403);
	}

	// 2. Exchange at Apple + store. Either step failing is non-fatal to the user (the app
	// treats this fire-and-forget), but we fail LOUD with a diag + non-2xx.
	try {
		const refreshToken = await exchangeAuthorizationCode(cfg, body.authorizationCode);
		await storeAppleRefreshToken(cfg, userId, refreshToken);
	} catch (e) {
		emitDiag(env, ctx, "appleExchangeFail", `${(e as Error).message.slice(0, 60)}`);
		return jsonResponse({ error: "token exchange failed" }, 502);
	}

	emitDiag(env, ctx, "appleTokenStored", userId.slice(0, 8));
	return jsonResponse({ ok: true }, 200);
}

// ── Server diagnostics: NO SILENT FAILURES, folded into a bounded Supabase rollup (2026-09-18) ────
// emitDiag/emitDiagBatch were the ONLY user-scaling KV WRITE left in the proxy — one `sdiag:` .put per
// proxy-side error, PER REQUEST — and that write shared the 1,000/day ACCOUNT-WIDE KV cap with the live-match
// watcher (MATCH_STATE). A diagnostics storm (an ESPN blip hammering staleServe/apiFailure on a user path at
// 1k DAU) could exhaust the budget and STARVE live-game push writes → the V2 Live Activity breaks mid-game.
// Observability must degrade, never crash the product. So server diagnostics now fold into the Supabase
// rollup `server_diagnostics` (record_server_diagnostics — the server twin of client_diagnostics, which did
// the same for the app's `/telemetry`) → ZERO KV writes for diagnostics at ANY user count. Supabase has no
// read/write op cap (only DB size, which the day-grained table + 30-day prune bound). See
// supabase/migration_server_diagnostics.sql + docs/stress-testing.md §7.
//
// Per-isolate accumulator keyed by KIND (the table's PK dimension alongside `day`), flushed LEADING-EDGE +
// time-gated on emit: the FIRST error in an isolate flushes immediately (so a rare quiet-day event is never
// lost to isolate eviction), then further events coalesce and flush at most once per DIAG_FLUSH_INTERVAL_MS —
// a spike costs ~1 Supabase RPC/min/isolate, not one write per event. Module-global state is per-isolate +
// ephemeral, so a handful of un-flushed tail events can be lost on eviction: an accepted trade for a
// non-user-facing spine (the whole point of the move). The cron force-flushes its own isolate each tick.
type DiagAccum = { count: number; lastDetail: string };
const serverDiagAccum = new Map<string, DiagAccum>();
let lastDiagFlushAt = 0;
const DIAG_FLUSH_INTERVAL_MS = 60 * 1000;

// Per-isolate, per-KIND log throttle — SEPARATE from the Supabase accumulator above (which bounds the durable
// rollup) and from the flush timer. This bounds the raw `console.log("telemetry", …)` lines that show in the
// Cloudflare observability tail: a kind's full line is logged at most once per DIAG_LOG_WINDOW_MS, so a
// broadcast error at scale (an ESPN outage hammering apiFailure/staleServe across the fleet) shows ~1 line per
// kind per minute per isolate with a count on flush, NOT thousands of identical lines (owner: "one line in the
// logs, not thousands of the same error"). The Supabase count is unaffected — every occurrence still folds in.
const lastDiagLogAt = new Map<string, number>();
const DIAG_LOG_WINDOW_MS = 60 * 1000;

/** True (and stamps) at most once per window per kind — leading-edge, so the FIRST occurrence logs in full
 *  (immediate visibility + detail) and repeats within the window are suppressed to just their flush count. */
function shouldLogDiag(kind: string): boolean {
	const now = Date.now();
	const last = lastDiagLogAt.get(kind);
	if (last && now - last < DIAG_LOG_WINDOW_MS) return false;
	lastDiagLogAt.set(kind, now);
	return true;
}

function accumulateDiag(kind: string, detail: string): void {
	const k = kind.slice(0, 40);
	const e = serverDiagAccum.get(k);
	if (e) {
		e.count += 1;
		e.lastDetail = detail.slice(0, 80);
	} else {
		serverDiagAccum.set(k, { count: 1, lastDetail: detail.slice(0, 80) });
	}
}

/** Flush the per-isolate accumulator to Supabase (leading-edge + time-gated; `force` bypasses the gate,
 *  used by the cron). Best-effort via waitUntil; unconfigured (local dev) → clears silently. NEVER calls
 *  emitDiag on failure (that would re-enter the accumulator/flush) — it logs to console only. */
function flushDiags(env: Env, ctx: ExecutionContext, force = false): void {
	if (serverDiagAccum.size === 0) return;
	const now = Date.now();
	if (!force && now - lastDiagFlushAt < DIAG_FLUSH_INTERVAL_MS) return;
	lastDiagFlushAt = now;
	const events = [...serverDiagAccum.entries()].map(([kind, e]) => ({ kind, n: e.count, detail: e.lastDetail }));
	serverDiagAccum.clear();
	// One compact rollup line for any kind that occurred more than once in this window — so the volume the
	// per-kind log throttle (shouldLogDiag) suppressed is still visible at a glance in the observability tail.
	const rolled = events.filter((e) => e.n > 1).map((e) => `${e.kind}×${e.n}`).join(" ");
	if (rolled) console.log("telemetry-rollup", rolled);
	ctx.waitUntil(postDiags(env, events));
}

async function postDiags(env: Env, events: Array<{ kind: string; n: number; detail: string }>): Promise<void> {
	const sb = env as unknown as SupabaseAdminEnv;
	if (!sb.SUPABASE_URL || !sb.SUPABASE_SERVICE_ROLE_KEY) return; // local dev / unconfigured → dropped (no KV, no Supabase)
	const base = sb.SUPABASE_URL.replace(/\/$/, ""), svcKey = sb.SUPABASE_SERVICE_ROLE_KEY;
	try {
		const r = await fetch(`${base}/rest/v1/rpc/record_server_diagnostics`, {
			method: "POST",
			headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({ p_events: events }),
		});
		if (!r.ok) console.log(`[sdiag] record_server_diagnostics failed: ${r.status}`);
	} catch (err) {
		console.log(`[sdiag] record_server_diagnostics threw: ${String(err).slice(0, 120)}`);
	}
}

/** Run a SELF-invoked background job, then send its diagnostics BEFORE answering (2026-10-28). The cron that
 *  calls these jobs ends right after them, which cancels the job invocation and anything it left in
 *  waitUntil — so its diags either sat in the accumulator until eviction or were cut off mid-send (seen
 *  10/21: three of four teamStatsRefresh runs left no record). Awaiting the send costs one Supabase RPC per job. */
async function withDiagFlush(env: Env, job: Promise<Response>): Promise<Response> {
	const res = await job;
	if (serverDiagAccum.size > 0) {
		const events = [...serverDiagAccum.entries()].map(([kind, e]) => ({ kind, n: e.count, detail: e.lastDetail }));
		serverDiagAccum.clear();
		lastDiagFlushAt = Date.now();
		await postDiags(env, events);
	}
	return res;
}

/** Call a SELF job and read its reply to the end, so the job finishes as a normal request instead of being
 *  cancelled with an unread body when the calling cron ends. */
async function selfJob(self: Fetcher, url: string, adminKey: string): Promise<Response> {
	const r = await self.fetch(new Request(url, { method: "POST", headers: { "x-admin-key": adminKey } }));
	await r.arrayBuffer().catch(() => undefined);
	return r;
}

/** NO SILENT FAILURES (proxy edition): surface one operational event so a proxy-side miss shows up in the
 *  owner's `GET /telemetry/recent` Diagnostics alongside app telemetry. Best-effort, non-PII. The console
 *  line is THROTTLED per kind (shouldLogDiag) so the observability tail shows each error ~once/min/isolate,
 *  not per-occurrence; the durable record still folds EVERY occurrence into the Supabase `server_diagnostics`
 *  rollup via the accumulator (no KV write). */
export function emitDiag(env: Env, ctx: ExecutionContext, kind: string, detail: string): void {
	if (shouldLogDiag(kind)) {
		console.log("telemetry", JSON.stringify({
			at: new Date().toISOString(),
			app: "proxy",
			os: "worker",
			origin: "server",
			events: [{ kind: kind.slice(0, 40), detail: detail.slice(0, 80), ts: Date.now() }],
		}));
	}
	accumulateDiag(kind, detail);
	flushDiags(env, ctx);
}

// The per-isolate accumulator now coalesces ALL diagnostics by kind before a bounded Supabase flush, so the
// old per-(kind|route) 60s KV-write throttle is redundant — every emit is already write-cheap. Kept as a
// thin alias so the many hot-path call sites (the ESPN failure ladder) don't change; `route` is dropped
// (kind is the table's dimension, and the leading-edge flush already bounds writes to ~1/min/isolate).
function emitDiagCoalesced(env: Env, ctx: ExecutionContext, kind: string, detail: string, _route: string): void {
	emitDiag(env, ctx, kind, detail);
}

/** Many events at once (the nightly roster verification emits one event per failing gate across 16 clubs).
 *  Each folds into the accumulator by kind; a single flush covers the whole batch — so a contamination or a
 *  deleted club (many kinds/gates at once) shows up loud in the daily digest's error-class total, while one
 *  club failing a gate stays 1–2 events and quiet. */
export function emitDiagBatch(env: Env, ctx: ExecutionContext, events: { kind: string; detail: string }[]): void {
	if (events.length === 0) return;
	const ts = Date.now();
	const capped = events.slice(0, 20);
	// Log only the kinds not already logged this window (same throttle as emitDiag); the rest still count.
	const toLog = capped.filter((e) => shouldLogDiag(e.kind));
	if (toLog.length > 0) {
		console.log("telemetry", JSON.stringify({
			at: new Date().toISOString(),
			app: "proxy",
			os: "worker",
			origin: "server",
			events: toLog.map((e) => ({ kind: e.kind.slice(0, 40), detail: e.detail.slice(0, 80), ts })),
		}));
	}
	for (const e of capped) accumulateDiag(e.kind, e.detail);
	flushDiags(env, ctx);
}

/** A UTC `YYYY-MM-DD` day string, `offsetDays` from today — the key for server_diagnostics reads. */
function utcDayStr(offsetDays = 0): string {
	return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

type ServerDiagRow = { day: string; kind: string; count: number; last_detail: string | null; last_seen: string };

/** Read server_diagnostics rows with `day >= sinceDay` (newest-seen first). The read half of the KV→Supabase
 *  move — used by the Status tab, the daily digest, and /telemetry/recent. Degrades to [] (never throws) when
 *  Supabase is unreachable or unconfigured, so a reader never 5xxes on a diagnostics-store hiccup. */
async function fetchServerDiagnostics(env: Env, sinceDay: string): Promise<ServerDiagRow[]> {
	const sb = env as unknown as SupabaseAdminEnv;
	if (!sb.SUPABASE_URL || !sb.SUPABASE_SERVICE_ROLE_KEY) return [];
	try {
		const base = sb.SUPABASE_URL.replace(/\/$/, ""), svcKey = sb.SUPABASE_SERVICE_ROLE_KEY;
		const r = await fetch(
			`${base}/rest/v1/server_diagnostics?day=gte.${sinceDay}&select=day,kind,count,last_detail,last_seen&order=last_seen.desc&limit=500`,
			{ headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}` } },
		);
		if (!r.ok) return [];
		return (await r.json()) as ServerDiagRow[];
	} catch {
		return [];
	}
}

// ── Weekly adjudication (GET /roster-truth/todo + POST /roster-truth/rulings) ────

/** The routine's two endpoints. Auth = `x-adjudicate-key` == ROSTER_ADJUDICATE_KEY (a dedicated
 *  secret — deliberately NOT BRACKET_ADMIN_KEY). The hard rules live in `applyAutoRulings`, not
 *  in the routine's prompt: no source → rejected; an owner pin is never overwritten; positions
 *  and jerseys only (membership is structurally untouchable via applyOverrides). */
async function handleAdjudication(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const key = (env as unknown as { ROSTER_ADJUDICATE_KEY?: string }).ROSTER_ADJUDICATE_KEY;
	if (!key || request.headers.get("x-adjudicate-key") !== key) {
		return new Response("forbidden", { status: 403 });
	}
	const url = new URL(request.url);
	const now = Date.now();

	if (url.pathname === "/roster-truth/todo") {
		if (request.method !== "GET") return new Response("use GET", { status: 405 });
		const [report, overrides] = await Promise.all([readRosterTruthReport(env), readOverrides(env)]);
		const pending = pendingAdjudications(report, overrides, now);
		return Response.json({
			reportRanAt: report?.ranAt ?? null,
			...pending,
			counts: {
				positions: pending.positions.length,
				jerseys: pending.jerseys.length,
				duplicateJerseys: pending.duplicateJerseys.length,
			},
		});
	}

	// POST /roster-truth/rulings
	if (request.method !== "POST") return new Response("use POST", { status: 405 });
	let body: { rulings?: AutoRuling[] } = {};
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return Response.json({ error: "invalid JSON" }, { status: 400 });
	}
	if (!Array.isArray(body.rulings)) return Response.json({ error: "rulings must be an array" }, { status: 400 });
	if (body.rulings.length > 40) return Response.json({ error: "too many rulings (max 40)" }, { status: 400 });

	const overrides = await readOverrides(env);
	const { next, accepted, skipped } = applyAutoRulings(overrides, body.rulings, now);
	if (accepted.length > 0) await writeOverrides(env, next);
	// One batched diag — visible in telemetry, deliberately not paged (this is routine maintenance).
	emitDiagBatch(env, ctx, [
		{ kind: "rosterAutoRuling", detail: `accepted=${accepted.length} skipped=${skipped.length}` },
		...accepted.slice(0, 10).map((id) => ({ kind: "rosterAutoRulingSet", detail: id })),
	]);
	return Response.json({ ok: true, accepted, skipped, ttlDays: OVERRIDE_TTL_DAYS });
}

// ── Operator portal (GET /admin + POST /admin/roster) ────────────────────────────

/** The tabbed portal shell and the Roster tab's ops. Bracket + Know Her Game keep their own
 *  handlers and URLs untouched — the shell iframes them (see src/admin-portal.ts for why). */
// ── Operator STATUS tab: an on-demand, at-a-glance health check (GET /admin/status) ───────────
// Surfaces the fragile + silently-failing surfaces so a broken club URL / dead reporter handle /
// ESPN outage / stale snapshot shows as a colored row instead of quietly degrading. Complements the
// passive alerting (Resend spike pager + healthchecks.io), it doesn't replace it.
//
// ⚠️ SUBREQUEST BUDGET: Cloudflare caps fetch()+KV subrequests PER Worker invocation. Running every
// check in one request blew that cap and made tail checks FALSELY fail. Two defenses: (1) the club
// probe is LIGHT — one fetch/club, NO per-article OG enrich (that fan-out was the explosion); (2) the
// page loads each SECTION in its own request (own budget) — the shell fetches /admin/status?section=…
// per section and assembles them client-side.

type StatusCheck = { label: string; status: "ok" | "warn" | "fail" | "info"; detail: string };
type StatusSection = { title: string; note?: string; checks: StatusCheck[] };

// Clubs the Worker's datacenter IP is blocked from → the app device-fetches them from a residential
// IP (Phase 2b). Their OFFICIAL health can only be verified from a device, so the app POSTs a beacon
// (/club-news/device-report) and the Status tab reads it back (a URL move → 🔴 instead of a masked 🔵).
const DEVICE_FALLBACK_CLUBS = new Set(["CHI", "POR"]);
const clubDeviceHealthKey = (abbr: string) => `clubnews-devhealth-${abbr}`;
type ClubDeviceHealth = { ok: boolean; count: number; at: number; error?: string };

/** LIGHT probe of a club's OFFICIAL source — ONE fetch, no per-article OG enrich (unlike the real
 *  clubIndexCards, whose OG fan-out blows the subrequest budget). rss/api count inline cards; index
 *  counts article LINKS on the SSR'd page — the "source alive / URL still valid" signal, which is all
 *  the status grid needs (a moved URL → 0 links → 🟡, the Houston-Dash case). */
async function clubOfficialProbe(abbr: string): Promise<{ count: number; newest: string }> {
	const src = CLUB_NEWS[abbr];
	if (!src || !("url" in src)) return { count: 0, newest: "" };
	const url = (src as { url: string }).url;
	const newestOf = (cards: NewsCard[]) => ((cards[0] as { timestamp?: string })?.timestamp ?? "").slice(0, 10);
	try {
		if (src.kind === "rss") { const c = await clubRssCards(abbr, url); return { count: c.length, newest: newestOf(c) }; }
		if (src.kind === "api") { const c = await clubApiCards(abbr, url); return { count: c.length, newest: newestOf(c) }; }
		if (src.kind === "index") {
			const r = await fetch(url, { headers: { "User-Agent": BROWSER_UA, Accept: "text/html" } });
			if (!r.ok) return { count: 0, newest: `HTTP ${r.status}` };
			const html = await r.text();
			const path = (src as { articlePath: string }).articlePath;
			const links = extractArticleLinks(html, url, path);
			const dates = [...extractIndexDates(html, path).values()].sort();
			return { count: links.length, newest: dates.length ? dates[dates.length - 1].slice(0, 10) : "" };
		}
	} catch { /* → 0 */ }
	return { count: 0, newest: "" };
}

function ageLabel(ms: number): string {
	const h = ms / 3_600_000;
	if (h < 1) return `${Math.max(1, Math.round(ms / 60_000))}m ago`;
	if (h < 48) return `${Math.round(h)}h ago`;
	return `${Math.round(h / 24)}d ago`;
}

/** A snapshot's freshness row, judged against ITS OWN cadence (2026-10-20: the feeds moved hourly → 4h and the
 *  rows still warned at 75 min). ok ≤ cadence + grace · warn ≤ 2× cadence + grace · fail beyond. */
export function cadenceCheck(label: string, ageMs: number, cadenceMs: number, cadenceText: string, graceMs = 30 * 60_000): StatusCheck {
	const status = ageMs > 2 * cadenceMs + graceMs ? "fail" : ageMs > cadenceMs + graceMs ? "warn" : "ok";
	return { label, status, detail: `refreshed ${ageLabel(ageMs)} (${cadenceText})` };
}

/** A failing feed's backoff state, for its status row ("" when healthy). */
export function backoffNote(h: FeedHealth | undefined, now: number): string {
	if (!h?.failStreak) return "";
	const next = h.nextAttemptAt && h.nextAttemptAt > now ? `next try in ${Math.max(1, Math.round((h.nextAttemptAt - now) / 3_600_000))}h` : "retrying on the next run";
	const since = h.failingSince ? `, failing ${ageLabel(now - h.failingSince).replace(" ago", "")}` : "";
	return ` · backing off (${h.failStreak}× in a row${since}; ${next})`;
}

/** Read one blocked club's device beacon. SOURCE OF TRUTH = Supabase `club_news_device_health`
 *  (2026-09-02: the app now upserts it there directly, off the Worker request budget). Falls back to
 *  the legacy KV beacon (`clubnews-devhealth-*`) during the transition, since app builds <=39 still
 *  POST to the (now no-op) /club-news/device-report and their last KV value stays valid until it ages
 *  out. Returns the unified {ok,count,at,error} shape so the grading below is unchanged. */
async function fetchDeviceBeacon(abbr: string, env: Env): Promise<ClubDeviceHealth | null> {
	const cfg = env as unknown as SupabaseAdminEnv;
	if (cfg.SUPABASE_URL && cfg.SUPABASE_SERVICE_ROLE_KEY) {
		try {
			const base = cfg.SUPABASE_URL.replace(/\/$/, "");
			const r = await fetch(
				`${base}/rest/v1/club_news_device_health?abbr=eq.${encodeURIComponent(abbr)}&select=ok,card_count,reported_at,error`,
				{ headers: { apikey: cfg.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${cfg.SUPABASE_SERVICE_ROLE_KEY}` } },
			);
			if (r.ok) {
				const rows = (await r.json()) as Array<{ ok: boolean; card_count: number; reported_at: string; error: string | null }>;
				if (rows.length > 0) {
					const row = rows[0];
					return { ok: row.ok, count: row.card_count, at: Date.parse(row.reported_at) || 0, error: row.error ?? undefined };
				}
			}
		} catch { /* fall through to the legacy KV beacon */ }
	}
	const raw = await env.FEED_TAGS.get(clubDeviceHealthKey(abbr)).catch(() => null);
	if (!raw) return null;
	try { return JSON.parse(raw) as ClubDeviceHealth; } catch { return null; }
}

/** The device-fallback health for one blocked club (CHI/POR), from the Supabase beacon (KV fallback). */
async function deviceFallbackCheck(abbr: string, url: string | undefined, env: Env): Promise<StatusCheck> {
	const rec = await fetchDeviceBeacon(abbr, env);
	if (!rec) return { label: abbr, status: "warn", detail: "device-fallback club — NO device check yet (open the app on a device to verify its URL)" };
	const age = Date.now() - (rec.at ?? 0);
	if (!rec.ok || rec.count <= 0) {
		return { label: abbr, status: "fail", detail: `device-fetch got NOTHING (${ageLabel(age)}) — URL MOVED/blocked? ${rec.error ? `[${rec.error}] ` : ""}CHECK: ${url ?? "—"}` };
	}
	if (age > 3 * 24 * 3_600_000) {
		return { label: abbr, status: "warn", detail: `verified via device but STALE (last ok ${ageLabel(age)}, ${rec.count} cards) — no recent device to re-check` };
	}
	return { label: abbr, status: "ok", detail: `verified via device: ${rec.count} cards (${ageLabel(age)})` };
}

async function statusCheckClubNews(env: Env): Promise<StatusSection> {
	const abbrs = Object.keys(CLUB_NEWS).sort();
	const checks = await Promise.all(abbrs.map(async (abbr): Promise<StatusCheck> => {
		const src = CLUB_NEWS[abbr];
		if (src.kind === "fallback") return { label: abbr, status: "warn", detail: "press fallback only — no official source configured" };
		const probe = await clubOfficialProbe(abbr);
		if (probe.count > 0) {
			return { label: abbr, status: "ok", detail: `${probe.count} article${probe.count === 1 ? "" : "s"}${probe.newest ? ` · newest ${probe.newest}` : ""}` };
		}
		// 0 official from the proxy: a KNOWN device-fallback club is verified via the app's beacon
		// (so a URL move surfaces as 🔴/stale, not a masked 🔵); an UNKNOWN club is a real regression.
		if (DEVICE_FALLBACK_CLUBS.has(abbr)) return deviceFallbackCheck(abbr, (src as { url?: string }).url, env);
		return { label: abbr, status: "warn", detail: `official source returned 0 → press fallback. CHECK THE URL: ${(src as { url?: string }).url ?? "—"}` };
	}));
	return {
		title: "Club news — official source per club",
		note: "🟡 = quietly on press fallback: a changed/broken club URL (the Houston-Dash case) shows here instead of failing silently. Device-fallback clubs (CHI/POR) are verified from the app's beacon — 🔴 = its URL moved.",
		checks,
	};
}

async function statusFetch(label: string, url: string, ua: string, ok: (d: unknown) => boolean, detail: (d: unknown) => string): Promise<StatusCheck> {
	try {
		const r = await fetch(url, { headers: { "User-Agent": ua, Accept: "application/json" } });
		if (!r.ok) return { label, status: "fail", detail: `HTTP ${r.status}` };
		const d = await r.json();
		return ok(d) ? { label, status: "ok", detail: detail(d) } : { label, status: "warn", detail: "200 but empty / unexpected shape" };
	} catch (e) {
		return { label, status: "fail", detail: String((e as Error)?.message ?? e).slice(0, 90) };
	}
}

async function statusCheckESPN(): Promise<StatusSection> {
	const checks = await Promise.all([
		statusFetch("Scoreboard", ESPN_SCOREBOARD, ESPN_UA, (d) => Array.isArray((d as { events?: unknown[] }).events), (d) => `${(d as { events?: unknown[] }).events?.length ?? 0} events`),
		statusFetch("Standings", "https://site.api.espn.com/apis/v2/sports/soccer/usa.nwsl/standings", ESPN_UA, (d) => JSON.stringify(d).length > 200, () => "reachable"),
		statusFetch("Teams", "https://site.api.espn.com/apis/site/v2/sports/soccer/usa.nwsl/teams", ESPN_UA, (d) => JSON.stringify(d).includes('"team"'), () => "reachable"),
	]);
	return { title: "ESPN core endpoints (the Aug-4 outage path)", note: "A scoreboard failure takes Home + Schedule dark and paged nobody last time — this catches it at a glance.", checks };
}

// Dormancy tiers for a Bluesky handle, keyed on the age of its most recent ORIGINAL post (reposts
// don't count — they add nothing to the Social tab). 🔴 at >30d because the app's feed only shows
// third-party posts within ~30d, so past that the handle is invisible in Social = a drop candidate.
const BSKY_COOLING_MS = 14 * 86_400_000; // 🟢 → 🟡
const BSKY_DORMANT_MS = 30 * 86_400_000; // 🟡 → 🔴 (matches the app's ~30d feed window)

/** Age (ms) of the newest ORIGINAL post in a newest-first feed, or null if none found. */
function latestOriginalAgeMs(feed: BskyItem[], now: number): number | null {
	for (const it of feed) {
		if (it.reason) continue; // repost — not this account's own content
		const createdAt = it.post?.record?.createdAt;
		if (!createdAt || !it.post?.record?.text) continue;
		const t = Date.parse(createdAt);
		if (!Number.isNaN(t)) return now - t; // first original hit = the most recent
	}
	return null;
}

/** One default Bluesky handle's health, shared by the admin Status tab (HTML) and
 *  GET /social/reporter-audit (JSON) — one source of truth for the tier logic. */
type BskyHealth = { handle: string; kind: "reporter" | "league"; tier: "ok" | "cooling" | "dormant" | "empty" | "dead"; lastPostDays: number | null };
async function bskySourceHealth(env: Env): Promise<BskyHealth[]> {
	const now = Date.now();
	const bsky = (await loadFeedHandles(env)).filter((h) => h.kind === "reporter" || h.kind === "league");
	return Promise.all(bsky.map(async (h): Promise<BskyHealth> => {
		const kind = h.kind as "reporter" | "league";
		// One retry before declaring "dead". The keyless AT-Proto API blips transiently (same class as
		// the ESPN 525 that false-paged 2026-08-26); this audit feeds the Status board + /social/
		// reporter-audit, so a momentary hiccup would wrongly mark a LIVE reporter a "drop candidate".
		// A genuinely dead/renamed handle fails both attempts. Health path only — the live feed fetch
		// (bskyAuthorFeed elsewhere) is untouched. `deeper sample` (15) so reposts don't mask activity.
		let feed: BskyItem[] | null = null;
		for (let attempt = 0; attempt < 2; attempt++) {
			try { feed = await bskyAuthorFeed(h.handle, 15); break; }
			catch { if (attempt === 0) await new Promise((r) => setTimeout(r, 2500)); }
		}
		if (feed === null) return { handle: h.handle, kind, tier: "dead", lastPostDays: null };
		const age = latestOriginalAgeMs(feed, now);
		if (age === null) return { handle: h.handle, kind, tier: "empty", lastPostDays: null };
		const days = Math.floor(age / 86_400_000);
		if (age < BSKY_COOLING_MS) return { handle: h.handle, kind, tier: "ok", lastPostDays: days };
		if (age <= BSKY_DORMANT_MS) return { handle: h.handle, kind, tier: "cooling", lastPostDays: days };
		return { handle: h.handle, kind, tier: "dormant", lastPostDays: days };
	}));
}

/** One article/Bluesky source's health (fresh fetch, never the edge cache — this answers "is it
 *  alive right now"). Shared by the Status board + GET /social/beat-audit + /social/news-feeds. */
type SourceHealth = { id: string; label: string; abbr?: string; kind: string; tier: SourceTier; lastItemDays: number | null; items: number; error?: string };
async function articleSourceHealth(
	id: string,
	label: string,
	kind: "rss" | "beehiiv" | "wpjson" | "bluesky",
	target: string,
	opts: { abbr?: string; titleMatch?: string } = {},
): Promise<SourceHealth> {
	const now = Date.now();
	const base = { id, label, abbr: opts.abbr, kind };
	try {
		if (kind === "bluesky") {
			const feed = await bskyAuthorFeed(target, 15);
			const age = latestOriginalAgeMs(feed, now);
			const originals = feed.filter((it) => !it.reason && it.post?.record?.text).length;
			return { ...base, tier: sourceTier(age === null ? null : now - age, now, true), lastItemDays: age === null ? null : Math.floor(age / 86_400_000), items: originals };
		}
		const items = (await fetchSourceItems(kind, target)).filter((it) => titlePasses(it.title, opts.titleMatch));
		const times = items.map((it) => Date.parse(it.pubDate ?? "")).filter((t) => !Number.isNaN(t));
		const newest = times.length ? Math.max(...times) : null;
		return { ...base, tier: sourceTier(newest, now, true), lastItemDays: newest === null ? null : Math.floor((now - newest) / 86_400_000), items: items.length };
	} catch (e) {
		return { ...base, tier: "dead", lastItemDays: null, items: 0, error: String((e as Error)?.message ?? e).slice(0, 70) };
	}
}

async function beatSourceHealth(env: Env): Promise<SourceHealth[]> {
	const list = await loadBeatSources(env);
	return Promise.all(
		list.map((s) =>
			articleSourceHealth(s.id, `${s.abbr} · ${s.name}${s.kind === "bluesky" ? ` (@${s.handle})` : ""}`, s.kind, (s.kind === "bluesky" ? s.handle : s.url) ?? "", {
				abbr: s.abbr,
				titleMatch: s.titleMatch,
			}),
		),
	);
}

async function newsFeedHealth(env: Env): Promise<SourceHealth[]> {
	const list = await loadNewsFeeds(env);
	return Promise.all(list.map((f) => articleSourceHealth(f.url, f.source, f.kind ?? "rss", f.url, { titleMatch: f.titleMatch })));
}

/** SourceHealth → a Status-board row (same 🟢/🟡/🔴 vocabulary as the reporter Bluesky rows). */
function sourceHealthCheck(h: SourceHealth): StatusCheck {
	const when = h.lastItemDays !== null ? `newest post ${h.lastItemDays}d ago · ${h.items} served` : `${h.items} served`;
	switch (h.tier) {
		case "ok":      return { label: h.label, status: "ok", detail: when };
		case "cooling": return { label: h.label, status: "warn", detail: `${when} — cooling` };
		case "dormant": return { label: h.label, status: "fail", detail: `${when} — past the ~30d Social window, invisible (drop candidate)` };
		case "empty":   return { label: h.label, status: "fail", detail: "reachable but no dated items — check the feed/filter" };
		case "dead":    return { label: h.label, status: "fail", detail: `unreachable from the Worker: ${h.error ?? "error"}` };
	}
}

/** A snapshot slot → health (newest item + last refresh outcome) — no upstream fetch. */
function slotHealth(id: string, label: string, kind: string, slot: SourceSlot | undefined, abbr?: string): SourceHealth {
	const now = Date.now();
	if (!slot) return { id, label, abbr, kind, tier: "empty", lastItemDays: null, items: 0, error: "not fetched yet (next refresh run)" };
	const times = (slot.items as Array<{ timestamp?: string }>).map((c) => Date.parse(c.timestamp ?? "")).filter((t) => !Number.isNaN(t));
	const newest = slot.newestRaw ?? (times.length ? Math.max(...times) : null);
	const tier: SourceTier = slot.ok ? sourceTier(newest, now, true) : "dead";
	return { id, label, abbr, kind, tier, lastItemDays: newest === null ? null : Math.floor((now - newest) / 86_400_000), items: slot.items.length, error: slot.error ? `${slot.error}${backoffNote(slot, now)}` : slot.error };
}

async function statusCheckBeats(env: Env): Promise<StatusSection> {
	const snap = await readSourcesSnapshot(env);
	const list = await loadBeatSources(env);
	const checks: StatusCheck[] = [];
	if (!snap) {
		checks.push({ label: "Sources snapshot", status: "fail", detail: "MISSING — the refresh hasn't run (check the SELF binding / sourcesRefreshFail diag)" });
	} else {
		checks.push(cadenceCheck("Sources snapshot", Date.now() - snap.updatedAt, SOCIAL_SOURCES_REFRESH_MS, "every 4h"));
	}
	const health = list
		.map((b) => slotHealth(b.id, `${b.abbr} · ${b.name}${b.kind === "bluesky" ? ` (@${b.handle})` : ""}`, b.kind, snap?.sources[beatSlotKey(b)], b.abbr))
		.sort((a, b) => (a.abbr ?? "").localeCompare(b.abbr ?? ""));
	checks.push(...health.map(sourceHealthCheck));
	const covered = new Set(list.map((s) => s.abbr));
	const uncovered = [...NEWS_TEAM_ABBR_SET].filter((a) => !covered.has(a)).sort();
	if (uncovered.length) checks.push({ label: "Clubs with no Club Beat source", status: "info", detail: uncovered.join(", ") });
	return {
		title: `Club Beat sources (${list.length}) — club-dedicated coverage, routed to that club's fans only`,
		note: "Read from the social sources snapshot (refreshed every 4h off the request path; unchanged feeds answer 304, failing ones back off). Tiers on the newest item: 🟢 <14d · 🟡 14–30d · 🔴 >30d, or the last refresh FAILED (red = unreachable from the Worker). GET /social/beat-audit re-fetches every source live.",
		checks,
	};
}

async function statusCheckFeedSources(env: Env): Promise<StatusSection> {
	const bskyChecks = (await bskySourceHealth(env)).map((s): StatusCheck => {
		const when = s.lastPostDays !== null ? `last post ${s.lastPostDays}d ago` : "";
		switch (s.tier) {
			case "ok":      return { label: s.handle, status: "ok", detail: when };
			case "cooling": return { label: s.handle, status: "warn", detail: `${when} — cooling` };
			case "dormant": return { label: s.handle, status: "fail", detail: `${when} — past the ~30d feed window, invisible in Social (drop candidate)` };
			case "empty":   return { label: s.handle, status: "fail", detail: "no original posts in last 15 items (repost-only or empty timeline) — drop candidate" };
			case "dead":    return { label: s.handle, status: "fail", detail: "does NOT resolve on the keyless API — dead/renamed?" };
		}
	});
	// News outlets (the KV-backed list, incl. title-filtered + archive-scraped ones) — recency-tiered.
	const snapForNews = await readSourcesSnapshot(env);
	const rssChecks = (await loadNewsFeeds(env)).map((f) => sourceHealthCheck(slotHealth(f.url, f.source, f.kind ?? "rss", snapForNews?.sources[newsSlotKey(f)])));
	return {
		title: "Feed sources — reporters/league (Bluesky) + news (RSS)",
		note: "Bluesky handles tier on their last ORIGINAL post (reposts don't count): 🟢 <14d · 🟡 14–30d cooling · 🔴 >30d (past the app's feed window → invisible in Social, drop candidate) or dead handle. Catches less-active vs gone.",
		checks: [...bskyChecks, ...rssChecks],
	};
}

async function statusCheckIG(env: Env): Promise<StatusSection> {
	const checks: StatusCheck[] = [];
	const DAY = 86_400_000;
	// Cadence per snapshot (2026-10-20): clubs every 2 days (Bright Data); each player pool every 4 days
	// (Apify, pools alternate). Grace 12h covers the 15:00 UTC one-shot retry + webhook latency.
	for (const [label, k, cadenceMs, cadenceText] of [
		["Players pool A (Feed IG)", poolKey("A"), 4 * DAY, "every 4 days, alternating with B"],
		["Players pool B (Feed IG)", poolKey("B"), 4 * DAY, "every 4 days, alternating with A"],
		["Clubs (Home IG)", SOCIAL_CLUB_KEY, 2 * DAY, "every 2 days"],
	] as [string, string, number, string][]) {
		const got = await env.FEED_TAGS.getWithMetadata<SnapshotStamp>(k).catch(() => null);
		const raw = got?.value ?? null;
		if (!raw) {
			checks.push({ label, status: "fail", detail: "snapshot MISSING (cron failed or KV expired → no IG on that tab)" });
			continue;
		}
		let n = 0;
		let copied = 0;
		try {
			const p = JSON.parse(raw) as unknown;
			const arr = Array.isArray(p) ? p : Array.isArray((p as { instagram?: unknown[] }).instagram) ? (p as { instagram: unknown[] }).instagram : [];
			n = arr.length || Object.keys(p as object).length;
			copied = arr.filter((c) => String((c as { thumbnailURL?: string }).thumbnailURL ?? "").startsWith("https://img.crestside.app/")).length;
		} catch { /* keep 0 */ }
		const at = stampAt(got?.metadata);
		const fresh = at ? cadenceCheck(label, Date.now() - at, cadenceMs, cadenceText, 12 * 3600_000) : { label, status: "info" as const, detail: "saved before write-stamps existed (2026-10-20)" };
		const images = k === SOCIAL_CLUB_KEY ? "" : ` · ${copied}/${n} images copied to img.crestside.app`;
		checks.push({ ...fresh, status: n > 0 ? fresh.status : "warn", detail: `${fresh.detail} · ${n > 0 ? `${n} cards` : "present but empty"}${images}` });
	}
	return { title: "Instagram snapshots", note: "Clubs refresh every 2 days (Bright Data); each player pool every 4 days, alternating (Apify). A missed run is retried once at 15:00 UTC on scrape days.", checks };
}

/** Player season stats — the saved per-club copies (2026-10-20, src/team-stats-store.ts). NWSL backup nightly
 *  (roster-truth); ESPN after each club's match; the durable ESPN-refused marker. One ESPN site call (team ids). */
async function statusCheckStats(env: Env): Promise<StatusSection> {
	const checks: StatusCheck[] = [];
	const now = Date.now();
	const year = new Date(now).getUTCFullYear();
	let teams: { id: string; abbr: string }[] = [];
	try {
		teams = await fetchTeamAbbrs();
	} catch (e) {
		return { title: "Player stats (saved copies)", checks: [{ label: "Team list", status: "fail", detail: String((e as Error)?.message ?? e).slice(0, 80) }] };
	}
	let copies: Awaited<ReturnType<typeof readTeamStatsCopies>>;
	try {
		copies = await readTeamStatsCopies(env, teams.map((t) => t.id), year);
	} catch (e) {
		return { title: "Player stats (saved copies)", checks: [{ label: "Stats store", status: "fail", detail: String((e as Error)?.message ?? e).slice(0, 80) }] };
	}
	const nwsl = [...copies.values()].map((c) => c.nwsl).filter(Boolean) as TeamStatsCopy[];
	const espn = [...copies.values()].map((c) => c.espn).filter(Boolean) as TeamStatsCopy[];
	if (nwsl.length === 0) checks.push({ label: "NWSL backup (nightly)", status: "fail", detail: "no club has a backup copy — check roster-truth (runs 08:00 UTC) / statsBackupFail" });
	else {
		const oldest = Math.min(...nwsl.map((c) => c.fetchedAt));
		const row = cadenceCheck("NWSL backup (nightly)", now - oldest, 24 * 3600_000, "nightly 08:00 UTC", 6 * 3600_000);
		checks.push({ ...row, status: nwsl.length < teams.length && row.status === "ok" ? "warn" : row.status, detail: `${nwsl.length}/${teams.length} clubs · oldest ${row.detail.replace("refreshed ", "")}` });
	}
	const blockedUntil = await espnCoreBlockedUntil(env);
	if (blockedUntil > now) {
		checks.push({ label: "ESPN stats API", status: "warn", detail: `refusing Cloudflare — paused until ${new Date(blockedUntil).toISOString().slice(11, 16)} UTC; the NWSL backup is serving` });
	}
	if (espn.length === 0) checks.push({ label: "ESPN copies (after each match)", status: "info", detail: "none yet — refresh ~2h after each club's next settled match (or ESPN still refusing)" });
	else {
		const newest = Math.max(...espn.map((c) => c.fetchedAt));
		const retry = espn.filter((c) => c.retryAfter && !c.retried).length;
		checks.push({ label: "ESPN copies (after each match)", status: "ok", detail: `${espn.length}/${teams.length} clubs · newest ${ageLabel(now - newest)}${retry ? ` · ${retry} waiting on ESPN's late update (retry ~22h)` : ""}` });
	}
	const serving = teams.map((t) => ({ abbr: t.abbr, r: resolveTeamStats(copies.get(t.id)?.espn ?? null, copies.get(t.id)?.nwsl ?? null) }));
	const none = serving.filter((s) => !s.r).map((s) => s.abbr);
	if (none.length) checks.push({ label: "Clubs with no stats", status: "fail", detail: `${none.join(", ")} — team pages fall back to the phone; Know Her Game has no pick` });
	const bySource = serving.reduce((m, s) => (s.r ? m.set(s.r.source, (m.get(s.r.source) ?? 0) + 1) : m), new Map<string, number>());
	checks.push({ label: "Serving from", status: "info", detail: [...bySource].map(([k, n]) => `${k} ${n}`).join(" · ") || "—" });
	return {
		title: "Player stats (saved copies)",
		note: "No reader calls ESPN's stats API. ESPN copy = refreshed ~2h after each club's settled regular-season match (+1 lag retry); NWSL copy = nightly backup from the league feed. Readers use ESPN unless the NWSL copy holds more appearances.",
		checks,
	};
}

async function statusCheckErrors(env: Env): Promise<StatusSection> {
	// Server diagnostics live in the Supabase rollup (server_diagnostics) — one row per (day, kind) with a
	// count + latest sample. Read today + yesterday and total by kind. (Moved off `sdiag:` KV 2026-09-18.)
	const rows = await fetchServerDiagnostics(env, utcDayStr(-1));
	let total = 0, errorTotal = 0;
	const byKind = new Map<string, { count: number; lastDetail: string; lastSeen: number }>();
	for (const r of rows) {
		total += r.count;
		if (ALERT_ERROR_KINDS.has(r.kind)) errorTotal += r.count;
		const ls = Date.parse(r.last_seen) || 0;
		const cur = byKind.get(r.kind);
		if (cur) { cur.count += r.count; if (ls > cur.lastSeen) { cur.lastSeen = ls; cur.lastDetail = r.last_detail ?? ""; } }
		else byKind.set(r.kind, { count: r.count, lastDetail: r.last_detail ?? "", lastSeen: ls });
	}
	// Day-grained data has no sub-day resolution, so severity keys off the 48h error-class total, not "last hour".
	const status: StatusCheck["status"] = errorTotal >= 50 ? "fail" : errorTotal >= 10 ? "warn" : total > 0 ? "info" : "ok";
	const checks: StatusCheck[] = [{
		label: "Proxy diagnostics (server_diagnostics)",
		status,
		detail: `${total} events / 48h · ${errorTotal} error-class${errorTotal >= 50 ? " ⚠️ ELEVATED" : ""}`,
	}];
	for (const [kind, v] of [...byKind.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 12)) {
		checks.push({ label: `  ${kind}`, status: "info", detail: `x${v.count} · ${v.lastDetail}${v.lastSeen ? ` · ${ageLabel(Date.now() - v.lastSeen)}` : ""}` });
	}
	return { title: "Recent proxy diagnostics (last 48h, Supabase)", note: "The catch-all: every unexpected condition (fallback / API fail / parse / empty) folds here first — one row per kind per day (moved off KV 2026-09-18). The daily digest emails the error-class total.", checks };
}

/** The ACTIVE half of monitoring (A7, 2026-08-23): the pull view of what the scheduled PUSH checks last
 *  saw — the synthetic core-availability checks (A4) and the client crash/feature aggregate (A5). Reads
 *  only the two summary KV keys those passes write, so it's cheap. */
async function statusCheckAlerting(env: Env): Promise<StatusSection> {
	const checks: StatusCheck[] = [];
	const synth = (await env.FEED_TAGS.get(SYNTHETIC_LAST_KEY, "json").catch(() => null)) as { at?: number; fails?: number; checks?: { label: string; status: string; detail: string }[] } | null;
	if (!synth) {
		checks.push({ label: "Synthetic checks", status: "warn", detail: "no run yet (runs every ~30 min on the */5 cron)" });
	} else {
		checks.push({ label: "Synthetic checks", status: synth.fails ? "fail" : "ok", detail: `${synth.fails ? `${synth.fails} FAILING` : "all clear"} · ${ageLabel(Date.now() - (synth.at ?? 0))}` });
		for (const c of synth.checks ?? []) if (c.status !== "ok") checks.push({ label: `  ${c.label}`, status: c.status as StatusCheck["status"], detail: c.detail });
	}
	const agg = (await env.FEED_TAGS.get(CLIENTAGG_LAST_KEY, "json").catch(() => null)) as { at?: number; crashes24h?: number; features60m?: Record<string, number> } | null;
	if (!agg) {
		checks.push({ label: "Client aggregate", status: "info", detail: "no data yet (needs client /telemetry traffic)" });
	} else {
		const crashes = agg.crashes24h ?? 0;
		checks.push({ label: "Client crashes (24h)", status: crashes >= 5 ? "fail" : crashes > 0 ? "info" : "ok", detail: `${crashes} report${crashes === 1 ? "" : "s"} · ${ageLabel(Date.now() - (agg.at ?? 0))}` });
		checks.push({ label: "Client feature errors (60m)", status: "info", detail: Object.entries(agg.features60m ?? {}).map(([k, n]) => `${k} x${n}`).join(", ") || "none" });
	}
	return {
		title: "Alerting — the scheduled checks that PUSH (email on failure)",
		note: "The ACTIVE half of monitoring: synthetic core-availability checks + the client crash/feature aggregate run on the cron and email the owner on a hard failure. This board is the pull view of what they last saw.",
		checks,
	};
}

const statusEsc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string));

/** Render ONE section as an HTML fragment (the shell fetches these per section and injects them).
 *  Dots carry their status as a CLASS so the shell can tally 🔴/🟡 across all sections client-side. */
function renderStatusSection(sec: StatusSection): string {
	const rows = sec.checks.map((c) =>
		`<tr><td class="d"><span class="dot ${c.status}"></span></td>` +
		`<td class="l">${statusEsc(c.label)}</td><td class="det">${statusEsc(c.detail)}</td></tr>`).join("");
	return `<h2>${statusEsc(sec.title)}</h2>${sec.note ? `<p class="note">${statusEsc(sec.note)}</p>` : ""}<table>${rows}</table>`;
}

// The section registry — each runs in its OWN request (its own subrequest budget). Order = display order.
const STATUS_SECTIONS: Record<string, { label: string; run: (env: Env) => Promise<StatusSection> }> = {
	clubnews: { label: "Club news", run: (env) => statusCheckClubNews(env) },
	espn: { label: "ESPN core", run: () => statusCheckESPN() },
	feeds: { label: "Feed sources", run: (env) => statusCheckFeedSources(env) },
	beats: { label: "Club Beat", run: (env) => statusCheckBeats(env) },
	podcasts: { label: "Podcasts", run: (env) => statusCheckPodcasts(env) },
	ig: { label: "Instagram", run: (env) => statusCheckIG(env) },
	stats: { label: "Player stats", run: (env) => statusCheckStats(env) },
	analytics: { label: "Match analytics", run: (env) => statusCheckAnalytics(env) },
	alerting: { label: "Alerting", run: (env) => statusCheckAlerting(env) },
	errors: { label: "Diagnostics", run: (env) => statusCheckErrors(env) },
};

function renderStatusShell(): string {
	const names = Object.keys(STATUS_SECTIONS);
	const labels: Record<string, string> = Object.fromEntries(names.map((n) => [n, STATUS_SECTIONS[n].label]));
	const placeholders = names.map((n) => `<div class="sec" data-sec="${n}"><h2>${statusEsc(labels[n])}</h2><p class="note pending">checking…</p></div>`).join("");
	return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="dark"><style>
body{background:#111;color:#eee;font:14px/1.55 -apple-system,system-ui,sans-serif;margin:0;padding:16px}
h2{font-size:13px;color:#9ad;margin:20px 0 2px;border-bottom:1px solid #333;padding-bottom:4px;text-transform:uppercase;letter-spacing:.03em}
table{border-collapse:collapse;width:100%} td{padding:3px 8px;vertical-align:top}
td.d{width:16px} .dot{display:inline-block;width:11px;height:11px;border-radius:50%;background:#888}
.dot.ok{background:#30d158} .dot.warn{background:#ffd60a} .dot.fail{background:#ff453a} .dot.info{background:#5ac8fa}
td.l{font-weight:600;white-space:nowrap;color:#ddd} td.det{color:#9a9a9a}
.note{color:#888;font-size:12px;margin:3px 0 6px} .note.pending{color:#5ac8fa}
.banner{padding:9px 13px;border-radius:6px;font-weight:700;margin-bottom:6px;background:#1a1a1a;color:#9ad}
.banner.ok{background:#0c2a16;color:#30d158} .banner.warn{background:#2a2408;color:#ffd60a} .banner.fail{background:#2c0e0e;color:#ff6961}
</style></head><body>
<div id="banner" class="banner">Running live checks…</div>
<p class="note">Each section is checked live in its own request. Reopen the Status tab to re-run.</p>
<div id="secs">${placeholders}</div>
<script>
const NAMES = ${JSON.stringify(names)};
const LABELS = ${JSON.stringify(labels)};
Promise.all(NAMES.map(async (name) => {
  const el = document.querySelector('[data-sec="' + name + '"]');
  try {
    const r = await fetch('/admin/status?section=' + name + '&t=' + Date.now(), { credentials: 'same-origin' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    el.innerHTML = await r.text();
  } catch (e) {
    el.innerHTML = '<h2>' + LABELS[name] + '</h2><table><tr><td class="d"><span class="dot fail"></span></td>'
      + '<td class="l">section</td><td class="det">failed to load: ' + String(e) + '</td></tr></table>';
  }
})).then(() => {
  const fails = document.querySelectorAll('.dot.fail').length;
  const warns = document.querySelectorAll('.dot.warn').length;
  const b = document.getElementById('banner');
  if (fails) { b.className = 'banner fail'; b.textContent = '🔴 ' + fails + ' failing · ' + warns + ' warning' + (warns === 1 ? '' : 's'); }
  else if (warns) { b.className = 'banner warn'; b.textContent = '🟡 ' + warns + ' warning' + (warns === 1 ? '' : 's') + ' — worth a look'; }
  else { b.className = 'banner ok'; b.textContent = '🟢 All clear'; }
});
</script></body></html>`;
}

/** GET /admin/status — the operator status/health tab (authed; iframed by the /admin shell).
 *  No `section` → the shell (which fetches each section separately); `?section=NAME` → that one
 *  section's fragment, run live in this request's own subrequest budget. */
async function handleAdminStatus(request: Request, env: Env): Promise<Response> {
	// Portal surface → the full gate (key + throttle + the Access JWT once armed). Part B 2026-08-24.
	const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: true });
	if (gate) return gate;
	const section = new URL(request.url).searchParams.get("section");
	if (section) {
		const entry = STATUS_SECTIONS[section];
		if (!entry) return new Response("unknown section", { status: 404 });
		return new Response(renderStatusSection(await entry.run(env)), { headers: { "Content-Type": "text/html; charset=utf-8" } });
	}
	return new Response(renderStatusShell(), { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

async function handleAdminPortal(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	// Portal surface → the full gate (key + throttle + the Access JWT once armed). Part B 2026-08-24.
	const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: true },
		(kind, detail) => emitDiag(env, ctx, kind, detail));
	if (gate) return gate;
	const url = new URL(request.url);
	if (request.method === "GET" && url.pathname === "/admin") {
		return new Response(ADMIN_PORTAL_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
	}
	if (request.method !== "POST") {
		return new Response("Method not allowed. Use POST.", { status: 405, headers: { Allow: "POST" } });
	}

	let body: Record<string, unknown> = {};
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		/* {} */
	}

	try {
		const op = String(body.op ?? "");
		const now = Date.now();

		// Every op returns the SAME payload shape so the page just re-renders from the response —
		// no partial client-side state to drift out of sync with KV.
		const respond = async () => {
			const [report, overrides] = await Promise.all([readRosterTruthReport(env), readOverrides(env)]);
			return Response.json({ report, overrides, ttlDays: OVERRIDE_TTL_DAYS });
		};

		if (op === "state") return await respond();

		if (op === "run") {
			await runRosterTruth(env, (events) => emitDiagBatch(env, ctx, events), (copies, unmatched) => saveNwslStatsBackup(env, ctx, copies, unmatched));
			return await respond();
		}

		if (op === "setOverride") {
			const id = String(body.espnAthleteId ?? "");
			if (!id) return Response.json({ error: "espnAthleteId required" }, { status: 400 });
			const overrides = await readOverrides(env);
			const pos = body.position ? (String(body.position) as RosterOverride["position"]) : undefined;
			const jersey = body.jersey == null ? undefined : Number(body.jersey);
			overrides[id] = {
				espnAthleteId: id,
				playerName: String(body.playerName ?? id),
				teamAbbr: String(body.teamAbbr ?? ""),
				...(pos ? { position: pos } : {}),
				...(Number.isFinite(jersey) ? { jersey } : {}),
				setAt: new Date(now).toISOString(),
				expiresAt: overrideExpiry(now),
			};
			await writeOverrides(env, overrides);
			emitDiag(env, ctx, "rosterOverrideSet", `${id} ${pos ?? ""}${jersey != null ? `#${jersey}` : ""}`.slice(0, 60));
			return await respond();
		}

		if (op === "renewOverride" || op === "removeOverride") {
			const id = String(body.espnAthleteId ?? "");
			const overrides: OverrideMap = await readOverrides(env);
			if (!overrides[id]) return Response.json({ error: "no such override" }, { status: 404 });
			if (op === "removeOverride") delete overrides[id];
			else overrides[id] = { ...overrides[id], setAt: new Date(now).toISOString(), expiresAt: overrideExpiry(now) };
			await writeOverrides(env, overrides);
			emitDiag(env, ctx, op === "removeOverride" ? "rosterOverrideRemoved" : "rosterOverrideRenewed", id);
			return await respond();
		}

		return Response.json({ error: `unknown op "${op}"` }, { status: 400 });
	} catch (e) {
		const err = e as Error;
		return Response.json({ error: `${err.message ?? err}` }, { status: 500 });
	}
}

/** Normalize any ISO-ish date to "YYYY-MM-DDTHH:MM:SSZ" — no fractional seconds,
 *  no numeric offset — the one shape the app's strict `.iso8601` JSON decoder
 *  accepts (sources vary: YouTube emits "…Z", nwslsoccer ".337Z", WordPress
 *  "+00:00"). Returns undefined for an unparseable input. */
function isoNoFraction(s?: string): string | undefined {
	if (!s) return undefined;
	const t = Date.parse(s);
	if (Number.isNaN(t)) return undefined;
	return new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** Scrape an article page's Open Graph metadata (title/description/image) + the
 *  publish date. The date falls back to JSON-LD `datePublished` when there's no
 *  `<meta article:published_time>` — several club platforms (the MLS digital platform
 *  behind Houston/Utah/Orlando/Portland/etc.) carry the date ONLY in JSON-LD, so
 *  without this the date gate would drop every one of their articles. */
async function fetchOG(
	url: string,
): Promise<{ title?: string; description?: string; image?: string; published?: string }> {
	const r = await fetchBounded(url, { headers: { "User-Agent": BROWSER_UA, Accept: "text/html" } });
	if (!r.ok) throw new Error(`og fetch ${r.status}`);
	const html = await r.text();

	const meta = (prop: string): string | undefined => {
		const m = new RegExp(`<meta property="${prop}" content="([^"]*)"`, "i").exec(html);
		return m ? decodeEntities(m[1]) : undefined;
	};

	const ld = extractJsonLdArticle(html);
	return {
		title: meta("og:title")?.trim() ?? ld?.headline?.trim(),
		description: meta("og:description") ?? ld?.description,
		image: meta("og:image") ?? ld?.image,
		// Date precedence: og: → JSON-LD → microdata `<meta itemprop="datePublished">`
		// (WordPress/Yoast on some club sites) → `<time datetime>`. Without the last two,
		// sites that expose the date ONLY as microdata (e.g. denversummitfc.com) get dropped.
		published:
			meta("article:published_time") ?? ld?.datePublished ?? metaDate(html) ?? timeDate(html),
	};
}

/** `<meta itemprop="datePublished" content="…">` (Schema.org microdata), either attr order. */
function metaDate(html: string): string | undefined {
	const m =
		/<meta[^>]*\bitemprop="datePublished"[^>]*\bcontent="([^"]+)"/i.exec(html) ??
		/<meta[^>]*\bcontent="([^"]+)"[^>]*\bitemprop="datePublished"/i.exec(html);
	return m ? m[1] : undefined;
}

/** First `<time datetime="…">` on the page (the article's published time on most CMS templates). */
function timeDate(html: string): string | undefined {
	const m = /<time[^>]*\bdatetime="([^"]+)"/i.exec(html);
	return m ? m[1] : undefined;
}

/** Pull date/headline/image from a page's JSON-LD Article node (NewsArticle / Article /
 *  BlogPosting). Best-effort: scans each `<script type="application/ld+json">`, handles a
 *  bare object, an array, or an `@graph`. Returns the first article-typed node found. */
export function extractJsonLdArticle(
	html: string,
): { datePublished?: string; headline?: string; image?: string; description?: string } | undefined {
	const blocks = html.match(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi) ?? [];
	for (const block of blocks) {
		const json = block.replace(/<script[^>]*>/i, "").replace(/<\/script>/i, "").trim();
		let parsed: unknown;
		try {
			parsed = JSON.parse(json);
		} catch {
			continue; // malformed LD block — skip
		}
		const root = parsed as { [k: string]: unknown };
		const nodes: unknown[] = Array.isArray(parsed)
			? parsed
			: Array.isArray(root["@graph"])
				? (root["@graph"] as unknown[])
				: [parsed];
		for (const node of nodes) {
			const n = node as { [k: string]: unknown };
			const t = n?.["@type"];
			const types = Array.isArray(t) ? t : [t];
			if (!types.some((x) => /(news)?article|blogposting/i.test(String(x ?? "")))) continue;
			const rawImg = Array.isArray(n.image) ? n.image[0] : n.image;
			const img =
				typeof rawImg === "string" ? rawImg : ((rawImg as { url?: string })?.url ?? undefined);
			return {
				datePublished: typeof n.datePublished === "string" ? n.datePublished : undefined,
				headline: typeof n.headline === "string" ? n.headline : undefined,
				image: typeof img === "string" ? img : undefined,
				description: typeof n.description === "string" ? n.description : undefined,
			};
		}
	}

	// Fallback: some club platforms (the MLS digital platform behind Houston/Orlando/
	// Utah) ship the NewsArticle's "headline"/"datePublished"/"image" inline in a JS/JSON
	// blob — no og: tags, no parseable ld+json <script>. Targeted regex recovers them
	// (a NewsArticle page carries one canonical headline+date pair).
	const field = (key: string): string | undefined => {
		const m = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`, "i").exec(html);
		return m ? decodeEntities(m[1]) : undefined;
	};
	const datePublished = field("datePublished");
	const headline = field("headline");
	if (datePublished || headline) {
		const imgM = /"(?:thumbnailUrl|leadMediaUrl|image)"\s*:\s*"(https?:\/\/[^"]+)"/i.exec(html);
		return {
			datePublished,
			headline,
			image: imgM ? decodeEntities(imgM[1]) : undefined,
			description: undefined,
		};
	}
	return undefined;
}

/** WordPress/CMS placeholder posts that aren't real club news (a brand-new club site
 *  with only the default first post). Filtered so the club falls back gracefully to
 *  the outlet fallback + a `clubNewsFallback` diag, instead of surfacing junk. */
export function isPlaceholderArticle(title: string): boolean {
	return /^(hello world!?|sample post|uncategorized|test post)$/i.test(title.trim());
}

/** Decode the handful of HTML entities OG `content` attrs carry (e.g. `&#x27;`). */
function decodeEntities(s: string): string {
	// The named-punctuation replaces run AFTER `&amp;`→"&" on purpose: outlet titles arrive
	// double-encoded (`&amp;mdash;`), so decoding `&amp;` first leaves a literal `&mdash;` that these
	// then resolve. Without them a headline like "…race &amp;mdash; two pushers" leaked `&mdash;` to the UI.
	return s
		.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
		.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
		.replace(/&amp;/g, "&")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&mdash;/g, "—")
		.replace(/&ndash;/g, "–")
		.replace(/&rsquo;/g, "’")
		.replace(/&lsquo;/g, "‘")
		.replace(/&ldquo;/g, "“")
		.replace(/&rdquo;/g, "”")
		.replace(/&hellip;/g, "…")
		.replace(/&nbsp;/g, " ");
}

// ---------------------------------------------------------------------------
// Google News RSS → newsArticle cards (Feed "News" chip, B1).
// ---------------------------------------------------------------------------

/** A Google News RSS <item>, parsed to the fields we use. The Google `<link>` is a
 *  news.google.com redirect (resolves to the publisher in a browser); the real
 *  publisher domain is on `<source url="…">`. */
export interface NewsItem {
	title: string;
	link: string; // REAL publisher article URL (tap-out target)
	pubDate?: string;
	description?: string; // plain-text blurb (HTML stripped)
	image?: string; // best in-feed image, if the feed carries one
}

/** Parse a feed (RSS 2.0 *or* Atom) → items carrying the REAL article link, a
 *  plain-text description, and an in-feed image when present. Outlets differ:
 *  WordPress/Guardian emit RSS 2.0 (<item>, <link>URL</link>, <pubDate>); SB Nation
 *  (AllForXI) emits Atom (<entry>, <link href="…"/>, <published>, <content>).
 *  Regex-based (no XML lib), same posture as fetchOG's meta scraping. */
export function parseOutletRSS(xml: string): NewsItem[] {
	const items: NewsItem[] = [];
	const blocks = xml.match(/<(?:item|entry)[\s>][\s\S]*?<\/(?:item|entry)>/g) ?? [];
	for (const block of blocks) {
		const tag = (name: string): string | undefined => {
			const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(block);
			if (!m) return undefined;
			const inner = m[1].replace(/^\s*<!\[CDATA\[/, "").replace(/\]\]>\s*$/, "").trim();
			return inner || undefined;
		};
		const title = tag("title");
		// RSS: <link>URL</link>. Atom: <link rel="alternate" href="URL"/> (or first href).
		let link = tag("link");
		if (!link) {
			const m =
				/<link[^>]*\brel="alternate"[^>]*\bhref="([^"]+)"/i.exec(block) ??
				/<link[^>]*\bhref="([^"]+)"/i.exec(block);
			link = m ? m[1] : undefined;
		}
		if (!title || !link) continue;
		const descRaw =
			tag("description") ?? tag("content:encoded") ?? tag("content") ?? tag("summary");
		items.push({
			title: decodeEntities(title).trim(),
			link: decodeEntities(link).trim(),
			pubDate: tag("pubDate") ?? tag("dc:date") ?? tag("published") ?? tag("updated"),
			description: descRaw ? stripHtml(descRaw).slice(0, 240) : undefined,
			image: firstImageFromRSS(block),
		});
	}
	return items;
}

/** Best in-feed image for an RSS <item>: media:content/thumbnail → image enclosure
 *  → first <img> inside the (CDATA) description/content. Undefined if none. */
function firstImageFromRSS(block: string): string | undefined {
	let m = /<media:(?:content|thumbnail)[^>]*\burl="([^"]+)"/i.exec(block);
	if (m) return decodeEntities(m[1]);
	m = /<enclosure[^>]*\burl="([^"]+)"[^>]*\btype="image\//i.exec(block)
		?? /<enclosure[^>]*\btype="image\/[^"]*"[^>]*\burl="([^"]+)"/i.exec(block);
	if (m) return decodeEntities(m[1]);
	m = /<img[^>]*\bsrc="([^"]+)"/i.exec(block);
	if (m) return decodeEntities(m[1]);
	return undefined;
}

/** Strip tags + CDATA from an HTML snippet → collapsed plain text. Decode entities
 *  FIRST so entity-encoded tags (e.g. the Guardian's `&lt;p&gt;`) become real tags
 *  and get stripped in the same pass; otherwise they'd survive as visible `<p>`. */
function stripHtml(s: string): string {
	const decoded = decodeEntities(s.replace(/<!\[CDATA\[/g, "").replace(/\]\]>/g, ""));
	return decoded
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Tiny stable string hash → short base36 id (stable id / KV key off the article URL). */
function hashId(s: string): string {
	let h = 5381;
	for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
	return (h >>> 0).toString(36);
}

/** A built news card (the fields the news pipeline reads/mutates; the rest pass
 *  through to JSON via the index signature). */
type NewsCard = {
	id: string;
	teamAbbreviation?: string;
	isLeague: boolean;
	headline?: string;
	sourceName?: string;
	url?: string;
	blurb?: string;
	thumbnailURL?: string;
	[k: string]: unknown;
};

/** One outlet's items -> pre-Haiku News cards (title filter + datable items only, newest first). */
async function fetchOutletCards(feed: NewsFeedSource): Promise<NewsCard[]> {
	return outletCardsFrom(feed, await fetchSourceItems(feed.kind ?? "rss", feed.url));
}

function outletCardsFrom(feed: NewsFeedSource, rawItems: RawItem[]): NewsCard[] {
	const cards: NewsCard[] = [];
	for (const it of rawItems) {
		if (!titlePasses(it.title, feed.titleMatch)) continue;
		// `timestamp` is required app-side; skip an undatable item rather
		// than fake a time (would mis-sort it to "now").
		const timestamp = isoNoFraction(it.pubDate);
		if (!timestamp) continue;
		cards.push({
			id: `news-${hashId(it.link)}`,
			layout: "newsArticle",
			platform: "article",
			placement: "feed",
			sourceType: "news",
			teamAbbreviation: undefined, // set by tagNewsTeams (single-team)
			isLeague: true, // default; tagNewsTeams narrows when single-team
			headline: it.title,
			blurb: it.description,
			sourceName: feed.source,
			thumbnailURL: it.image,
			igFallback: false,
			timestamp,
			url: it.link,
			ctaLabel: "Read article",
		});
	}
	return (cards.sort(byTimestampDesc) as NewsCard[]).slice(0, NEWS_ITEMS_PER_OUTLET);
}

/** Build Feed "News" cards from the SOCIAL SOURCES SNAPSHOT (one KV read, refreshed off the request path
 *  hourly). Each item already carries its Haiku verdict + OG fill from that refresh (2026-10-08); here we
 *  only drop non-NWSL / other-team items and tag the rest.
 *  Fallback (snapshot missing - e.g. the minutes after first deploy): fetch the original four
 *  outlets inline exactly as before, LOUD (`sourcesSnapshotMissing`), so News never blanks. */
async function buildNewsCards(teams: string[], env: Env, ctx: ExecutionContext, snap: SourcesSnapshot | null): Promise<unknown[]> {
	let raw: NewsCard[];
	if (snap) {
		const feeds = await loadNewsFeeds(env, ctx);
		raw = feeds.flatMap((f) => (snap.sources[newsSlotKey(f)]?.items ?? []) as NewsCard[]);
	} else {
		emitDiag(env, ctx, "sourcesSnapshotMissing", "news served inline from the seed outlets");
		const per = await Promise.all(
			NEWS_FEEDS.map(async (feed) => {
				try {
					return await fetchOutletCards(feed);
				} catch (e) {
					if (isTimeout(e)) emitDiag(env, ctx, "feedUpstreamTimeout", `rss:${feed.url.slice(0, 60)}`);
					else if (isSubrequestCap(e)) emitDiag(env, ctx, "subrequestCapHit", `news:${feed.source}`);
					return [] as NewsCard[];
				}
			}),
		);
		raw = per.flat();
	}
	if (snap) {
		// Judged + OG-filled when they came in (hourly sources refresh) → per-team keep/tag only. No Haiku,
		// no OG scrape on the request path (owner 2026-10-08).
		const stored = new Map<string, NewsVerdict>();
		const notYetJudged: NewsCard[] = [];
		for (const c of raw) {
			const v = (c as NewsCard & { nwslVerdict?: NewsVerdict }).nwslVerdict;
			if (v) stored.set(c.id, v);
			else notYetJudged.push(c);
		}
		// Items the refresh hasn't judged yet (e.g. a snapshot written before verdicts were stored): read their
		// CACHED verdicts (KV only, never Haiku) so off-topic items don't slip through on fail-open meanwhile.
		if (notYetJudged.length) for (const [id, v] of await newsVerdicts(notYetJudged, env, ctx, false)) stored.set(id, v);
		return applyNewsVerdicts(raw, stored, teams);
	}
	// Snapshot missing (a cold first deploy): cached verdicts only — no Haiku, no OG — failing OPEN as news
	// always has; the next hourly refresh judges the rest.
	return tagNewsTeams(raw, teams, env, ctx, false);
}

/** Fill a missing thumbnail/blurb by Open-Graph-scraping the REAL article URL —
 *  the same fetchOG plumbing the club-news cards use. Cached in the ContentStore by card id
 *  (`ogn-<id>`, ~7d; a failure `{}` for 1d) so each article is scraped once; cards that already have both
 *  skip it. Best-effort: a scrape failure leaves the card as-is (headline still shows). */
async function enrichNewsOG(
	cards: NewsCard[],
	env: Env,
	ctx: ExecutionContext,
	scrapeLimit = Number.POSITIVE_INFINITY,
): Promise<{ cards: NewsCard[]; scraped: number; skipped: number }> {
	// `scrapeLimit` bounds the EXTERNAL OG fetches this build may spend (KV hits are free); cards past
	// it keep their in-feed fields and get filled on a later build (the subrequest-cap guard).
	let scraped = 0;
	let skipped = 0;
	const need = cards.filter((c) => !(c.thumbnailURL && c.blurb) && c.url);
	const stored = need.length ? await contentGet(env, ctx, need.map((c) => `ogn-${c.id}`)) : new Map<string, string | null>();
	const fresh: ContentPut[] = [];
	await Promise.all(
		need.map(async (c) => {
			const url = c.url;
			if (!url) return;
			const key = `ogn-${c.id}`;
			let og = parseJSON<{ image?: string; description?: string }>(stored.get(key));
			if (!og) {
				if (scraped >= scrapeLimit) {
					skipped++;
					return;
				}
				scraped++;
				try {
					const fetched = await fetchOG(url);
					og = { image: fetched.image, description: fetched.description };
					fresh.push({ key, value: JSON.stringify(og), ttlSec: TAG_TTL });
				} catch {
					// Remember the FAILURE for a day too (an empty `{}`): uncached, a page that 403s/404s/hangs was
					// re-fetched on every /feed build and refresh — past the hourly ceiling for unofficial sources
					// (owner policy 2026-10-08). The card simply keeps its in-feed fields until the retry.
					og = {};
					fresh.push({ key, value: "{}", ttlSec: OG_FAIL_TTL });
				}
			}
			if (!c.thumbnailURL && og.image) c.thumbnailURL = httpsImage(og.image); // http og:image → ATS-blocked in-app
			if (!c.blurb && og.description) c.blurb = stripHtml(og.description).slice(0, 240);
		}),
	);
	if (fresh.length) ctx.waitUntil(contentPut(env, ctx, fresh).then(() => undefined));
	return { cards, scraped, skipped };
}

/** CLUB BEAT → cards for the requested clubs only, read from the SOCIAL SOURCES SNAPSHOT (zero
 *  upstream fetches on the request path). Every card is already stamped with its club
 *  (`teamAbbreviation`, `isLeague:false`) → only that club's fans see it, under the app's EXISTING
 *  layouts: articles = newsArticle/NEWS, Bluesky = blueskyReporter/REPORTER (no app change). */
async function buildBeatCards(teams: string[], env: Env, ctx: ExecutionContext, snap: SourcesSnapshot | null): Promise<unknown[]> {
	if (!snap) return []; // buildNewsCards already emitted sourcesSnapshotMissing for this build
	const sources = beatSourcesFor(await loadBeatSources(env, ctx), teams);
	return sources.flatMap((src) => snap.sources[beatSlotKey(src)]?.items ?? []);
}

/** Fetch + build one beat source's FINAL cards (refresh path only). `mixed` Bluesky sources keep
 *  only posts the Haiku gate judges NWSL (fail CLOSED; `haikuFailure` is emitted by socialVerdicts).
 *  `og.left` bounds this run's OG fill across all sources. */
async function buildOneBeatSource(
	src: BeatSource,
	env: Env,
	ctx: ExecutionContext,
	og: { left: number },
	cond?: FeedValidators,
): Promise<{ notModified: true } | { items: unknown[]; newestRaw: number | null; validators?: FeedValidators }> {
	if (src.kind === "bluesky" && src.handle) {
		// A `mixed` writer's newest few posts are often about another team they also cover (e.g. a
		// KC Star writer on Sporting KC) — sample deeper so the club's posts surface. 20 = ONE Haiku batch.
		const feed = await bskyAuthorFeed(src.handle, src.mixed ? HAIKU_BATCH : POSTS_PER_HANDLE);
		let cards = feed
			.filter((it) => !it.reason && it.post?.record?.text)
			.map((it) => mapBskyPost(it.post as BskyPost, { handle: src.handle as string, kind: "reporter" }))
			.filter(Boolean) as FeedCard[];
		const ageMs = latestOriginalAgeMs(feed, Date.now());
		const newestRaw = ageMs === null ? null : Date.now() - ageMs;
		if (src.titleMatch) cards = cards.filter((c) => titlePasses(c.bodyText ?? "", src.titleMatch));
		if (src.mixed && cards.length) {
			const verdicts = await socialVerdicts(cards, env, ctx, `beat:${src.id}`);
			cards = cards.filter((c) => !centersNonNWSLLeague(c.bodyText) && c.id !== undefined && verdicts.get(c.id)?.isNWSL === true);
		}
		// Everything in the window (owner 2026-10-08) — no per-source count; the refresh merges + prunes to
		// SOCIAL_KEEP_DAYS, and /feed's curated flood guard bounds a chatty account per day.
		return { items: cards.map((c) => ({ ...c, teamAbbreviation: src.abbr, isLeague: false })), newestRaw };
	}
	if (!src.url || src.kind === "bluesky") return { items: [], newestRaw: null };
	const got = await fetchSourceItemsIfChanged(src.kind, src.url, cond);
	if ("notModified" in got) return got;
	const all = got.items;
	const rawTimes = all.map((it) => Date.parse(it.pubDate ?? "")).filter((t) => !Number.isNaN(t));
	const newestRaw = rawTimes.length ? Math.max(...rawTimes) : null;
	const items = all.filter((it) => titlePasses(it.title, src.titleMatch));
	const cards: NewsCard[] = [];
	for (const it of items) {
		const timestamp = isoNoFraction(it.pubDate);
		if (!timestamp) continue; // undatable → skip (never fake "now")
		cards.push({
			id: `beat-${hashId(it.link)}`,
			layout: "newsArticle",
			platform: "article",
			placement: "feed",
			sourceType: "news",
			teamAbbreviation: src.abbr,
			isLeague: false,
			headline: it.title,
			blurb: it.description,
			sourceName: src.name,
			thumbnailURL: it.image,
			igFallback: false,
			timestamp,
			url: it.link,
			ctaLabel: "Read article",
		});
	}
	// Every article in the window (owner 2026-10-08: was the newest 4 — "quality, not quota" means a good beat
	// writer's whole week shows). The refresh merges with stored items and prunes past SOCIAL_KEEP_DAYS.
	const cutoff = Date.now() - SOCIAL_KEEP_MS;
	const newest = (cards.sort(byTimestampDesc) as NewsCard[]).filter((c) => Date.parse(String(c.timestamp)) >= cutoff);
	// OG-fill a missing image/blurb (KV-cached per article → each scraped once, ever), bounded by the
	// run's OG cap; an unfilled article still renders (headline + link) and fills on a later run.
	if (og.left > 0 && newest.some((c) => !(c.thumbnailURL && c.blurb) && c.url)) {
		const used = await enrichNewsOG(newest, env, ctx, og.left);
		og.left -= used.scraped;
	}
	return { items: newest, newestRaw, validators: got.validators };
}

/** `GET /watch/summaries?e=<event>:<league>[:1],…` — internal-only batch of /summary bodies for the match
 *  watcher (see src/watch-summaries.ts for why). Each entry is fetched through SELF from the NORMAL /summary
 *  route, so it gets its own invocation (cache, breaker, shared fetcher, last-good ladder unchanged) and costs
 *  this run one subrequest; the envelope is byte-concatenated, never parsed. */
async function handleWatchSummaries(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (url.hostname !== WATCH_INTERNAL_HOST) return new Response("Not found.", { status: 404 });
	const parsed = parseWatchSummaryEntries(url.searchParams.get("e"), SCOREBOARD_LEAGUES);
	if ("error" in parsed) {
		emitDiag(env, ctx, "watchSummariesRejected", parsed.error);
		return new Response(`Bad request: ${parsed.error}`, { status: 400 });
	}
	const self = (env as unknown as { SELF?: Fetcher }).SELF;
	if (!self) {
		emitDiag(env, ctx, "watchSummariesFail", "SELF binding missing");
		return new Response("SELF binding missing.", { status: 503 });
	}
	const now = Date.now();
	const results: WatchSummaryResult[] = await Promise.all(parsed.entries.map(async (e) => {
		if (e.unknownLeague) return { id: e.id, status: 400, body: null };
		try {
			const r = await self.fetch(summaryUrlFor(e, now), { headers: { Accept: "application/json" } });
			if (!r.ok) {
				await r.body?.cancel();
				return { id: e.id, status: r.status, body: null };
			}
			return { id: e.id, status: r.status, body: new Uint8Array(await r.arrayBuffer()) };
		} catch {
			return { id: e.id, status: 0, body: null };
		}
	}));
	// NO SILENT FAILURES — but only for the UNEXPECTED: a 4xx (ESPN serves no summary for some competitions)
	// is already logged per match by the watcher; a throw / 5xx is one coalesced diag per batch.
	if (parsed.skipped.length > 0) {
		emitDiag(env, ctx, "watchSummariesRejected", `malformed entr${parsed.skipped.length === 1 ? "y" : "ies"} skipped: ${parsed.skipped.slice(0, 5).join(",")}`);
	}
	const unknown = parsed.entries.filter((e) => e.unknownLeague);
	if (unknown.length > 0) {
		emitDiag(env, ctx, "watchSummariesRejected", `unknown league: ${unknown.slice(0, 5).map((e) => `${e.id}:${e.league}`).join(",")}`);
	}
	const broken = results.filter((r) => r.status === 0 || r.status >= 500);
	if (broken.length > 0) {
		emitDiag(env, ctx, "watchSummariesEntryFail",
			`${broken.length}/${results.length} — ${broken.slice(0, 5).map((r) => `${r.id}:${r.status}`).join(",")}`);
	}
	return new Response(buildWatchSummariesEnvelope(results), {
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
	});
}

/** Cron side of the refresh: if the snapshot is ~60 min old (or missing), ask our OWN worker to
 *  rebuild it through the SELF service binding — a separate invocation with its own subrequest
 *  budget. A missing binding / key or a failed call is LOUD (`sourcesRefreshFail`). */
async function triggerSocialSourcesRefresh(env: Env, ctx: ExecutionContext): Promise<void> {
	if (!(await dueByContent(env, ctx, SOCIAL_SOURCES_KEY, SOCIAL_SOURCES_REFRESH_MS))) return;
	const e = env as unknown as { SELF?: Fetcher; BRACKET_ADMIN_KEY?: string };
	if (!e.SELF || !e.BRACKET_ADMIN_KEY) {
		emitDiag(env, ctx, "sourcesRefreshFail", `not configured (SELF binding ${e.SELF ? "ok" : "missing"}, admin key ${e.BRACKET_ADMIN_KEY ? "ok" : "missing"})`);
		return;
	}
	const r = await selfJob(e.SELF, `${PROXY_PUBLIC_ORIGIN}/social/sources/refresh`, e.BRACKET_ADMIN_KEY);
	if (!r.ok) emitDiag(env, ctx, "sourcesRefreshFail", `refresh returned HTTP ${r.status}`);
}

/** Podcasts refresh trigger — its OWN hourly SELF invocation (own 50-subrequest budget), separate
 *  from the hourly Club-Beat/outlet family so the 23 feed fetches never compete with it. */
async function triggerPodcastsRefresh(env: Env, ctx: ExecutionContext): Promise<void> {
	if (!(await dueByContent(env, ctx, SOCIAL_PODCASTS_KEY, SOCIAL_PODCASTS_REFRESH_MS))) return;
	const e = env as unknown as { SELF?: Fetcher; BRACKET_ADMIN_KEY?: string };
	if (!e.SELF || !e.BRACKET_ADMIN_KEY) {
		emitDiag(env, ctx, "sourcesRefreshFail", `podcasts: not configured (SELF ${e.SELF ? "ok" : "missing"}, key ${e.BRACKET_ADMIN_KEY ? "ok" : "missing"})`);
		return;
	}
	const r = await selfJob(e.SELF, `${PROXY_PUBLIC_ORIGIN}/social/sources/refresh?family=podcasts`, e.BRACKET_ADMIN_KEY);
	if (!r.ok) emitDiag(env, ctx, "sourcesRefreshFail", `podcasts refresh returned HTTP ${r.status}`);
}

/** REFRESH the social sources snapshot (runs in its OWN invocation — see SOCIAL_SOURCES_KEY). Every
 *  source is isolated (a failed one keeps its previous items, flagged `ok:false` + a diag). When the
 *  lists outgrow REFRESH_SOURCE_BUDGET, the stalest sources refresh first and the rest carry
 *  forward to the next run. ONE KV write per run (~24/day at the hourly cadence). */
/** Merge a source's freshly fetched items into its stored ones (by `id`), keeping fields the fresh copy
 *  lacks (a stored verdict, an OG-filled image), pruning past the SOCIAL_KEEP_DAYS window, newest first,
 *  optionally capped to `keep`. Pure. */
export function mergeSlotItems(prevItems: unknown[] | undefined, fresh: unknown[], keep?: number, now = Date.now()): unknown[] {
	const byId = new Map<string, Record<string, unknown>>();
	for (const it of (prevItems ?? []) as Record<string, unknown>[]) if (typeof it?.id === "string") byId.set(it.id, it);
	for (const it of fresh as Record<string, unknown>[]) {
		if (typeof it?.id !== "string") continue;
		const merged: Record<string, unknown> = { ...(byId.get(it.id) ?? {}) };
		for (const [k, v] of Object.entries(it)) if (v !== undefined) merged[k] = v;
		byId.set(it.id, merged);
	}
	const cutoff = now - SOCIAL_KEEP_MS;
	const out = [...byId.values()].filter((it) => cardTime(it) >= cutoff).sort((a, b) => cardTime(b) - cardTime(a));
	return keep ? out.slice(0, keep) : out;
}

async function refreshSocialSources(
	env: Env,
	ctx: ExecutionContext,
): Promise<{ refreshed: number; failed: string[]; carried: number; total: number }> {
	const prev = await readSourcesSnapshot(env, ctx);
	const beats = await loadBeatSources(env, ctx);
	const outlets = await loadNewsFeeds(env, ctx);
	type RunResult = { notModified: true } | { items: unknown[]; newestRaw: number | null; validators?: FeedValidators };
	type Job = { key: string; run: (cond: FeedValidators | undefined) => Promise<RunResult> };
	const og = { left: REFRESH_OG_CAP };
	const jobs: Job[] = [
		...outlets.map((f) => ({
			key: newsSlotKey(f),
			run: async (cond: FeedValidators | undefined): Promise<RunResult> => {
				const got = await fetchSourceItemsIfChanged(f.kind ?? "rss", f.url, cond);
				if ("notModified" in got) return got;
				const items = outletCardsFrom(f, got.items);
				const times = items.map((c) => Date.parse(String(c.timestamp ?? ""))).filter((t) => !Number.isNaN(t));
				return { items: items as unknown[], newestRaw: times.length ? Math.max(...times) : null, validators: got.validators };
			},
		})),
		...beats.map((b) => ({ key: beatSlotKey(b), run: (cond: FeedValidators | undefined) => buildOneBeatSource(b, env, ctx, og, cond) })),
	];
	const now = Date.now();
	// A feed inside its backoff window isn't attempted (it used to be retried every run forever — always the
	// "stalest"); stalest first among the due ones, so a budget-bounded run always makes progress.
	const dueJobs = jobs.filter((j) => isFeedDue(prev?.sources[j.key], now));
	dueJobs.sort((x, y) => (prev?.sources[x.key]?.fetchedAt ?? 0) - (prev?.sources[y.key]?.fetchedAt ?? 0));
	const sources: Record<string, SourceSlot> = {};
	const failed: string[] = [];
	const due = dueJobs.slice(0, REFRESH_SOURCE_BUDGET);
	const dueKeys = new Set(due.map((j) => j.key));
	const carried = jobs.filter((j) => !dueKeys.has(j.key));
	const dead: string[] = [];
	await Promise.all(
		due.map(async (j) => {
			const old = prev?.sources[j.key];
			try {
				const out = await j.run(old ? { etag: old.etag, lastModified: old.lastModified } : undefined);
				if ("notModified" in out) {
					// 304 — the feed hasn't changed: keep what we have, mark it fresh (a tiny reply, not a re-download).
					sources[j.key] = { ...(old as SourceSlot), ...healthAfterSuccess(old, null), fetchedAt: now, ok: true, error: undefined, failStreak: undefined, nextAttemptAt: undefined, failingSince: undefined };
					return;
				}
				// ACCUMULATE within the window (2026-10-08): a re-fetch only sees each source's newest items,
				// so merge with what's stored instead of replacing it. News keeps its newest 15 per source.
				const isNews = j.key.startsWith("news:");
				sources[j.key] = {
					...healthAfterSuccess(old, out.validators ?? null),
					fetchedAt: now,
					ok: true,
					items: mergeSlotItems(old?.items, out.items, isNews ? NEWS_ITEMS_PER_OUTLET : undefined),
					newestRaw: out.newestRaw,
				};
			} catch (e) {
				const msg = String((e as Error)?.message ?? e).slice(0, 80);
				failed.push(j.key);
				const health = healthAfterFailure(old, e, now);
				if (isDeadFeed(health, now)) dead.push(j.key); // reported once a day below, not per run
				else if (isTimeout(e)) emitDiag(env, ctx, "feedUpstreamTimeout", j.key.slice(0, 70));
				else if (isSubrequestCap(e)) emitDiag(env, ctx, "subrequestCapHit", j.key.slice(0, 70));
				else emitDiag(env, ctx, "feedSourceFail", `${j.key.slice(0, 60)}: ${msg} (retry in ${Math.round(((health.nextAttemptAt ?? now) - now) / 3600000)}h)`);
				// Keep the last good items (a transient blip shouldn't blank a club), flagged not-ok, backed off.
				sources[j.key] = { ...health, fetchedAt: old?.fetchedAt ?? 0, ok: false, error: msg, items: old?.items ?? [], newestRaw: old?.newestRaw ?? null };
			}
		}),
	);
	for (const j of carried) if (prev?.sources[j.key]) sources[j.key] = prev.sources[j.key];
	// NEWS is judged HERE, once per run across every outlet (one Haiku batch typically — not one per outlet,
	// which would crowd the 50-subrequest budget), and the keepers get the run's remaining OG fill. Each
	// verdict rides its item (`nwslVerdict`), so /feed never calls Haiku or scrapes OG (owner 2026-10-08).
	try {
		const newsItems = outlets.flatMap((f) => (sources[newsSlotKey(f)]?.items ?? []) as (NewsCard & { nwslVerdict?: NewsVerdict })[]);
		const unjudged = newsItems.filter((c) => !c.nwslVerdict);
		if (unjudged.length) {
			const verdicts = await newsVerdicts(unjudged, env, ctx, true);
			for (const c of unjudged) {
				const v = verdicts.get(c.id);
				if (v) c.nwslVerdict = v;
			}
		}
		const keepers = newsItems.filter((c) => c.nwslVerdict?.isNWSL !== false);
		if (og.left > 0 && keepers.some((c) => !(c.thumbnailURL && c.blurb) && c.url)) {
			og.left -= (await enrichNewsOG(keepers, env, ctx, og.left)).scraped;
		}
	} catch (e) {
		emitDiag(env, ctx, "haikuFailure", `news refresh: ${String((e as Error)?.message ?? e).slice(0, 80)} (kept league-wide until next run)`);
	}
	const snap: SourcesSnapshot = { v: 1, updatedAt: now, at: now, sources };
	await putSnapshot(env, ctx, SOCIAL_SOURCES_KEY, snap);
	const overBudget = dueJobs.length - due.length;
	if (overBudget > 0) emitDiag(env, ctx, "sourcesRefreshCarried", `${overBudget} source(s) past the per-run budget carried forward`);
	// A feed failing for 7+ days — one rolled-up line in the daily digest so the owner can keep or drop it.
	if (dead.length) emitDiag(env, ctx, "feedSourceDead", `failing 7+ days: ${dead.join(" ").slice(0, 70)}`);
	return { refreshed: due.length - failed.length, failed, carried: carried.length, total: jobs.length };
}

// ── CURATED BLUESKY SNAPSHOT (2026-10-08) ────────────────────────────────────────────────────────────
// Owner requirement: Haiku runs when content COMES IN, never when a fan opens Social. Every default
// reporter/league account is fetched + Haiku-judged by a 15-min background run (its own SELF invocation),
// and its posts ACCUMULATE here within SOCIAL_KEEP_DAYS — a 12-post sample every 15 min misses nothing
// (busiest account measured 10/08: ~14 posts/day). Posts Haiku judged NOT NWSL are dropped from the
// snapshot (they can never show), which keeps it small. `/feed` only READS this and applies the cheap
// per-team rule (`decideFeedItem`) — no Bluesky fetch, no Haiku, no OG on the request path.
const SOCIAL_BLUESKY_KEY = "social:bluesky-snapshot";
/** Stale threshold for the 15-min snapshot before /feed flags it (`blueskySnapshotStale`). */
const SOCIAL_BLUESKY_STALE_MS = 45 * 60 * 1000;
/** Isolate memo: a missing snapshot asks for ONE rebuild per minute per isolate, not one per request. */
let blueskyKickAt = 0;
interface BskySnapItem {
	card: FeedCard & Record<string, unknown>;
	verdict?: SocialVerdict;
}
interface BskySnapHandle {
	kind: FeedHandle["kind"];
	fetchedAt: number;
	ok: boolean;
	error?: string;
	items: BskySnapItem[];
}
interface BlueskySnapshot {
	v: 1;
	at: number;
	updatedAt: number;
	handles: Record<string, BskySnapHandle>;
}

async function readBlueskySnapshot(env: Env, ctx?: ExecutionContext): Promise<BlueskySnapshot | null> {
	try {
		const snap = await contentGetJSON<BlueskySnapshot>(env, ctx, SOCIAL_BLUESKY_KEY, { memo: true });
		return snap && snap.v === 1 && snap.handles ? snap : null;
	} catch {
		return null;
	}
}

const cardTime = (c: Record<string, unknown>): number => Date.parse(String(c.timestamp ?? ""));

/** REFRESH the curated Bluesky snapshot (its own invocation — `?family=bluesky`). Per-account isolation:
 *  a failed fetch keeps that account's stored posts, flagged `ok:false` + a diag. Only posts without a
 *  stored verdict go to `socialVerdicts` (KV-cached; Haiku on misses), so steady state is ~1 small batch. */
export async function refreshBlueskySnapshot(
	env: Env,
	ctx: ExecutionContext,
): Promise<{ accounts: number; failed: string[]; posts: number; judged: number }> {
	const prev = await readBlueskySnapshot(env, ctx);
	const handles = await loadFeedHandles(env); // the FULL default list — mutes are applied per request
	const now = Date.now();
	const cutoff = now - SOCIAL_KEEP_MS;
	const fetched = await Promise.all(
		handles.map(async (h) => {
			try {
				const feed = await bskyAuthorFeed(h.handle, POSTS_PER_HANDLE);
				const cards = feed
					.filter((it) => !it.reason && it.post?.record?.text)
					.map((it) => mapBskyPost(it.post as BskyPost, h))
					.filter(Boolean) as (FeedCard & Record<string, unknown>)[];
				return { h, cards, ok: true, error: undefined as string | undefined };
			} catch (e) {
				const msg = String((e as Error)?.message ?? e).slice(0, 80);
				if (isTimeout(e)) emitDiag(env, ctx, "feedUpstreamTimeout", `bsky:${h.handle}`);
				else emitDiag(env, ctx, "feedSourceFail", `bsky:${h.handle}: ${msg}`);
				return { h, cards: [] as (FeedCard & Record<string, unknown>)[], ok: false, error: msg };
			}
		}),
	);
	const merged: Record<string, BskySnapHandle> = {};
	const needVerdict: FeedCard[] = [];
	for (const f of fetched) {
		const key = f.h.handle.toLowerCase();
		const old = prev?.handles[key];
		const byId = new Map<string, BskySnapItem>();
		for (const it of old?.items ?? []) if (it.card?.id) byId.set(it.card.id, it);
		// A re-fetched post refreshes its card (likes/reposts) but keeps its stored verdict.
		for (const c of f.cards) if (c.id) byId.set(c.id, { card: c, verdict: byId.get(c.id)?.verdict });
		const items = [...byId.values()].filter((it) => cardTime(it.card) >= cutoff);
		for (const it of items) if (!it.verdict) needVerdict.push(it.card);
		merged[key] = { kind: f.h.kind, fetchedAt: f.ok ? now : (old?.fetchedAt ?? 0), ok: f.ok, error: f.error, items };
	}
	let judged = 0;
	if (needVerdict.length) {
		const verdicts = await socialVerdicts(needVerdict, env, ctx, "bluesky-refresh");
		for (const acct of Object.values(merged)) {
			for (const it of acct.items) {
				const v = !it.verdict && it.card.id ? verdicts.get(it.card.id) : undefined;
				if (v) {
					it.verdict = v;
					judged++;
				}
			}
		}
	}
	// Judged off-topic posts can never show → drop them. Unjudged ones (a Haiku outage) stay and are
	// retried next run; /feed fails them CLOSED meanwhile, exactly as before.
	let posts = 0;
	for (const acct of Object.values(merged)) {
		acct.items = acct.items.filter((it) => !it.verdict || it.verdict.isNWSL);
		posts += acct.items.length;
	}
	const snap: BlueskySnapshot = { v: 1, at: now, updatedAt: now, handles: merged };
	await putSnapshot(env, ctx, SOCIAL_BLUESKY_KEY, snap);
	return { accounts: handles.length, failed: fetched.filter((f) => !f.ok).map((f) => f.h.handle), posts, judged };
}

/** Cron side: on the FIRST 5-minute cron tick of each quarter hour, ask our own worker (SELF) to rebuild the
 *  curated Bluesky snapshot. A clock check, not `dueBySnapshot` — that would parse the whole snapshot
 *  every 5 min just to read its timestamp. A missed tick waits for the next quarter hour. */
async function triggerBlueskyRefresh(env: Env, ctx: ExecutionContext, force = false): Promise<void> {
	if (!force && new Date().getUTCMinutes() % 15 >= 5) return;
	const e = env as unknown as { SELF?: Fetcher; BRACKET_ADMIN_KEY?: string };
	if (!e.SELF || !e.BRACKET_ADMIN_KEY) {
		emitDiag(env, ctx, "sourcesRefreshFail", `bluesky: not configured (SELF ${e.SELF ? "ok" : "missing"}, key ${e.BRACKET_ADMIN_KEY ? "ok" : "missing"})`);
		return;
	}
	const r = await selfJob(e.SELF, `${PROXY_PUBLIC_ORIGIN}/social/sources/refresh?family=bluesky`, e.BRACKET_ADMIN_KEY);
	if (!r.ok) emitDiag(env, ctx, "sourcesRefreshFail", `bluesky refresh returned HTTP ${r.status}`);
}

/** Request side: the curated reporter/league Bluesky cards for these followed teams, from the snapshot.
 *  Same keep/tag rule `classifySocialBluesky` applied live before (foreign-league backstop, then
 *  `decideFeedItem`, fail CLOSED; league accounts must clear the league-news bar, reporters needn't). */
export function curatedBlueskyCards(
	snap: BlueskySnapshot | null,
	active: FeedHandle[],
	teams: string[],
): (FeedCard & Record<string, unknown>)[] {
	if (!snap) return [];
	const followed = new Set(teams);
	const out: (FeedCard & Record<string, unknown>)[] = [];
	for (const h of active) {
		if (h.kind !== "reporter" && h.kind !== "league") continue;
		for (const it of snap.handles[h.handle.toLowerCase()]?.items ?? []) {
			if (centersNonNWSLLeague(it.card.bodyText)) continue;
			const d = decideFeedItem(it.verdict, followed, { requireLeagueNews: h.kind !== "reporter", failClosed: true });
			if (!d.keep) continue;
			out.push({ ...it.card, teamAbbreviation: d.abbr ?? undefined, isLeague: !d.abbr });
		}
	}
	return out;
}

/** Flood guard for CURATED Bluesky only (ours, Haiku-filtered — owner 2026-10-08): at most
 *  CURATED_POSTS_PER_DAY_PER_CLUB posts per account, per UTC day, per club (league-wide = its own group).
 *  Replaces the old "3 per account across the whole feed": a noisy account can't take over a club's day,
 *  while an account like the xG bot still gets its one summary per match for EVERY club on a full round. */
export function capCuratedPerDayPerClub<T extends Record<string, unknown>>(cards: T[], perDay = CURATED_POSTS_PER_DAY_PER_CLUB): T[] {
	const sorted = [...cards].sort((a, b) => cardTime(b) - cardTime(a));
	const counts = new Map<string, number>();
	return sorted.filter((c) => {
		const handle = typeof c.handle === "string" ? c.handle.toLowerCase() : "";
		if (!handle) return true;
		const day = String(c.timestamp ?? "").slice(0, 10);
		const club = (typeof c.teamAbbreviation === "string" && c.teamAbbreviation) || "league";
		const key = `${handle}|${day}|${club}`;
		const n = counts.get(key) ?? 0;
		if (n >= perDay) return false;
		counts.set(key, n + 1);
		return true;
	});
}

// ---------------------------------------------------------------------------
// PODCASTS (2026-10-01) — a curated directory + the Listen chip. Shows are DATA (KV overlay
// `social:podcast-list`, seed = PODCAST_SEED). The hourly refresh fetches every feed in its OWN
// invocation (its own 50-subrequest budget, separate from the hourly Club-Beat/outlet family) and
// writes ONE snapshot KV key; /feed and /podcasts/directory only READ it. Pure logic (parse, route,
// validate) lives in ./podcasts.ts. Routing reads the proxy's EXISTING roster copy in KV — ZERO new
// ESPN calls.
// ---------------------------------------------------------------------------
const PODCAST_LIST_KEY = "social:podcast-list";
const SOCIAL_PODCASTS_KEY = "social:podcasts-snapshot";
// Every 4h (owner 2026-10-20, replacing hourly): weekly shows; an unchanged feed answers a tiny 304.
const SOCIAL_PODCASTS_REFRESH_MS = FEED_REFRESH_MS;

interface PodcastSlot extends FeedHealth {
	meta: PodcastShow;
	artwork?: string;
	author?: string;
	lastEpisodeAt: number | null;
	ok: boolean;
	error?: string;
	/** The show set <itunes:block>yes</itunes:block> — a creator opt-out. Kept in the slot so a
	 *  later un-block clears on the next refresh; excluded from Listen + the directory while true. */
	blocked?: boolean;
	/** Per-club mention counts across this show's recent episodes (directory chip sort). */
	clubCounts: Record<string, number>;
	episodes: PodcastEpisode[];
}
interface PodcastsSnapshot {
	v: 1;
	updatedAt: number;
	at: number; // = updatedAt (dueBySnapshot gates on this)
	shows: Record<string, PodcastSlot>;
}

async function loadPodcastShows(env: Env, ctx?: ExecutionContext): Promise<PodcastShow[]> {
	try {
		const raw = await env.FEED_TAGS.get(PODCAST_LIST_KEY);
		if (!raw) return PODCAST_SEED;
		const list = JSON.parse(raw) as unknown;
		if (isValidPodcastList(list)) return list;
		if (ctx) emitDiag(env, ctx, "beatListInvalid", "social:podcast-list failed validation — serving seed");
	} catch {
		if (ctx) emitDiag(env, ctx, "beatListInvalid", "social:podcast-list unreadable — serving seed");
	}
	return PODCAST_SEED;
}

async function readPodcastsSnapshot(env: Env, ctx?: ExecutionContext): Promise<PodcastsSnapshot | null> {
	try {
		const snap = await contentGetJSON<PodcastsSnapshot>(env, ctx, SOCIAL_PODCASTS_KEY, { memo: true });
		return snap && snap.v === 1 && snap.shows ? snap : null;
	} catch {
		return null;
	}
}

/** Full player-name → club-abbr map for routing, from the proxy's EXISTING KV roster copy — NEVER
 *  `nwslNameMap` (it fetches ESPN on a miss). Keys are re-normalized to the podcast matcher's form.
 *  `social:nwsl-names` (all 16 rosters, 12h) first; `loadPlayerSocial` (featured players, always
 *  present) as the fallback so routing still works cold. */
async function loadRosterNameMap(env: Env): Promise<Map<string, string>> {
	const map = new Map<string, string>();
	try {
		const raw = await env.FEED_TAGS.get(NWSL_NAMES_KEY);
		if (raw) {
			for (const [name, abbr] of JSON.parse(raw) as [string, string][]) {
				const k = normalizeForMatch(name);
				if (k.includes(" ")) map.set(k, abbr);
			}
		}
	} catch {
		/* fall through to featured players */
	}
	if (map.size === 0) {
		for (const p of await loadPlayerSocial(env)) {
			const k = normalizeForMatch(p.name);
			if (k.includes(" ")) map.set(k, p.abbr);
		}
	}
	return map;
}

/** Build one show's snapshot slot (uncached refresh path). Fetches the feed, parses episodes,
 *  routes league shows (club shows inherit their scope), caps to MAX_EPISODES_PER_SHOW. */
async function buildPodcastSlot(show: PodcastShow, roster: Map<string, string>, cond?: FeedValidators): Promise<PodcastSlot | "notModified"> {
	const r = await fetchBounded(show.rss, { headers: { "User-Agent": BROWSER_UA, Accept: "application/rss+xml, application/xml, text/xml", ...conditionalHeaders(cond) } });
	if (r.status === 304) return "notModified";
	if (!r.ok) throw new FeedHttpError(`HTTP ${r.status}`, r.status, parseRetryAfter(r.headers.get("retry-after"), Date.now()));
	const validators = validatorsOf(r.headers);
	const parsed = parsePodcastRSS(await r.text());
	const episodes: PodcastEpisode[] = [];
	const clubCounts: Record<string, number> = {};
	let lastEpisodeAt: number | null = null;
	for (const ep of parsed.episodes) {
		if (show.titleMatch && !ep.title.toLowerCase().includes(show.titleMatch.toLowerCase())) continue;
		const timestamp = isoNoFraction(ep.pubDate);
		if (!timestamp) continue;
		const title = decodeEntities(ep.title).trim();
		const description = ep.description ? stripHtml(ep.description).slice(0, 240) : "";
		const { clubs, matched } =
			show.scope === "league"
				? routeEpisode(title, description, roster)
				: { clubs: [show.scope], matched: [] as { term: string; abbr: string }[] };
		for (const c of clubs) clubCounts[c] = (clubCounts[c] ?? 0) + 1;
		const ms = Date.parse(timestamp);
		if (!Number.isNaN(ms)) lastEpisodeAt = Math.max(lastEpisodeAt ?? 0, ms);
		episodes.push({
			guid: ep.guid,
			showId: show.id,
			title,
			description,
			pubDate: timestamp,
			duration: normalizeDuration(ep.durationRaw),
			url: ep.link,
			clubs,
			matched,
		});
		if (episodes.length >= MAX_EPISODES_PER_SHOW) break;
	}
	return { ...validators, meta: show, artwork: httpsImage(parsed.artwork), author: parsed.author, blocked: parsed.blocked, lastEpisodeAt, ok: true, clubCounts, episodes };
}

/** REFRESH the podcasts snapshot (own invocation via SELF — see SOCIAL_PODCASTS_KEY). Per-show
 *  isolation: a failed feed keeps its previous slot flagged `ok:false`. ONE KV write/run (~24/day). */
async function refreshPodcastsSnapshot(env: Env, ctx: ExecutionContext): Promise<{ refreshed: number; failed: string[]; total: number }> {
	const prev = await readPodcastsSnapshot(env, ctx);
	const shows = await loadPodcastShows(env, ctx);
	const roster = await loadRosterNameMap(env);
	const now = Date.now();
	const out: Record<string, PodcastSlot> = {};
	const failed: string[] = [];
	const dead: string[] = [];
	await Promise.all(
		shows.map(async (show) => {
			const old = prev?.shows[show.id];
			// Inside its backoff window → keep the previous slot untouched, don't ask the host (2026-10-20).
			if (old && !isFeedDue(old, now)) {
				out[show.id] = { ...old, meta: show };
				return;
			}
			try {
				const got = await buildPodcastSlot(show, roster, old ? { etag: old.etag, lastModified: old.lastModified } : undefined);
				// 304 → the feed hasn't changed: keep the previous slot, healthy again.
				out[show.id] = got === "notModified" && old
					? { ...old, ...healthAfterSuccess(old, null), meta: show, ok: true, error: undefined, failStreak: undefined, nextAttemptAt: undefined, failingSince: undefined }
					: got === "notModified"
						? { meta: show, lastEpisodeAt: null, ok: true, clubCounts: {}, episodes: [] }
						: got;
			} catch (e) {
				const msg = String((e as Error)?.message ?? e).slice(0, 80);
				failed.push(show.id);
				const health = healthAfterFailure(old, e, now);
				if (isDeadFeed(health, now)) dead.push(`pod:${show.id}`);
				else if (isTimeout(e)) emitDiag(env, ctx, "feedUpstreamTimeout", `pod:${show.id}`);
				else if (isSubrequestCap(e)) emitDiag(env, ctx, "subrequestCapHit", `pod:${show.id}`);
				else emitDiag(env, ctx, "podcastFeedFail", `${show.id}: ${msg} (retry in ${Math.round(((health.nextAttemptAt ?? now) - now) / 3600000)}h)`);
				out[show.id] = old
					? { ...old, ...health, ok: false, error: msg, meta: show }
					: { ...health, meta: show, lastEpisodeAt: null, ok: false, error: msg, clubCounts: {}, episodes: [] };
			}
		}),
	);
	if (dead.length) emitDiag(env, ctx, "feedSourceDead", `failing 7+ days: ${dead.join(" ").slice(0, 70)}`);
	const snap: PodcastsSnapshot = { v: 1, updatedAt: now, at: now, shows: out };
	await putSnapshot(env, ctx, SOCIAL_PODCASTS_KEY, snap);
	return { refreshed: shows.length - failed.length, failed, total: shows.length };
}

const PODCAST_ACTIVE_MS = PODCAST_INACTIVE_DAYS * 86_400_000;
const isPodcastActive = (slot: PodcastSlot, now: number): boolean =>
	slot.lastEpisodeAt !== null && now - slot.lastEpisodeAt <= PODCAST_ACTIVE_MS;
/** Listable = fresh enough AND the creator hasn't opted out via itunes:block. Everything the app
 *  sees (Listen cards + the directory) uses THIS; the Status board still shows blocked shows so the
 *  owner knows why one vanished. */
const isPodcastListable = (slot: PodcastSlot, now: number): boolean => isPodcastActive(slot, now) && !slot.blocked;

/** One podcast episode → a ContentCard (only emitted to clients that declare `caps=podcast`).
 *  `episodeKind`: "club" = tied to a club the user follows (→ the app's "Your clubs" section);
 *  "league" = a league show's episode not about a followed club (→ "Around the league").
 *  `teamTag` is the followed club this episode is pinned to (undefined for a league card). */
function podcastEpisodeCard(ep: PodcastEpisode, slot: PodcastSlot, followed: Set<string>): unknown {
	const isClubShow = slot.meta.scope !== "league";
	// Club pods carry their club badge (and only reach that club's fans — filtered in buildPodcastCards).
	// League shows carry NO club badge (a "GFC" tag on a league show reads like it's a Gotham show);
	// they explain their relevance with the Mentions line instead, the reader's own clubs ordered first.
	const kind: "club" | "league" = isClubShow ? "club" : "league";
	// Defensive against a pre-upgrade snapshot (episodes built before `matched` existed).
	const matched = ep.matched ?? [];
	const orderedMentions = isClubShow
		? []
		: [...matched].sort((a, b) => Number(followed.has(b.abbr)) - Number(followed.has(a.abbr))).map((m) => m.term);
	return {
		id: `pod-${hashId(ep.showId + ep.guid)}`,
		layout: "podcastEpisode",
		platform: "podcast",
		sourceType: "podcast",
		placement: "feed",
		handle: `pod:${ep.showId}`, // capPerHandle bounds episodes per show
		showId: ep.showId,
		authorName: slot.meta.name,
		sourceName: slot.meta.name,
		podcastAuthor: slot.author, // the show's own creator/network — the credit byline
		producer: slot.meta.producer, // "fan" | "media" — drives the Fan-made tag
		headline: `${slot.meta.name} · ${ep.title}`, // unique key for dedupeByContent
		title: ep.title,
		blurb: ep.description,
		thumbnailURL: slot.artwork,
		duration: ep.duration,
		timestamp: ep.pubDate,
		url: ep.url,
		teamAbbreviation: isClubShow ? slot.meta.scope : undefined,
		isLeague: !isClubShow,
		clubs: ep.clubs,
		matchedTerms: orderedMentions,
		episodeKind: kind,
		// The show's Apple id + Spotify url so the Listen card can build the chosen podcast app's
		// SHOW link client-side (episode-level deep links are unreliable across apps).
		appleId: slot.meta.appleId,
		spotifyUrl: slot.meta.spotifyUrl,
		igFallback: false,
		ctaLabel: "Listen",
	};
}

/** Listen-chip episode cards for a `caps=podcast` client. `hiddenShows` = the user's "Show in
 *  Listen" opt-outs. Club-show episodes + league episodes routed to a followed club carry that
 *  club tag (episodeKind "club"); every other league episode rides as episodeKind "league" (the
 *  app's "Around the league" section). Zero upstream fetches — reads the snapshot. */
function buildPodcastCards(
	snap: PodcastsSnapshot | null,
	teams: string[],
	hiddenShows: Set<string>,
	addedShows: Set<string>,
	now: number,
): unknown[] {
	if (!snap) return [];
	const followed = new Set(teams);
	const out: unknown[] = [];
	for (const slot of Object.values(snap.shows)) {
		if (hiddenShows.has(slot.meta.id) || !isPodcastListable(slot, now)) continue;
		const isClubShow = slot.meta.scope !== "league";
		// Club pods follow the Players model: a FOLLOWED club's pod is on by default ("Your clubs"); a
		// pod for a club you don't follow is OFF unless you opted into it in the directory (addedShows)
		// — a KC fan who follows an Angel City player can add the Angel City pod. League shows reach
		// everyone ("Around the league"). The app de-dupes to the newest episode per show.
		if (isClubShow && !followed.has(slot.meta.scope) && !addedShows.has(slot.meta.id)) continue;
		for (const ep of slot.episodes) out.push(podcastEpisodeCard(ep, slot, followed));
	}
	return out;
}

/** GET /podcasts/directory — the Settings directory + the Listen toggle source. Public, 1h edge.
 *  Shows (artwork, scope, last-episode age, per-app Follow links, per-club mention counts); inactive
 *  shows are dropped. Reads the snapshot (zero upstream fetches). */
async function handlePodcastDirectory(env: Env): Promise<Response> {
	const snap = await readPodcastsSnapshot(env);
	const now = Date.now();
	const shows = snap
		? Object.values(snap.shows)
				.filter((s) => isPodcastListable(s, now))
				.map((s) => ({
					id: s.meta.id,
					name: s.meta.name,
					scope: s.meta.scope,
					blurb: s.meta.blurb,
					artwork: s.artwork,
					author: s.author,
					producer: s.meta.producer,
					lastEpisodeAt: s.lastEpisodeAt,
					links: showLinks(s.meta),
					clubCounts: s.clubCounts,
				}))
		: [];
	const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" });
	return new Response(JSON.stringify({ shows }), { status: 200, headers });
}

/** Readable names for the default Bluesky handles (the list stores only handles). Routine-added
 *  handles fall back to a prettified handle. Display-only: the handle does the real work (muting,
 *  identity), so an imperfect name here never mis-targets anything. */
const REPORTER_NAMES: Record<string, string> = {
	"meglinehan.com": "Meg Linehan",
	"jeffkassouf.bsky.social": "Jeff Kassouf",
	"sandraherrera.bsky.social": "Sandra Herrera",
	"pcattry.bsky.social": "Pardeep Cattry",
	"katiewhyatt.bsky.social": "Katie Whyatt",
	"scoutripley.bsky.social": "Claire Watkins",
	"jennatonelli.bsky.social": "Jenna Tonelli",
	"jeffrueter.bsky.social": "Jeff Rueter",
	"jtannenwald.bsky.social": "Jonathan Tannenwald",
	"girlssoccernetwork.bsky.social": "Girls Soccer Network",
	"nwslsoccer.com": "NWSL",
	"equalizersoccer.bsky.social": "The Equalizer",
	"nwslthisweek.bsky.social": "NWSL This Week",
	"nwslstat.bsky.social": "NWSL Stats",
	"allforxi.bsky.social": "All For XI",
	// Routine-added reporters (names pulled from their Bluesky profiles 2026-10-01).
	"andre-carlisle.bsky.social": "André Carlisle", // Beyond the Vaudevillian Cane
	"lesleyryder.bsky.social": "Lesley Ryder",
	"phuocerman.bsky.social": "Phuoc Nguyen",
	"tayvincent6.bsky.social": "Taylor Vincent",
	"theolloydhughes.bsky.social": "Theo Lloyd-Hughes",
};
function prettyHandleName(handle: string): string {
	const h = handle.replace(/^@/, "");
	if (REPORTER_NAMES[h]) return REPORTER_NAMES[h];
	return h.endsWith(".bsky.social") ? h.slice(0, -".bsky.social".length) : h;
}

/** GET /social/sources/directory — the "Reporters & outlets" settings screen, built from the three
 *  CONFIGURED lists (news outlets + reporter handles + Club Beat), not from whatever cards happen to
 *  be in the current feed. Grouped by COVERAGE for the app: league-wide (outlets + reporters) vs club
 *  coverage (beat). Each row carries what the app needs to drive its mute toggle (name + handle);
 *  `type` is "News site" or "Bluesky" for the subtitle. Public, 1h edge. */
async function handleSourcesDirectory(env: Env, ctx: ExecutionContext): Promise<Response> {
	const [outlets, handles, beats] = await Promise.all([loadNewsFeeds(env, ctx), loadFeedHandles(env), loadBeatSources(env, ctx)]);
	const league = [
		...outlets.map((f) => ({ id: `news:${f.url}`, name: f.source, type: "News site" as const })),
		...handles.map((h) => ({ id: `bsky:${h.handle}`, name: prettyHandleName(h.handle), handle: `@${h.handle.replace(/^@/, "")}`, type: "Bluesky" as const })),
	].sort((a, b) => a.name.localeCompare(b.name));
	const clubs = beats
		.map((b) => ({
			id: `beat:${b.id}`,
			abbr: b.abbr,
			name: b.name,
			handle: b.kind === "bluesky" && b.handle ? `@${b.handle.replace(/^@/, "")}` : undefined,
			type: b.kind === "bluesky" ? ("Bluesky" as const) : ("News site" as const),
		}))
		.sort((a, b) => a.abbr.localeCompare(b.abbr) || a.name.localeCompare(b.name));
	const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" });
	return new Response(JSON.stringify({ league, clubs }), { status: 200, headers });
}

/** Admin/routine surface for the podcast show list (pattern of handleBeatAudit). */
async function handlePodcastsAdmin(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (!auditAuthed(request, env)) {
		return new Response("Authentication required.", { status: 401, headers: { "WWW-Authenticate": adminRealm("NWSLApp Admin") } });
	}
	const path = new URL(request.url).pathname;
	if (request.method === "POST" && path === "/social/podcasts/apply") {
		let body: { add?: Partial<PodcastShow>[]; drop?: string[] };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return jsonResponse({ error: "unparseable JSON" }, 400);
		}
		const res = applyPodcastChanges(await loadPodcastShows(env, ctx), body);
		if (res.added.length || res.dropped.length) await env.FEED_TAGS.put(PODCAST_LIST_KEY, JSON.stringify(res.list));
		emitDiag(env, ctx, "podcastApply", `+${res.added.length} -${res.dropped.length} → ${res.list.length}${res.rejected.length ? ` (${res.rejected.length} rejected)` : ""}`);
		return jsonResponse({ added: res.added, dropped: res.dropped, rejected: res.rejected, total: res.list.length, perClubRail: MAX_PODCASTS_PER_CLUB }, 200);
	}
	if (request.method !== "GET") return jsonResponse({ error: "method not allowed" }, 405);
	const list = await loadPodcastShows(env, ctx);
	const snap = await readPodcastsSnapshot(env, ctx);
	const now = Date.now();
	const health = list.map((s) => {
		const slot = snap?.shows[s.id];
		return {
			id: s.id,
			name: s.name,
			scope: s.scope,
			ok: slot?.ok ?? false,
			episodes: slot?.episodes.length ?? 0,
			lastEpisodeDays: slot?.lastEpisodeAt ? Math.floor((now - slot.lastEpisodeAt) / 86_400_000) : null,
			active: slot ? isPodcastActive(slot, now) : false,
			error: slot?.error,
		};
	});
	return jsonResponse({ total: list.length, snapshotAgeMin: snap ? Math.round((now - snap.updatedAt) / 60_000) : null, shows: list, health }, 200);
}

async function statusCheckPodcasts(env: Env): Promise<StatusSection> {
	const snap = await readPodcastsSnapshot(env);
	const list = await loadPodcastShows(env);
	const now = Date.now();
	const checks: StatusCheck[] = [];
	if (!snap) {
		checks.push({ label: "Podcasts snapshot", status: "fail", detail: "MISSING — the 4-hourly refresh hasn't run (check SELF binding / podcastRefresh diag)" });
	} else {
		checks.push(cadenceCheck("Podcasts snapshot", now - snap.updatedAt, SOCIAL_PODCASTS_REFRESH_MS, "every 4h"));
	}
	for (const s of list.sort((a, b) => a.scope.localeCompare(b.scope))) {
		const slot = snap?.shows[s.id];
		const label = `${s.scope} · ${s.name}`;
		if (!slot) checks.push({ label, status: "warn", detail: "not fetched yet (next refresh)" });
		else if (!slot.ok) checks.push({ label, status: "fail", detail: `last refresh failed: ${slot.error ?? "error"}${backoffNote(slot, now)}` });
		else if (slot.blocked) checks.push({ label, status: "warn", detail: "creator opt-out (itunes:block=yes) — hidden from Listen + directory" });
		else if (!isPodcastActive(slot, now)) checks.push({ label, status: "fail", detail: `no episode in ${PODCAST_INACTIVE_DAYS}d — hidden (drop candidate)` });
		else checks.push({ label, status: "ok", detail: `${slot.episodes.length} eps · newest ${slot.lastEpisodeAt ? Math.floor((now - slot.lastEpisodeAt) / 86_400_000) : "?"}d ago` });
	}
	return {
		title: `Podcasts (${list.length}) — directory + Listen chip`,
		note: "Hourly snapshot (own SELF invocation). Shows tier on their newest episode; a show with no episode in 42d is hidden from the directory + Listen. GET /social/podcasts re-reads the list live.",
		checks,
	};
}

/** videos.list for the given ids + part, chunked at the API's 50-id limit. */
async function ytVideos(ids: string[], part: string, apiKey: string): Promise<YTItem[]> {
	const out: YTItem[] = [];
	for (let i = 0; i < ids.length; i += 50) {
		const chunk = ids.slice(i, i + 50);
		const u = new URL(`${YT_API}/videos`);
		u.searchParams.set("part", part);
		u.searchParams.set("id", chunk.join(","));
		u.searchParams.set("maxResults", "50");
		u.searchParams.set("key", apiKey);
		const r = await fetch(u.toString());
		if (!r.ok) throw new Error(`videos.list ${r.status}`);
		const json = (await r.json()) as { items?: YTItem[] };
		out.push(...(json.items ?? []));
	}
	return out;
}

/** playlistItems.list for one uploads playlist, newest first. */
async function ytPlaylistItems(
	playlistId: string,
	maxResults: number,
	apiKey: string,
): Promise<YTItem[]> {
	const u = new URL(`${YT_API}/playlistItems`);
	u.searchParams.set("part", "snippet");
	u.searchParams.set("playlistId", playlistId);
	u.searchParams.set("maxResults", String(maxResults));
	u.searchParams.set("key", apiKey);
	const r = await fetch(u.toString());
	if (!r.ok) throw new Error(`playlistItems.list ${r.status}`);
	const json = (await r.json()) as { items?: YTItem[] };
	return json.items ?? [];
}

/** ISO-8601 duration ("PT4M12S") → a display label ("4:12" / "1:02:03"). */
function formatDuration(iso?: string): string | undefined {
	if (!iso) return undefined;
	const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
	if (!m) return undefined;
	const h = Number(m[1] ?? 0);
	const min = Number(m[2] ?? 0);
	const s = Number(m[3] ?? 0);
	const pad = (n: number) => String(n).padStart(2, "0");
	return h > 0 ? `${h}:${pad(min)}:${pad(s)}` : `${min}:${pad(s)}`;
}

// ---------------------------------------------------------------------------
// Shared content helpers (used by both /team-videos and /feed).
// ---------------------------------------------------------------------------

/** Normalize a `teams` query value → upper-cased, de-duped, SORTED abbreviations,
 *  so different follow orderings share one cache entry. */
function normalizeTeams(raw: string | null): string[] {
	return [
		...new Set(
			(raw ?? "")
				.split(",")
				.map((t) => t.trim().toUpperCase())
				.filter(Boolean),
		),
	].sort();
}

// Phase 3 "make it yours": a comma-separated, lowercased, de-duped handle/id list from a
// query param (user-added Bluesky reporters via `handles`, followed player IG ids via
// `players`). Sorted so the /feed cache key is stable regardless of the order the app sends.
const MAX_USER_HANDLES = 20; // cap the per-request Bluesky fan-out a user can trigger
function parseHandleList(raw: string | null): string[] {
	return [
		...new Set(
			(raw ?? "")
				.split(",")
				.map((h) => h.trim().toLowerCase().replace(/^@/, ""))
				.filter(Boolean),
		),
	].sort();
}

/** Sort built ContentCards newest-first by their ISO `timestamp` string. */
function byTimestampDesc(a: unknown, b: unknown): number {
	return ((a as Card).timestamp ?? "") < ((b as Card).timestamp ?? "") ? 1 : -1;
}

/** An https URL string, else undefined (never pass an http/odd URL into the app's image loader). */
function httpsOnly(u: unknown): string | undefined {
	return typeof u === "string" && u.startsWith("https://") ? u : undefined;
}

/**
 * Per-ACCOUNT avatar stamp (Social card avatars, 2026-10-13). The Bluesky snapshot keeps posts for 21 days but only
 * re-maps each account's newest posts on a refresh, so cards stored before avatars existed would show the fallback
 * icon for weeks. Every account's newest post IS re-mapped each refresh, so: learn `handle → avatar` from every
 * card we have (the response + the full snapshot), newest first, and fill it onto that handle's cards that lack it.
 * Returns a new array; stamped cards are copies (inputs untouched).
 */
export function stampAuthorAvatars(cards: unknown[], sources: unknown[] = []): unknown[] {
	type C = { handle?: unknown; authorAvatarURL?: unknown; timestamp?: unknown };
	const best = new Map<string, { url: string; ts: number }>();
	for (const c of [...cards, ...sources] as C[]) {
		if (!c || typeof c.handle !== "string") continue;
		const url = httpsOnly(c.authorAvatarURL);
		if (!url) continue;
		const ts = Date.parse(String(c.timestamp ?? "")) || 0;
		const cur = best.get(c.handle);
		if (!cur || ts > cur.ts) best.set(c.handle, { url, ts });
	}
	if (best.size === 0) return cards;
	// Copy-on-stamp: snapshot cards are shared (the per-isolate read memo), so never mutate them in place.
	return (cards as C[]).map((c) => {
		if (!c || typeof c.handle !== "string" || httpsOnly(c.authorAvatarURL)) return c;
		const hit = best.get(c.handle);
		return hit ? { ...c, authorAvatarURL: hit.url } : c;
	});
}

/**
 * Collapse cards with identical visible TEXT — content-level dedup, not just by id.
 * A post-id check misses the real case: a bot (e.g. the nwslstat xG account)
 * publishing the same recap twice (morning + afternoon) — two distinct posts, two
 * ids, byte-identical text. Keeps the FIRST occurrence; callers pass cards
 * newest-first, so that's the freshest copy. The key is the card's primary text
 * (bodyText / title / headline), lower-cased + whitespace-collapsed. A card with no
 * text key (shouldn't happen) passes through.
 */
export function dedupeByContent(cards: unknown[]): unknown[] {
	const seen = new Set<string>();
	return (cards as Array<{ bodyText?: string; title?: string; headline?: string }>).filter(
		(c) => {
			const key = (c.bodyText ?? c.title ?? c.headline ?? "")
				.toLowerCase()
				.replace(/\s+/g, " ")
				.trim();
			if (!key) return true;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		},
	);
}

// ---------------------------------------------------------------------------
// /feed — the Feed tab's live source. `GET /feed?teams=WAS,POR,…` returns the
// "wider conversation" as ContentCard JSON: reporter + league + followed-club
// Bluesky (A2) + news articles (B1) + player IG clips (B3b). Reporter/league/
// news are league-wide; club Bluesky + player social are scoped to the requested
// clubs. All carry placement "feed" (B3b moved club Bluesky off Home). Edge-cached
// 15min, keyed by the normalized, sorted team list — like /team-videos.
// ---------------------------------------------------------------------------
async function handleFeed(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const teams = normalizeTeams(url.searchParams.get("teams"));
	// Phase 3 "make it yours": the user's added Bluesky reporter handles + followed player
	// IG ids. Both personalize the feed and are folded into the cache key below.
	// 2b layering (owner design): `muted` = DEFAULT handles the user toggled off — excluded
	// from the curated fetch, and NOT allowed to supersede a same-handle user add (row 4 of
	// the layering table: default off + user-added ⇒ the unfiltered add resurfaces).
	// Capability flags the CLIENT declares (build 43 sends none): only a `podcast`-capable build gets
	// podcast episode cards, since older builds drop unknown card layouts on decode. `devicebsky`
	// (2026-10-08): the build fetches the user's OWN added Bluesky accounts on the phone and applies
	// mutes itself — so this route serves ONLY our curated content, keyed per team set (not per person).
	const caps = new Set(parseHandleList(url.searchParams.get("caps")));
	const deviceBsky = caps.has("devicebsky");
	// Older builds (no `devicebsky`) still send their added accounts + mutes; served as before (compat)
	// until MIN_APP_BUILD retires them.
	const userHandles = deviceBsky ? [] : parseHandleList(url.searchParams.get("handles")).slice(0, MAX_USER_HANDLES);
	const userPlayers = new Set(parseHandleList(url.searchParams.get("players")));
	const mutedDefaults = new Set(deviceBsky ? [] : parseHandleList(url.searchParams.get("muted")));
	// 2c: Bluesky handles the user added AS PLAYERS (the add-flow's reporter|player pick).
	// Player voices NEVER go through Haiku (owner law) — served unfiltered like player IG.
	const userPlayerBsky = deviceBsky ? [] : parseHandleList(url.searchParams.get("playerBsky")).slice(0, MAX_USER_HANDLES);
	// Podcast shows the user turned OFF in "Show in Listen" (opt-out; followed-club pods + league
	// shows are on by default). `addShows` = pods for clubs the user does NOT follow that she opted
	// INTO (off by default, Players-style) — a KC fan adding the Angel City pod.
	const hiddenShows = new Set(parseHandleList(url.searchParams.get("shows")));
	const addedShows = new Set(parseHandleList(url.searchParams.get("addShows")));

	const cache = caches.default;
	const cacheUrl = new URL(url);
	cacheUrl.searchParams.set("teams", teams.join(","));
	// Normalize the personalization params into the cache key so one user's picks never
	// leak into another's feed AND send-order variance doesn't fragment the cache.
	if (userHandles.length) cacheUrl.searchParams.set("handles", userHandles.join(","));
	else cacheUrl.searchParams.delete("handles");
	if (userPlayers.size) cacheUrl.searchParams.set("players", [...userPlayers].sort().join(","));
	else cacheUrl.searchParams.delete("players");
	if (mutedDefaults.size) cacheUrl.searchParams.set("muted", [...mutedDefaults].sort().join(","));
	else cacheUrl.searchParams.delete("muted");
	if (userPlayerBsky.length) cacheUrl.searchParams.set("playerBsky", [...userPlayerBsky].sort().join(","));
	else cacheUrl.searchParams.delete("playerBsky");
	if (caps.size) cacheUrl.searchParams.set("caps", [...caps].sort().join(","));
	else cacheUrl.searchParams.delete("caps");
	if (hiddenShows.size) cacheUrl.searchParams.set("shows", [...hiddenShows].sort().join(","));
	else cacheUrl.searchParams.delete("shows");
	if (addedShows.size) cacheUrl.searchParams.set("addShows", [...addedShows].sort().join(","));
	else cacheUrl.searchParams.delete("addShows");
	const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");

	let cards: unknown[];
	try {
		// Three sources: reporters + league outlets (always) + the requested clubs'
		// own posts. Per-handle failures are isolated inside blueskyCardsFor, so a
		// single dead account can't trip the stale/502 fallback — that's reserved for
		// a total Bluesky outage.
		// Layering: active defaults = curated list minus the user's muted toggles. A user-added
		// handle that is ALSO an active default is superseded (served filtered, once); if the
		// default is muted, the user add wins and serves unfiltered below.
		const activeDefaults = (await loadFeedHandles(env)).filter((h) => !mutedDefaults.has(h.handle.toLowerCase()));
		const activeDefaultSet = new Set(activeDefaults.map((h) => h.handle.toLowerCase()));
		// Phase 3 "make it yours": the user's own-added Bluesky reporters, fetched alongside
		// the curated set (per-handle failures isolated in blueskyCardsFor).
		const userReporterHandles: FeedHandle[] = userHandles
			.filter((h) => !activeDefaultSet.has(h.toLowerCase()))
			.map((h) => ({ handle: h, kind: "reporter" }));
		// TWO WAVES, deliberately sequential (2026-08-16): workerd caps ~6 concurrent outbound
		// connections per invocation, so 16 parallel Bluesky fetches starve the lane queue for
		// everything behind them — during a Bluesky degradation that made a 0.6s RSS fetch
		// "time out" from queueing alone. News + the KV snapshot go FIRST (fast, small); the
		// Bluesky wave follows with its hang bound, so a Bluesky incident degrades ONLY the
		// Bluesky sources and the rest of the feed always arrives.
		// Social sources snapshot (Club Beat + News outlets): ONE read, refreshed off-path every 4h.
		// Podcasts snapshot only when the client is podcast-capable (build 43 sends no caps).
		const sourcesSnap = await readSourcesSnapshot(env, ctx);
		const podcastsSnap = caps.has("podcast") ? await readPodcastsSnapshot(env, ctx) : null;
		// Curated reporter + league Bluesky: READ from the 15-min snapshot (judged as posts came in).
		const bskySnap = await readBlueskySnapshot(env, ctx);
		if (!bskySnap) {
			emitDiagCoalesced(env, ctx, "blueskySnapshotMissing", "curated Bluesky snapshot missing — requesting a rebuild", "/feed");
			if (Date.now() - blueskyKickAt > 60_000) {
				blueskyKickAt = Date.now();
				ctx.waitUntil(triggerBlueskyRefresh(env, ctx, true).catch(() => {}));
			}
		} else if (Date.now() - bskySnap.at > SOCIAL_BLUESKY_STALE_MS) {
			emitDiagCoalesced(env, ctx, "blueskySnapshotStale", `curated Bluesky snapshot ${Math.round((Date.now() - bskySnap.at) / 60000)} min old`, "/feed");
		}
		const [newsCards, social, beatCards] = await Promise.all([
			// News (B1): outlet items (snapshot) -> Haiku NWSL-gate + team-tag + followed-team
			// filter -> capped OG-enrich -> newsArticle cards. Self-isolating; failures yield [].
			buildNewsCards(teams, env, ctx, sourcesSnap),
			// Social (B3b): the cron-built IG snapshot; here we take the player clips
			// (placement "feed") for the followed teams PLUS the user's followed cross-team
			// players. (Club-official Bluesky was retired from the Feed 2026-08.)
			readSocialCards(env),
			// Club Beat (2026-09-30): club-dedicated coverage for the FOLLOWED clubs only, already
			// stamped to its club in the snapshot - zero upstream fetches here.
			buildBeatCards(teams, env, ctx, sourcesSnap),
		]);
		// 2c: the USER's own player-Bluesky adds (the add-flow's reporter|player pick). NO Haiku.
		// ⚠️ DEFAULT player-Bluesky discovery/serving was DROPPED (owner 2026-08-17): the backfill
		// sweep proved almost no players are really on Bluesky (the name-matches were impersonation
		// squats) — 1-2 default bsky players across 16 clubs would read as broken, not thorough,
		// and bsky identity is far harder to verify than IG. Players = IG-only for DEFAULTS;
		// user adds remain free to include player bsky (their explicit choice).
		const userPlayerBskyHandles: FeedHandle[] = userPlayerBsky.map((h) => ({ handle: h, kind: "player" }));

		// Old builds only: their added accounts, fetched live as before (never Haiku). New builds send none.
		const [rawUserReporters, rawUserPlayerBsky] = await Promise.all([
			userReporterHandles.length ? buildBlueskyCards(userReporterHandles, env, ctx) : Promise.resolve([]),
			userPlayerBskyHandles.length ? buildBlueskyCards(userPlayerBskyHandles, env, ctx) : Promise.resolve([]),
		]);
		// Curated reporter + league Bluesky, already Haiku-judged in the snapshot → per-team keep/tag here,
		// then the per-account-per-day-per-club flood guard (curated content only).
		const socialBluesky = capCuratedPerDayPerClub(curatedBlueskyCards(bskySnap, activeDefaults, teams));
		// ⚠️ COST FIREWALL (owner design, 2b): user-added handles NEVER touch Haiku. The user
		// chose to follow them — show everything, unfiltered (that's the value of a personal
		// add; the curated default list is the filtered experience). This bounds Haiku spend
		// to the owner-curated defaults no matter how many handles users add. `userAdded`
		// marks the cards for the app's layering logic.
		const userReporterCards = rawUserReporters.map((c) => ({ ...(c as Record<string, unknown>), userAdded: true }));
		const userPlayerBskyCards = rawUserPlayerBsky.map((c) => ({ ...(c as Record<string, unknown>), userAdded: true }));
		const playerSocial = socialFor(social, teams, new Set(["feed"]), userPlayers);
		// Podcasts (podcast-capable clients only): episode cards from the hourly snapshot (zero fetches).
		const podcastCards = buildPodcastCards(podcastsSnap, teams, hiddenShows, addedShows, Date.now());
		// Club Beat's Bluesky voices are curated too → the same daily guard (its articles have no handle).
		const guardedBeat = capCuratedPerDayPerClub(beatCards as Record<string, unknown>[]);
		cards = [...socialBluesky, ...userReporterCards, ...newsCards, ...guardedBeat, ...playerSocial, ...userPlayerBskyCards, ...podcastCards].sort(
			byTimestampDesc,
		);
		// Collapse identical-text duplicates (bot double-posts), keeping the freshest copy. No blanket
		// per-account count cap any more (owner 2026-10-08: show everything in the window; the only count
		// limit is the curated flood guard above). User adds, player IG and podcasts are never count-capped.
		cards = dedupeByContent(cards);
		// One picture per account on every Bluesky card, including ones stored before avatars existed.
		const snapCards = Object.values(bskySnap?.handles ?? {}).flatMap((h) => h.items.map((i) => i.card));
		cards = stampAuthorAvatars(cards, snapCards);
	} catch {
		return serveStaleOr502(env, ctx, cache, cacheKey, url.pathname);
	}

	const headers = new Headers();
	headers.set("Content-Type", "application/json");
	headers.set("Cache-Control", `public, max-age=${FEED_TTL}`);

	const toCache = new Response(JSON.stringify(cards), { status: 200, headers });
	ctx.waitUntil(cache.put(cacheKey, toCache.clone()));
	return withCacheStatus(toCache, "MISS");
}

/** GET /feed/players — the DIRECTORY of the featured players (Phase 3 "Follow players").
 *  The app only receives followed-team player cards on /feed, so it needs this to browse
 *  them all + follow across team lines. Served from the LIVE player list (KV overlay the
 *  self-tuning routine maintains, seed until then) so it's always fresh and the app stays
 *  thin. `id` is the IG handle — the stable key the app sends back in /feed's `players` param. */
async function handlePlayerDirectory(env: Env): Promise<Response> {
	const players = (await loadPlayerSocial(env)).map((p) => ({ id: p.ig, name: p.name, team: p.abbr }));
	const headers = new Headers({ "Content-Type": "application/json" });
	headers.set("Cache-Control", "public, max-age=3600"); // 1h edge cache; routine changes land within the hour
	return new Response(JSON.stringify(players), { status: 200, headers });
}

/** GET /feed/validate-reporter?handle=… — Phase 3 "Add a reporter". Confirms a Bluesky
 *  account resolves on the keyless API, and whether it has NWSL-relevant posts recently (the
 *  same Haiku gate the feed uses, run over the full team set so any NWSL post counts — user-
 *  added handles are never team-scoped). `found` = the account resolves; `hasNWSLPosts` = at
 *  least one recent post survived the gate. Never throws to the caller — a bad handle returns
 *  { found: false }. */
async function handleValidateReporter(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const raw = url.searchParams.get("handle")?.trim().toLowerCase().replace(/^@/, "") ?? "";
	if (!raw) return jsonResponse({ found: false }, 200);
	// The one place a USER-TYPED handle reaches Haiku (the add-a-reporter NWSL check) → bounded
	// (2026-10-08): one answer per handle per 24h from the edge cache, and the per-IP ingest limiter.
	const cache = caches.default;
	const cacheKey = new Request(`https://validate.internal/reporter?h=${encodeURIComponent(raw)}`, { method: "GET" });
	const hit = await cache.match(cacheKey);
	if (hit) return hit;
	if (await overIngestLimit(request, env, "validate-reporter")) {
		return jsonResponse({ found: false, error: "rate_limited" }, 429);
	}
	let feed: BskyItem[];
	try {
		feed = await bskyAuthorFeed(raw, POSTS_PER_HANDLE);
	} catch {
		return jsonResponse({ found: false }, 200); // account doesn't resolve
	}
	// The handle OWNER's name — never a reposted author's. A repost item (`reason` set) carries the
	// ORIGINAL poster under post.author, so the old first-item lookup returned whoever they last
	// reposted (2026-10-01: Theo Lloyd-Hughes read as "Alison Gale"). Prefer an own post, then any
	// non-repost, then the bare handle.
	const own =
		feed.find((it) => !it.reason && it.post?.author?.handle?.toLowerCase() === raw) ??
		feed.find((it) => !it.reason && it.post?.author);
	const displayName = own?.post?.author?.displayName || raw;
	const cards = feed
		.filter((it) => !it.reason && it.post?.record?.text)
		.map((it) => mapBskyPost(it.post as BskyPost, { handle: raw, kind: "reporter" }))
		.filter(Boolean);
	const kept = cards.length ? await classifySocialBluesky(cards, [...NEWS_TEAM_ABBR_SET], env, ctx) : [];
	const res = jsonResponse({ found: true, displayName, handle: `@${raw}`, hasNWSLPosts: kept.length > 0 }, 200);
	const toCache = new Response(res.clone().body, res);
	toCache.headers.set("Cache-Control", "public, max-age=86400");
	ctx.waitUntil(cache.put(cacheKey, toCache));
	return res;
}

/** Build cards for a set of Bluesky handles (per-handle failures isolated). */
async function buildBlueskyCards(handles: FeedHandle[], env?: Env, ctx?: ExecutionContext): Promise<unknown[]> {
	const per = await Promise.all(handles.map((h) => blueskyCardsFor(h, env, ctx)));
	return per.flat();
}

/** Fetch one account's recent OWN posts (reposts dropped) and map them to
 *  ContentCards. A single handle failing yields [] — isolated like /team-videos'
 *  per-team try/catch — so one dead account never sinks the whole response. */
async function blueskyCardsFor(h: FeedHandle, env?: Env, ctx?: ExecutionContext): Promise<unknown[]> {
	try {
		const feed = await bskyAuthorFeed(h.handle, POSTS_PER_HANDLE);
		return feed
			// A repost carries a `reason`; drop it so we don't attribute someone
			// else's post to this account. Also require post text.
			.filter((it) => !it.reason && it.post?.record?.text)
			.map((it) => mapBskyPost(it.post as BskyPost, h))
			.filter(Boolean);
	} catch (e) {
		// Hang-bound tripped: this handle sits out THIS refresh only (retried fresh next
		// cycle) — diag'd so a repeat-offender upstream is visible, never silently skipped.
		if (isTimeout(e) && env && ctx) emitDiag(env, ctx, "feedUpstreamTimeout", `bsky:${h.handle}`);
		else if (isSubrequestCap(e) && env && ctx) emitDiag(env, ctx, "subrequestCapHit", `bsky:${h.handle}`);
		return [];
	}
}

/** Minimal shapes for the AT-Proto getAuthorFeed response we read. */
interface BskyItem {
	reason?: unknown;
	post?: BskyPost;
}
interface BskyPost {
	uri?: string;
	author?: { handle?: string; displayName?: string; avatar?: string };
	record?: { text?: string; createdAt?: string };
	embed?: { $type?: string; [k: string]: unknown };
	likeCount?: number;
	repostCount?: number;
}

/** getAuthorFeed for one actor, recent own-and-repost posts (we filter reposts). */
async function bskyAuthorFeed(actor: string, limit: number): Promise<BskyItem[]> {
	const u = new URL(`${BSKY_PUBLIC}/app.bsky.feed.getAuthorFeed`);
	u.searchParams.set("actor", actor);
	u.searchParams.set("limit", String(limit));
	u.searchParams.set("filter", "posts_no_replies");
	const r = await fetchBounded(u.toString(), {
		headers: { "User-Agent": BSKY_UA, Accept: "application/json" },
	});
	if (!r.ok) throw new Error(`bsky getAuthorFeed ${r.status}`);
	const json = (await r.json()) as { feed?: BskyItem[] };
	return json.feed ?? [];
}

/** One Bluesky post → ContentCard JSON. Returns null for a post we can't key or
 *  date (skip rather than emit a card that would mis-sort to "now"). `undefined`
 *  fields are dropped by JSON.stringify, which the Swift decoder reads as nil. */
function mapBskyPost(post: BskyPost, h: FeedHandle): unknown | null {
	const uri = post.uri;
	const handle = post.author?.handle;
	// Bluesky emits fractional-second ISO ("…653Z"); the app's strict .iso8601
	// decoder rejects that, so normalize to "…Z" (the exact bug that silently
	// drops a whole batch to seed — see live-feed-plan "Finding").
	const created = isoNoFraction(post.record?.createdAt);
	if (!uri || !handle || !created) return null;

	const rkey = uri.split("/").pop();
	const image = extractBskyImage(post.embed);

	return {
		id: `bsky-${rkey}`,
		layout: "blueskyReporter",
		platform: "bluesky",
		// Source class for the app's Feed chips. Player-kind (2c) = a player's OWN Bluesky —
		// the trusted fast path like player IG: NEVER Haiku-classified (owner law).
		sourceType: h.kind === "league" ? "league" : h.kind === "player" ? "player" : "reporter",
		// Reporters + league outlets are league-wide (no team tag of their own; Haiku
		// team-tags + scopes them downstream). A DEFAULT player's card carries her club
		// (server already scoped it to followed teams); user adds stay league-wide-relevant.
		placement: "feed",
		teamAbbreviation: h.kind === "player" ? h.abbr : undefined,
		isLeague: h.kind !== "player" || !h.abbr,
		playerId: h.kind === "player" ? h.playerId : undefined,
		authorName: post.author?.displayName || handle,
		// The account's profile picture (Social card avatar, 2026-10-13). Rides the same getAuthorFeed response —
		// no extra fetch. https only; absent → the app's symbol fallback.
		authorAvatarURL: httpsOnly(post.author?.avatar),
		handle: `@${handle}`,
		bodyText: post.record?.text,
		thumbnailURL: image,
		igFallback: false,
		likes: post.likeCount,
		reposts: post.repostCount,
		timestamp: created,
		url: `https://bsky.app/profile/${handle}/post/${rkey}`,
		ctaLabel: "View on Bluesky",
	};
}

/** Best preview image off a post embed (images → video thumb → external link
 *  card → recordWithMedia's media). Undefined when there's nothing visual. */
function extractBskyImage(embed?: { $type?: string; [k: string]: unknown }): string | undefined {
	if (!embed) return undefined;
	switch (embed.$type) {
		case "app.bsky.embed.images#view": {
			const imgs = embed.images as Array<{ thumb?: string }> | undefined;
			return imgs?.[0]?.thumb;
		}
		case "app.bsky.embed.video#view":
			return embed.thumbnail as string | undefined;
		case "app.bsky.embed.external#view": {
			const ext = embed.external as { thumb?: string } | undefined;
			return ext?.thumb;
		}
		case "app.bsky.embed.recordWithMedia#view":
			return extractBskyImage(embed.media as { $type?: string } | undefined);
		default:
			return undefined;
	}
}

// ---------------------------------------------------------------------------
// Haiku relevance / no-hot-takes filter (Step 2).
// ---------------------------------------------------------------------------

interface SocialVerdict {
	id: string;
	isNWSL: boolean;
	teams: string[];
	leagueNews: boolean;
}
type FeedCard = {
	id?: string;
	handle?: string;
	bodyText?: string;
	teamAbbreviation?: string;
	isLeague?: boolean;
	sourceType?: string; // "club" | "league" | "reporter" | "player" | "news" — gates reporter vs league
};

/**
 * The shared keep/tag/drop rule for the Haiku-classified feed buckets (social
 * Bluesky + news). Given a verdict (or undefined when unjudged) and the requested
 * followed teams:
 *  - non-NWSL → drop;
 *  - tagged to specific team(s) → keep ONLY if one is followed (return its abbr so
 *    the caller colors/labels the card), else drop (someone else's team);
 *  - no team → keep as league-wide ONLY if it clears the league-news bar
 *    (`requireLeagueNews`); otherwise drop.
 * `failClosed` decides an UNJUDGED item (KV miss + Haiku outage/no key): social
 * fails CLOSED (drop the leak, per owner); news fails OPEN (keep league-wide,
 * staying resilient). A kept item with no `abbr` is league-wide (caller sets
 * isLeague true).
 */
export function decideFeedItem(
	v: { isNWSL: boolean; teams: string[]; leagueNews?: boolean } | undefined,
	followed: Set<string>,
	opts: { requireLeagueNews: boolean; failClosed: boolean },
): { keep: boolean; abbr?: string } {
	if (!v) return opts.failClosed ? { keep: false } : { keep: true };
	if (!v.isNWSL) return { keep: false };
	const tagged = (v.teams ?? []).filter((t) => NEWS_TEAM_ABBR_SET.has(t));
	if (tagged.length > 0) {
		const hit = tagged.filter((t) => followed.has(t));
		return hit.length > 0 ? { keep: true, abbr: hit[0] } : { keep: false };
	}
	if (opts.requireLeagueNews && !v.leagueNews) return { keep: false };
	return { keep: true }; // genuinely league-wide
}

/** Keep at most `max` posts per author handle (cards arrive newest-first, so this
 *  keeps the freshest few) — a free cap so one prolific account can't flood the
 *  feed. Cards without a handle pass through. */
function capPerHandle(cards: unknown[], max: number): unknown[] {
	const counts = new Map<string, number>();
	return (cards as FeedCard[]).filter((c) => {
		if (!c.handle) return true;
		const n = (counts.get(c.handle) ?? 0) + 1;
		counts.set(c.handle, n);
		return n <= max;
	});
}

// ---------------------------------------------------------------------------
// B3b — Social cards (IG via Apify).
//
// The CRON builds the full snapshot (every club + player, both platforms) and
// stores it in KV (SOCIAL_CACHE_KEY); /feed and /team-videos only READ + filter
// it. We never scrape on a user request — a ~50-account sync run is far too slow
// for the request path and would risk a Worker timeout; the cron has a generous
// budget and pins Apify to ~1 run/day. The two actors + the handle map are the
// SOCIAL_* constants / CLUB_HANDLES + loadPlayerSocial above. Mappers are exported for unit tests.
// ---------------------------------------------------------------------------

/** Normalize an ISO string OR a unix timestamp (seconds or ms) to the app's
 *  strict "…Z" ISO8601 (no fractional seconds). Undefined when unparseable —
 *  IG actors vary (ISO string vs unix), and a card with no timestamp is
 *  dropped rather than mis-sorted to "now". */
function isoFromAny(v: unknown): string | undefined {
	if (typeof v === "number" && Number.isFinite(v)) {
		const ms = v > 1e12 ? v : v * 1000; // a value below ~1e12 is seconds, not ms
		return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
	}
	if (typeof v === "string") return isoNoFraction(v);
	return undefined;
}

/** A finite number, else undefined (so a missing count drops to nil app-side). */
function numOrUndef(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Run an Apify actor synchronously and return its dataset items (cron-only —
 *  a sync run is slow). Throws on non-2xx so the caller can isolate one platform's
 *  failure from the other. */
/** One Apify Instagram post → a `socialVideo` ContentCard, or null if unusable.
 *  Field names are the sones/instagram-posts-scraper-lowcost output (snake_case,
 *  verified live): `code` (shortcode), `taken_at` (unix s), `caption.text`,
 *  `image_url`, `post_url`, `like_count`. Fallbacks kept for the apify-standard
 *  names in case the actor is ever swapped. `placement` routes the card
 *  (club → Home, player → Feed). */
export function mapApifyInstagram(raw: unknown, h: SocialHandle): unknown | null {
	const item = raw as Record<string, unknown>;
	const code = (item.code ?? item.shortCode ?? item.shortcode) as string | undefined;
	const url =
		(item.post_url as string | undefined) ??
		(item.url as string | undefined) ??
		(code ? `https://www.instagram.com/p/${code}/` : undefined);
	const ts = isoFromAny(item.taken_at ?? item.timestamp ?? item.takenAtTimestamp);
	if (!url || !ts) return null;

	const image =
		(item.image_url as string | undefined) ??
		(item.displayUrl as string | undefined) ??
		(item.thumbnailUrl as string | undefined);
	const rawCaption = item.caption;
	const caption =
		typeof rawCaption === "string"
			? rawCaption
			: ((rawCaption as { text?: string } | undefined)?.text ?? (item.text as string | undefined));

	return {
		id: `ig-${code ?? hashId(url)}`,
		layout: "socialVideo",
		platform: "instagram",
		placement: h.kind === "team" ? "home" : "feed",
		// Source class for the app's Feed chips (Clubs vs Players — both are
		// socialVideo/IG, so the layout alone can't tell them apart).
		sourceType: h.kind === "team" ? "club" : "player",
		teamAbbreviation: h.abbr,
		isLeague: false,
		authorName: h.name,
		handle: `@${h.handle}`, // only used by capPerHandle; footer shows authorName
		bodyText: caption || undefined,
		thumbnailURL: typeof image === "string" ? image : undefined,
		igFallback: false,
		likes: numOrUndef(item.like_count ?? item.likesCount ?? item.likeCount),
		timestamp: ts,
		url,
		ctaLabel: "Open in Instagram",
	};
}

/** One Apify TikTok video → a `socialVideo` ContentCard, or null if unusable.
 *  Output shape is the clockworks/tiktok-scraper documented fields. */
export function mapApifyTikTok(raw: unknown, h: SocialHandle): unknown | null {
	const item = raw as Record<string, unknown>;
	const url = (item.webVideoUrl as string | undefined) ?? (item.url as string | undefined);
	const ts = isoFromAny(item.createTimeISO ?? item.createTime);
	if (!url || !ts) return null;

	const vid = url.split("/").filter(Boolean).pop();
	const videoMeta = item.videoMeta as { coverUrl?: string } | undefined;
	const cover = videoMeta?.coverUrl ?? (item.cover as string | undefined);
	const text = item.text;

	return {
		id: `tt-${vid ?? hashId(url)}`,
		layout: "socialVideo",
		platform: "tiktok",
		placement: h.kind === "team" ? "home" : "feed",
		teamAbbreviation: h.abbr,
		isLeague: false,
		authorName: h.name,
		handle: `@${h.handle}`,
		bodyText: typeof text === "string" ? text || undefined : undefined,
		thumbnailURL: typeof cover === "string" ? cover : undefined,
		igFallback: false,
		likes: numOrUndef(item.diggCount),
		timestamp: ts,
		url,
		ctaLabel: "Open in TikTok",
	};
}

/** One Bright Data Instagram post → a `socialVideo` ContentCard, or null if unusable.
 *  Field names are the BD Instagram Posts dataset output (`url`, `description`,
 *  `date_posted`, `photos` [array], `user_posted`, `shortcode`, `likes`); fallbacks kept
 *  for schema drift. SAME card shape as mapApifyInstagram — the app can't tell (and must
 *  not care) which service scraped a card. */
export function mapBrightDataInstagram(raw: unknown, h: SocialHandle): unknown | null {
	const item = raw as Record<string, unknown>;
	const code = (item.shortcode ?? item.post_id) as string | undefined;
	const url = (item.url as string | undefined) ?? (code ? `https://www.instagram.com/p/${code}/` : undefined);
	const ts = isoFromAny(item.date_posted ?? item.timestamp);
	if (!url || !ts) return null;

	const photos = item.photos;
	const image =
		(Array.isArray(photos) ? (photos[0] as string | undefined) : undefined) ??
		(item.display_url as string | undefined) ??
		(item.thumbnail as string | undefined);
	const caption = (item.description ?? item.caption) as string | undefined;

	return {
		id: `ig-${code ?? hashId(url)}`,
		layout: "socialVideo",
		platform: "instagram",
		placement: h.kind === "team" ? "home" : "feed",
		sourceType: h.kind === "team" ? "club" : "player",
		teamAbbreviation: h.abbr,
		isLeague: false,
		authorName: h.name,
		handle: `@${h.handle}`, // only used by capPerHandle; footer shows authorName
		bodyText: typeof caption === "string" ? caption || undefined : undefined,
		thumbnailURL: typeof image === "string" ? image : undefined,
		igFallback: false,
		likes: numOrUndef(item.likes ?? item.like_count),
		timestamp: ts,
		url,
		ctaLabel: "Open in Instagram",
	};
}

/** POST /brightdata-webhook — Bright Data's push delivery for the async player scrape.
 *  Auth: BD echoes BD_WEBHOOK_SECRET verbatim in the Authorization header (the trigger's
 *  `auth_header` param); anything else 403s. Maps items → cards → writes the PLAYER
 *  snapshot key (empty result keeps last-good). NO SILENT FAILURES: bad auth, unparseable
 *  body, and billed-but-empty handles (they eat the free 5k quota) all emit diag. */
export async function handleBrightDataWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const secret = env.BD_WEBHOOK_SECRET;
	if (request.method !== "POST" || !secret || request.headers.get("Authorization") !== secret) {
		emitDiag(env, ctx, "bdWebhookAuth", `rejected ${request.method}`);
		return new Response("forbidden", { status: 403 });
	}
	let items: unknown[];
	try {
		const body = (await request.json()) as unknown;
		items = Array.isArray(body) ? body : (((body as { data?: unknown[] } | null)?.data as unknown[] | undefined) ?? []);
	} catch {
		emitDiag(env, ctx, "bdWebhookBadBody", "unparseable JSON");
		return new Response("bad body", { status: 400 });
	}

	const clubs = CLUB_HANDLES;
	const byUser = new Map(clubs.map((h) => [h.handle.toLowerCase(), h]));
	const seen = new Set<string>();
	const cards = items
		.map((it) => {
			// BD keys the account on `user_posted`; the original input URL is a fallback.
			const rec = it as { user_posted?: string; user_username?: string; input?: { url?: string } };
			const fromInput = /instagram\.com\/([^/?]+)/.exec(rec.input?.url ?? "")?.[1];
			const user = String(rec.user_posted ?? rec.user_username ?? fromInput ?? "").toLowerCase();
			const h = byUser.get(user);
			if (!h) return null;
			seen.add(user);
			return mapBrightDataInstagram(it, h);
		})
		.filter(Boolean) as unknown[];

	// A handle with no delivered posts was still billed a record — flag it so a renamed/
	// dead account can't silently drain the free quota run after run.
	const missing = clubs.filter((h) => !seen.has(h.handle.toLowerCase()));
	if (missing.length > 0 && cards.length > 0) {
		emitDiag(env, ctx, "bdHandleEmpty", `${missing.length} clubs: ${missing.map((h) => h.handle).slice(0, 5).join(",")}`);
	}

	const kept = await writeSideOrKeepLastGood(env, ctx, SOCIAL_CLUB_KEY, cards, "club");
	return new Response(JSON.stringify({ received: items.length, cards: cards.length, kept }), {
		headers: { "Content-Type": "application/json" },
	});
}

/** Apify Instagram dataset items → cards. Matches each item to a handle by the account the actor scraped
 *  (`scraped_username`; older actor names as fallbacks) and maps it with mapApifyInstagram. Returns the
 *  cards plus the handles that delivered nothing (a renamed/deleted/private handle yields zero cards
 *  silently otherwise). Used by the Apify webhook; the actor itself runs async (startApifyRun).
 *  TikTok stays DEFERRED (owner: IG-only) — re-enable = a second actor run + mapApifyTikTok. */
export function mapApifyItems(items: unknown[], handles: SocialHandle[]): { cards: unknown[]; missing: SocialHandle[] } {
	const igHandles = handles.filter((h) => h.platform === "instagram");
	const igByUser = new Map(igHandles.map((h) => [h.handle.toLowerCase(), h]));
	const seen = new Set<string>();
	const cards = items
		.map((it) => {
			const rec = it as { scraped_username?: string; ownerUsername?: string; user?: { username?: string } };
			const user = String(rec.scraped_username ?? rec.user?.username ?? rec.ownerUsername ?? "").toLowerCase();
			const h = igByUser.get(user);
			if (!h) return null;
			seen.add(user);
			return mapApifyInstagram(it, h);
		})
		.filter(Boolean) as unknown[];
	return { cards, missing: igHandles.filter((h) => !seen.has(h.handle.toLowerCase())) };
}

// ── Social feed IMAGE MODERATION wiring ────────────────────────────────────────────────
// The image-safety backstop lives in ./social-moderation.ts (isolated + unit-tested); here we supply
// the platform deps. ⚠️ BACKEND-ONLY image fetch: for the CPU-cheap safety check we fetch a SMALL,
// RESIZED copy via images.weserv.nl (a free image-resize CDN) — NOT the full image. Why: the model
// requires converting the image to a JS number-array, and doing that on a full ~800KB IG image blows the
// Workers FREE-tier 10ms CPU budget (live-proven: exceededCpu). weserv resizes on THEIR infra (~800KB →
// ~13KB), so our conversion is trivial and the batch can be large. The APP still displays the full-size
// URL from the snapshot — weserv is never shown to users, only used to classify. It's a new external
// dependency, but confined to moderation, touches only a PUBLIC image, and FAILS OPEN (weserv down →
// null → card left unjudged, retried next tick). Cloudflare's own Image Resizing would avoid it but is a
// PAID feature — off the table on Free.
const IMAGE_FETCH_MAX_BYTES = 2_000_000; // resized thumbs are ~10-30KB; cap well below the raw as a guard
const MOD_RESIZE_PX = 256; // moderation-only downscale — plenty of detail to detect nudity/gore, tiny to convert
async function fetchImageBytes(url: string): Promise<Uint8Array | null> {
	try {
		const small = `https://images.weserv.nl/?url=${encodeURIComponent(url)}&w=${MOD_RESIZE_PX}&output=jpg`;
		const r = await fetchBounded(small, { headers: { Accept: "image/*" } });
		if (!r.ok) return null;
		const buf = await r.arrayBuffer();
		if (buf.byteLength > IMAGE_FETCH_MAX_BYTES) return null;
		return new Uint8Array(buf);
	} catch {
		return null; // any fetch/resize failure → null → caller fails open (leaves the card unjudged)
	}
}

// The approve allowlist: post URLs the owner judged safe after a false-positive drop. Stored as ONE KV
// key (a JSON array — approvals are rare), so a moderation pass reads it once, not per card.
const MOD_APPROVED_KEY = "imgmod:approved";
async function loadModApproved(env: Env): Promise<Set<string>> {
	try {
		const arr = (await env.FEED_TAGS.get(MOD_APPROVED_KEY, "json")) as string[] | null;
		return new Set(Array.isArray(arr) ? arr : []);
	} catch {
		return new Set(); // fail open: no allowlist → just means approved posts might re-drop until re-approved
	}
}

// Keep only the freshest few posts per player in the SNAPSHOT (measured 10/08: no player posts more than 4 a week).
// Storing/moderating more than this is pure waste — trimming shrinks the moderation universe ~3x so a
// cold backlog clears in a few hours, not a day, and keeps the snapshot small.
const MODERATE_KEEP_PER_HANDLE = 4;

// Moderation only runs in a ~2h window right after the every-other-day scrape (`0 12 */2 * *` UTC), then
// idles the rest of the day so it isn't burning KV reads 24/7. Steady-state = only a few dozen NEW posts
// per scrape, which clear well inside 2h; the one-time backlog is already done. Outside the window the tick
// returns BEFORE any KV read. (If we ever move the scrape time, update MOD_WINDOW_START_UTC_HOUR to match.)
const MOD_WINDOW_START_UTC_HOUR = 12; // = the scrape cron hour
const MOD_WINDOW_HOURS = 2;

/** Decoupled moderation pass — runs EVERY 5-min tick. Handles ONE pool per tick (whichever still has
 *  unjudged images, A first) to bound CPU/subrequests on the FREE tier: it (1) trims the pool to the
 *  freshest MODERATE_KEEP_PER_HANDLE/player, (2) classifies up to IMGMOD_BATCH not-yet-judged images, and
 *  (3) writes the snapshot back once if anything changed. Fully-judged pools cost just a read (idle-skip).
 *  No scrape → no Apify. Drops → Supabase log. */
export async function moderateSnapshotTick(env: Env, ctx: ExecutionContext): Promise<void> {
	if (!env.AI) return; // no binding → nothing to classify
	// Only run in the ~2h window after the scrape; outside it, return BEFORE any KV read (idle = ~free).
	const hourUTC = new Date().getUTCHours();
	if (hourUTC < MOD_WINDOW_START_UTC_HOUR || hourUTC >= MOD_WINDOW_START_UTC_HOUR + MOD_WINDOW_HOURS) return;
	let approved: Set<string> | null = null;
	for (const pool of ["A", "B"] as const) {
		const key = poolKey(pool);
		// Re-puts keep the scrape's write stamp (metadata) — otherwise a moderation pass would erase it and
		// the 15:00 retry check would re-scrape a pool that landed fine.
		const got = await env.FEED_TAGS.getWithMetadata<SnapshotStamp>(key, "json");
		const raw = got.value as unknown[] | null;
		const meta = got.metadata ?? undefined;
		if (!raw || raw.length === 0) continue;
		// Trim to the serve-relevant freshest few per handle (sort newest-first, then cap).
		const trimmed = capPerHandle([...raw].sort(byTimestampDesc), MODERATE_KEEP_PER_HANDLE);
		let changed = trimmed.length !== raw.length;
		const anyUnjudged = trimmed.some((c) => { const x = c as { thumbnailURL?: string; mod?: string }; return !!x.thumbnailURL && x.mod !== "ok"; });
		if (!anyUnjudged) { // pool fully judged — persist a trim if we made one, then try the other pool
			if (changed) await env.FEED_TAGS.put(key, JSON.stringify(trimmed), { expirationTtl: POOL_SNAPSHOT_TTL, metadata: meta });
			continue;
		}
		if (!approved) approved = await loadModApproved(env);
		const res = await moderateSnapshotBatch(trimmed, approved, IMGMOD_BATCH, {
			ai: env.AI,
			fetchImageBytes,
			diag: (kind, detail) => emitDiag(env, ctx, kind, detail),
			onDrop: (rec) => recordModerationDrop(env, ctx, { ...rec, pool }),
		});
		if (res.changed || changed) await env.FEED_TAGS.put(key, JSON.stringify(res.cards), { expirationTtl: POOL_SNAPSHOT_TTL, metadata: meta });
		return; // one pool per tick — the next tick (≤5 min) picks up the other / the remainder
	}
}

/** Kick one moderation pass in the ModerationRunner Durable Object during the post-scrape window — one fast
 *  RPC that only arms the DO's alarm, so the pass gets the DO's 30 s CPU and the tick never waits on it
 *  (src/moderation-runner.ts). No binding → the old inline path. */
async function triggerModerationTick(env: Env, ctx: ExecutionContext): Promise<void> {
	if (!env.AI) return;
	const hourUTC = new Date().getUTCHours();
	if (hourUTC < MOD_WINDOW_START_UTC_HOUR || hourUTC >= MOD_WINDOW_START_UTC_HOUR + MOD_WINDOW_HOURS) return;
	await kickModeration(env, ctx);
}

async function kickModeration(env: Env, ctx: ExecutionContext): Promise<void> {
	const ns = env.MODERATION_RUNNER;
	if (!ns) {
		await moderateSnapshotTick(env, ctx);
		return;
	}
	await (ns.get(ns.idFromName("moderation")) as unknown as { kick(): Promise<{ armed: boolean }> }).kick();
}

/** Write one reviewable moderation-drop row to Supabase (fire-and-forget, via ctx.waitUntil). Uses the
 *  SECURITY DEFINER RPC `record_moderation_drop` (house convention). No-ops when Supabase is unset; a
 *  non-2xx only emits a diag — a log failure must never block the scrape. Backs the admin Moderation tab. */
function recordModerationDrop(env: Env, ctx: ExecutionContext, rec: { postId: string; postUrl: string; imageUrl: string; name: string; handle: string; reason: string; pool: string }): void {
	const sb = env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string };
	if (!sb.SUPABASE_URL || !sb.SUPABASE_SERVICE_ROLE_KEY) return;
	const base = sb.SUPABASE_URL.replace(/\/$/, ""), svcKey = sb.SUPABASE_SERVICE_ROLE_KEY;
	ctx.waitUntil((async () => {
		try {
			const r = await fetch(`${base}/rest/v1/rpc/record_moderation_drop`, {
				method: "POST",
				headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, "Content-Type": "application/json" },
				body: JSON.stringify({ p_post_id: rec.postId, p_post_url: rec.postUrl, p_image_url: rec.imageUrl, p_player_name: rec.name, p_handle: rec.handle, p_reason: rec.reason, p_pool: rec.pool }),
			});
			if (!r.ok) emitDiag(env, ctx, "moderationDropLogFail", `record_moderation_drop ${r.status}`);
		} catch (e) {
			emitDiag(env, ctx, "moderationDropLogFail", String((e as Error)?.message ?? e).slice(0, 60));
		}
	})());
}

/** Cron/manual-refresh entry (ASYNC since 2026-10-20 — src/ig-scrape.ts header has the incident).
 *  (1) Bright Data's club scrape is triggered FIRST, so Home's club posts never depend on the player side;
 *  (2) the Apify player run for one pool is STARTED with a completion webhook, and this returns. The
 *  results land at /brightdata-webhook and /apify-webhook in their own invocations. The pool marker moves
 *  only when /apify-webhook SAVES the pool, so a dead run is retried (15:00 check) instead of skipped. */
async function startSocialScrape(env: Env, ctx?: ExecutionContext, opts?: { playersOnly?: boolean; pool?: Pool }): Promise<{ pool: string; players: string; clubs: string }> {
	const bdConfigured = !!(env.BRIGHTDATA_TOKEN && env.BD_WEBHOOK_SECRET);
	let clubs: string;
	if (opts?.playersOnly) clubs = "skipped (players-only)"; // a manual player refresh must NEVER touch Club News
	else if (bdConfigured) clubs = await triggerBrightDataClubs(env, ctx);
	else {
		clubs = "apify-fallback (rides the player run)";
		if (ctx) emitDiag(env, ctx, "bdUnconfigured", "clubs via apify fallback");
	}

	const playerList = await loadPlayerSocial(env);
	// Pool hygiene: any entry without a pool (pre-rotation data, or a write that skipped
	// assignment) gets the lighter pool NOW and the list is persisted — never scrape-skipped.
	let assigned = false;
	for (const p of playerList) {
		if (p.pool !== "A" && p.pool !== "B") {
			p.pool = lighterPool(playerList);
			assigned = true;
		}
	}
	if (assigned) await env.FEED_TAGS.put(PLAYER_LIST_KEY, JSON.stringify(playerList));

	// The pool NOT saved last (the marker names the last SAVED pool) — or a caller-forced pool.
	const thisPool: Pool = opts?.pool ?? nextPool(await env.FEED_TAGS.get(POOL_MARKER_KEY));
	const poolPlayers = playerList.filter((p) => p.pool === thisPool);
	if (poolPlayers.length > MAX_POOL_HANDLES && ctx) {
		emitDiag(env, ctx, "playerCapExceeded", `pool ${thisPool}: ${poolPlayers.length}/${MAX_POOL_HANDLES}`);
	}
	const handles = bdConfigured || opts?.playersOnly
		? playerIgHandles(poolPlayers)
		: [...CLUB_HANDLES, ...playerIgHandles(poolPlayers)];
	const players = await startApifyRun(env, ctx, handles, thisPool);
	return { pool: thisPool, players, clubs };
}

/** Start the Apify IG run (returns in ~1s) with an ad-hoc webhook for its terminal states. */
async function startApifyRun(env: Env, ctx: ExecutionContext | undefined, handles: SocialHandle[], pool: Pool): Promise<string> {
	const token = env.APIFY_TOKEN;
	const secret = env.APIFY_WEBHOOK_SECRET;
	if (!token || !secret) {
		if (ctx) emitDiag(env, ctx, "apifyRunFail", `not configured (token ${token ? "ok" : "missing"}, webhook secret ${secret ? "ok" : "missing"})`);
		return "apify-unconfigured";
	}
	const ig = handles.filter((h) => h.platform === "instagram");
	const hooks = apifyWebhooksParam(PROXY_PUBLIC_ORIGIN, pool, secret);
	try {
		const r = await fetchBounded(`${APIFY_API}/${APIFY_IG_ACTOR}/runs?token=${token}&webhooks=${encodeURIComponent(hooks)}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ usernames: ig.map((h) => h.handle), postsPerProfile: SOCIAL_POSTS_PER_PROFILE }),
		});
		if (!r.ok) {
			const body = await r.text().catch(() => "");
			if (ctx) emitDiag(env, ctx, "apifyRunFail", `start ${r.status} ${body.slice(0, 50)}`);
			return `apify-start-failed:${r.status}`;
		}
		const json = (await r.json().catch(() => null)) as { data?: { id?: string } } | null;
		return `apify-started:${json?.data?.id ?? "?"}:pool-${pool}:${ig.length}-handles`;
	} catch (e) {
		if (ctx) emitDiag(env, ctx, "apifyRunFail", `start threw ${String((e as Error)?.message ?? e).slice(0, 50)}`);
		return "apify-start-failed:throw";
	}
}

/** POST /apify-webhook?pool=A|B — Apify's completion notice for a player run. Auth: our secret, echoed by
 *  Apify in the Authorization header (headersTemplate). On SUCCEEDED: read the dataset (only the fields the
 *  mapper needs), map → trim → carry moderation verdicts → copy new images to R2 → save the pool → move the
 *  marker. Any other terminal state → `apifyRunFail` diag (the 15:00 check re-runs it). A non-2xx makes
 *  Apify retry the delivery, so a transient dataset-read failure gets another go; reprocessing is safe. */
export async function handleApifyWebhook(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const secret = env.APIFY_WEBHOOK_SECRET;
	if (request.method !== "POST" || !secret || request.headers.get("Authorization") !== secret) {
		emitDiag(env, ctx, "apifyWebhookAuth", `rejected ${request.method}`);
		return new Response("forbidden", { status: 403 });
	}
	const poolParam = new URL(request.url).searchParams.get("pool");
	if (poolParam !== "A" && poolParam !== "B") return new Response("bad pool", { status: 400 });
	const pool: Pool = poolParam;
	const hook = parseApifyWebhook(await request.json().catch(() => null));
	if (!hook) {
		emitDiag(env, ctx, "apifyWebhookBadBody", "unrecognized payload");
		return new Response("bad body", { status: 400 });
	}
	if (hook.eventType !== "ACTOR.RUN.SUCCEEDED" || !hook.datasetId) {
		emitDiag(env, ctx, "apifyRunFail", `${hook.eventType} ${hook.status} run ${hook.runId} pool ${pool}`);
		return jsonResponse({ ignored: hook.eventType }, 200);
	}
	const token = env.APIFY_TOKEN;
	if (!token) {
		emitDiag(env, ctx, "apifyRunFail", "webhook: APIFY_TOKEN unset");
		return new Response("unconfigured", { status: 500 });
	}
	let items: unknown[];
	try {
		const r = await fetchBounded(`${APIFY_DATASETS_API}/${hook.datasetId}/items?token=${token}&clean=1&format=json&fields=${APIFY_ITEM_FIELDS.join(",")}`);
		if (!r.ok) throw new Error(`dataset ${r.status}`);
		const json = (await r.json()) as unknown;
		items = Array.isArray(json) ? json : [];
	} catch (e) {
		emitDiag(env, ctx, "apifyRunFail", `dataset read: ${String((e as Error)?.message ?? e).slice(0, 50)}`);
		return new Response("dataset read failed", { status: 502 }); // Apify retries the delivery
	}

	const bdConfigured = !!(env.BRIGHTDATA_TOKEN && env.BD_WEBHOOK_SECRET);
	const playerList = await loadPlayerSocial(env);
	const poolHandles = playerIgHandles(playerList.filter((p) => p.pool === pool));
	const { cards, missing } = mapApifyItems(items, bdConfigured ? poolHandles : [...CLUB_HANDLES, ...poolHandles]);
	if (missing.length > 0 && cards.length > 0) {
		emitDiag(env, ctx, "apifyHandleEmpty", `${missing.length}: ${missing.map((h) => h.handle).slice(0, 5).join(",")}`);
	}
	const players = cards.filter((c) => (c as { placement?: string }).placement === "feed");
	// Trim to the freshest few per player before storing (the Feed serves ≤3/handle; storing/moderating
	// the actor's ~12/handle is pure waste — this keeps the snapshot + the moderation universe small).
	const trimmed = capPerHandle([...players].sort(byTimestampDesc), MODERATE_KEEP_PER_HANDLE);
	const [prior, approvedSet] = await Promise.all([
		env.FEED_TAGS.get(poolKey(pool), "json") as Promise<unknown[] | null>,
		loadModApproved(env),
	]);
	// Image-safety verdicts carry forward by post URL; classification stays on the 5-min tick.
	carryForwardVerdicts(trimmed, prior ?? [], approvedSet);
	const images = await copyNewImages(env, ctx, trimmed, prior ?? []);
	const saved = await writeSideOrKeepLastGood(env, ctx, poolKey(pool), trimmed, "player", POOL_SNAPSHOT_TTL);
	// The marker names the last SAVED pool — moved only on fresh cards, so an empty/dead run is retried.
	if (trimmed.length > 0) await env.FEED_TAGS.put(POOL_MARKER_KEY, pool);
	if (!bdConfigured) {
		const clubCards = cards.filter((c) => (c as { placement?: string }).placement === "home");
		await writeSideOrKeepLastGood(env, ctx, SOCIAL_CLUB_KEY, clubCards, "club");
	}
	return jsonResponse({ pool, received: items.length, cards: trimmed.length, saved, images }, 200);
}

/** Copy every not-yet-copied player image into R2 while its Instagram link is fresh, then point those cards
 *  at img.crestside.app (no expiring signature). Fans the work out in batches through SELF so each batch
 *  gets its own subrequest budget. Skips quietly only when the bucket isn't bound yet (pre-setup); every
 *  other gap is a diag, and a failed copy just keeps the (fresh) Instagram link this run. */
async function copyNewImages(env: Env, ctx: ExecutionContext, fresh: unknown[], prior: unknown[]): Promise<string> {
	const e = env as unknown as { SELF?: Fetcher; BRACKET_ADMIN_KEY?: string };
	const jobs = planImageCopies(fresh, prior);
	if (!env.IMAGES) return `bucket-unbound (${jobs.length} not copied)`;
	if (jobs.length === 0) return "0 new";
	if (!e.SELF || !e.BRACKET_ADMIN_KEY) {
		emitDiag(env, ctx, "igImageCopyFail", `not configured (SELF ${e.SELF ? "ok" : "missing"}, key ${e.BRACKET_ADMIN_KEY ? "ok" : "missing"})`);
		return "unconfigured";
	}
	const batches = chunk(jobs, IMAGE_COPY_BATCH).slice(0, IMAGE_COPY_MAX_BATCHES);
	const copied = new Set<string>();
	const reasons = new Map<string, number>();
	const tally = (why: string, n = 1) => reasons.set(why, (reasons.get(why) ?? 0) + n);
	const started = Date.now();
	await mapLimit(batches, IMAGE_COPY_PARALLEL_BATCHES, async (batch) => {
		// Past the deadline, don't START another batch — answer Apify in time; these keep their (fresh) IG links.
		if (Date.now() - started > IMAGE_COPY_DEADLINE_MS) { tally("deadline", batch.length); return; }
		try {
			const r = await e.SELF!.fetch(new Request(`${PROXY_PUBLIC_ORIGIN}/internal/ig-images`, {
				method: "POST",
				headers: { "x-admin-key": e.BRACKET_ADMIN_KEY!, "Content-Type": "application/json" },
				body: JSON.stringify(batch.map(({ key, src }) => ({ key, src }))),
			}));
			if (!r.ok) { tally(`batch-${r.status}`, batch.length); return; }
			const out = (await r.json().catch(() => null)) as { copied?: string[]; reasons?: Record<string, number> } | null;
			for (const k of out?.copied ?? []) copied.add(k);
			for (const [why, n] of Object.entries(out?.reasons ?? {})) tally(why, n);
		} catch {
			tally("batch-threw", batch.length);
		}
	});
	applyImageCopies(fresh, copied);
	const overCap = jobs.length - batches.reduce((n, b) => n + b.length, 0);
	if (overCap > 0) tally("over-cap", overCap);
	const why = [...reasons].map(([k, n]) => `${k}:${n}`).join(" ");
	if (copied.size < jobs.length) emitDiag(env, ctx, "igImageCopyFail", `${copied.size}/${jobs.length} copied ${why}`);
	return `${copied.size}/${jobs.length} copied${why ? ` (${why})` : ""} in ${Math.round((Date.now() - started) / 100) / 10}s`;
}

const IG_IMAGE_HOST_RE = /^https:\/\/[a-z0-9.-]+\.(cdninstagram\.com|fbcdn\.net)\//i;
const IG_IMAGE_KEY_RE = /^ig\/[A-Za-z0-9_-]{1,64}$/;

/** POST /internal/ig-images — one copy batch (≤ IMAGE_COPY_BATCH). Fetches each Instagram image and stores
 *  it in R2 with a year-long immutable cache header (one object per post; nothing ever refreshes it).
 *  Only Instagram CDN sources and `ig/<id>` keys are accepted, so this can never host arbitrary content. */
export async function handleIgImageCopy(request: Request, env: Env): Promise<Response> {
	const adminKey = (env as unknown as { BRACKET_ADMIN_KEY?: string }).BRACKET_ADMIN_KEY;
	if (request.method !== "POST" || !adminAuthed(request, adminKey)) return new Response("forbidden", { status: 403 });
	if (!env.IMAGES) return new Response("bucket unbound", { status: 503 });
	const body = (await request.json().catch(() => null)) as { key?: unknown; src?: unknown }[] | null;
	if (!Array.isArray(body) || body.length > IMAGE_COPY_BATCH) return new Response("bad batch", { status: 400 });
	const copied: string[] = [];
	const reasons: Record<string, number> = {};
	const fail = (why: string) => { reasons[why] = (reasons[why] ?? 0) + 1; };
	// One image: the RESIZED copy first (small + fast), the original only if that fails. `fetchBounded`'s
	// timeout starts here, when the download actually starts — mapLimit keeps the rest out of the queue.
	const fetchImage = async (url: string): Promise<{ buf: ArrayBuffer; type: string | null } | string> => {
		try {
			const r = await fetchBounded(url, { headers: { Accept: "image/*" } });
			if (!r.ok) return `http-${r.status}`;
			const buf = await r.arrayBuffer();
			const type = r.headers.get("content-type");
			return acceptableImage(type, buf.byteLength) ? { buf, type } : "not-image";
		} catch (e) {
			return isTimeout(e) ? "timeout" : "fetch-threw";
		}
	};
	await mapLimit(body, IMAGE_COPY_CONCURRENCY, async (job) => {
		const key = typeof job?.key === "string" ? job.key : "";
		const src = typeof job?.src === "string" ? job.src : "";
		if (!IG_IMAGE_KEY_RE.test(key) || !IG_IMAGE_HOST_RE.test(src)) { fail("rejected"); return; }
		let got = await fetchImage(resizedSource(src));
		if (typeof got === "string") got = await fetchImage(src);
		if (typeof got === "string") { fail(got); return; }
		try {
			await env.IMAGES!.put(key, got.buf, { httpMetadata: { contentType: got.type ?? "image/jpeg", cacheControl: "public, max-age=31536000, immutable" } });
			copied.push(key);
		} catch {
			fail("put-threw");
		}
	});
	return jsonResponse({ copied, failed: Object.values(reasons).reduce((a, b) => a + b, 0), reasons }, 200);
}

/** The one-shot 15:00 UTC retry (scrape days only — isRetrySlot). Reads the three snapshots' fresh-write
 *  stamps in ONE KV list op (no values), and re-starts whichever side didn't land since 12:00. Writes
 *  nothing itself; the re-run's webhooks write the same keys the missed run would have. */
async function maybeRetrySocialScrape(env: Env, ctx: ExecutionContext, scheduledTime: number): Promise<void> {
	if (!isRetrySlot(scheduledTime)) return;
	const listed = await env.FEED_TAGS.list({ prefix: "social-cards-" });
	const at = (name: string) => stampAt(listed.keys.find((k) => k.name === name)?.metadata);
	const plan = retryPlan({
		now: scheduledTime,
		marker: await env.FEED_TAGS.get(POOL_MARKER_KEY),
		poolAAt: at(poolKey("A")),
		poolBAt: at(poolKey("B")),
		clubAt: at(SOCIAL_CLUB_KEY),
		bdConfigured: !!(env.BRIGHTDATA_TOKEN && env.BD_WEBHOOK_SECRET),
	});
	if (!plan.players && !plan.clubs) return;
	const results: string[] = [];
	if (plan.clubs) results.push(`clubs ${await triggerBrightDataClubs(env, ctx)}`);
	if (plan.players) results.push(`players ${(await startSocialScrape(env, ctx, { playersOnly: true, pool: plan.players })).players}`);
	emitDiag(env, ctx, "socialScrapeRetry", results.join(" · "));
}

// ── Social self-tuning · Stage 1b: national-team eligibility ledger ───────────────
// The featured-player set's eligibility law is NWSL ∧ NT, EARNED (once an NWSL player has
// represented her NT, she stays eligible forever — a missed camp never drops her). The proxy
// had no NT roster data, so this builds it: per-federation ESPN squad fetch → intersect with
// current NWSL rosters by normalized name → append the matches to a KV ledger. Append-only:
// the ledger records observed fact. Promotion into the live player list is FULLY AUTOMATED
// (owner 2026-08-16): the Stage 1d routine researches handles and writes through
// POST /social/player-audit/apply; the run report is transparency, not a gate. docs/backend.md.
const NT_LEDGER_KEY = "social:nt-ledger";
const NWSL_NAMES_KEY = "social:nwsl-names"; // cached normalized-name → club-abbr map (12h)
const NWSL_NAMES_TTL = 60 * 60 * 12;

/** Feeds the `?nt=` audit accepts = WOMENS_NT_FEEDS minus the two pan-European QUALIFYING feeds
 *  (~53 teams each → 1 + 53 roster fetches, over the free-plan 50-subrequest cap, so they'd
 *  silently under-count). Excluded BY DESIGN, not paged around (owner 2026-08-16): qualifying is
 *  the expanded-trial player pool; anyone who matters appears in a friendly/major within a run or
 *  two, and the ledger is earned-forever so a miss only delays discovery, never loses it. */
const NT_AUDIT_EXCLUDED = new Set(["uefa.w.nations", "fifa.wworldq.uefa"]);
// Lazy: WOMENS_NT_FEEDS is declared further down the module — a top-level .filter() would TDZ-crash at init.
const ntAuditFeeds = () => WOMENS_NT_FEEDS.filter((s) => !NT_AUDIT_EXCLUDED.has(s));

// Owner ruling 2026-08-15: the three Europe-based players STAY while quota is limited —
// never listed as drops, and the apply route refuses to drop them (normalized names).
const GRANDFATHERED_PLAYERS = new Set(["emily fox", "naomi girma", "alyssa thompson"]);

/** Routine auth for the audit surface: the owner's admin key OR the scoped SOCIAL_AUDIT_KEY
 *  (x-audit-key header) the Claude Remote routine holds — so the routine never carries the
 *  full admin credential. Fail-closed: unset audit key ⇒ only the admin key works. */
function auditAuthed(request: Request, env: Env): boolean {
	const adminKey = (env as unknown as { BRACKET_ADMIN_KEY?: string }).BRACKET_ADMIN_KEY;
	if (adminAuthed(request, adminKey)) return true;
	const auditKey = (env as unknown as { SOCIAL_AUDIT_KEY?: string }).SOCIAL_AUDIT_KEY;
	const provided = request.headers.get("x-audit-key");
	return !!auditKey && provided !== null && safeEqual(provided, auditKey);
}

type LedgerEntry = {
	name: string;
	firstSeen: string;
	source: string;
	nation: string | null;
	// Written once by the routine's web research (POST /social/player-audit/research) so no
	// candidate is ever re-researched: found handles, or an explicit none/private verdict.
	// IDENTITY GATE (owner 2026-08-17): `category` = the account's exact IG professional-category
	// label as found ("Athlete", "Futbolista", …) — the evidence; `athleteClass` = the routine's
	// judgment that it's an athlete-class label. /apply REFUSES adds without athleteClass:true —
	// the same-name protection (verified blue check is an accuracy ACCELERATOR, not the gate).
	research?: { status: "found" | "none" | "private"; ig?: string; bsky?: string; category?: string; athleteClass?: boolean; verified?: boolean; checkedAt: string };
};

/** ESPN NT rosters come GROUPED by position (`athletes[].items[]`), unlike the FLAT NWSL club
 *  shape `mapEspnRosterAthletes` handles — decode defensively, tolerating either. */
function decodeNtRoster(json: unknown): string[] {
	const groups = ((json as { athletes?: unknown[] } | null)?.athletes ?? []) as unknown[];
	const names: string[] = [];
	for (const g of groups) {
		const rec = g as { items?: unknown[]; displayName?: string; fullName?: string };
		const items = Array.isArray(rec.items) ? rec.items : rec.displayName || rec.fullName ? [rec] : [];
		for (const it of items) {
			const p = it as { displayName?: string; fullName?: string };
			const name = p.displayName ?? p.fullName;
			if (name) names.push(String(name));
		}
	}
	return names;
}

/** One NT competition → every squad member with the nation they represent. One `/teams` call +
 *  one `/roster` call per nation, all under the free-tier 50-subrequest cap for a single slug. */
async function fetchNtRosters(slug: string): Promise<{ nation: string; name: string }[]> {
	const teamsRes = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams`, { headers: ESPN_HEADERS });
	if (!teamsRes.ok) return [];
	const teamsData = (await teamsRes.json().catch(() => null)) as {
		sports?: { leagues?: { teams?: { team?: { id?: string; abbreviation?: string; displayName?: string } }[] }[] }[];
	} | null;
	const teams = teamsData?.sports?.[0]?.leagues?.[0]?.teams ?? [];
	const out: { nation: string; name: string }[] = [];
	await Promise.all(
		teams.map(async (entry) => {
			const team = entry.team ?? {};
			if (!team.id) return;
			const nation = team.displayName ?? team.abbreviation ?? "?";
			try {
				const rRes = await fetch(`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams/${team.id}/roster`, { headers: ESPN_HEADERS });
				if (!rRes.ok) return;
				for (const name of decodeNtRoster(await rRes.json())) out.push({ nation, name });
			} catch {
				/* one nation short-read — the ledger is earned-not-snapshot, so a miss only delays */
			}
		}),
	);
	return out;
}

/** normalized NWSL player name → club abbr, across all 16 rosters.
 *  TWO FRESHNESS MODES (the Sam Kerr lesson, 2026-08-16 — a stale gate hid a July transfer from
 *  the first routine run): `live: true` (the ?section=nwsl DECISION report + /apply validation)
 *  skips every cache and fetches all 16 rosters (17 subrequests — affordable there); the default
 *  cached mode (the ?nt= ledger populate, which fans out up to ~33 ESPN calls of its own and
 *  genuinely needs the budget) reads the 12h KV map first, then `roster:{id}` records, then live.
 *  A ledger miss from staleness only DELAYS discovery (earned-forever); a decision-report miss
 *  hides a signing — so the decision path pays for fresh. Live builds write through to the cache. */
async function nwslNameMap(env: Env, ctx: ExecutionContext, opts?: { live?: boolean }): Promise<Map<string, string>> {
	if (!opts?.live) {
		const cached = await env.FEED_TAGS.get(NWSL_NAMES_KEY);
		if (cached) {
			try {
				return new Map(JSON.parse(cached) as [string, string][]);
			} catch {
				/* fall through and rebuild */
			}
		}
	}
	const teams = await fetchTeamAbbrs();
	const map = new Map<string, string>();
	await Promise.all(
		teams.map(async (t) => {
			let players: { name: string; team: string }[] = [];
			if (!opts?.live) {
				try {
					const raw = await env.FEED_TAGS.get(`roster:${t.id}`);
					if (raw) {
						const rec = JSON.parse(raw) as { body?: unknown };
						const decoded = mapEspnRosterAthletes(rec.body as Parameters<typeof mapEspnRosterAthletes>[0], t.abbr);
						if (decoded.length >= ROSTER_GOOD_MIN) players = decoded;
					}
				} catch {
					/* cold/corrupt cache — fall to a live fetch below */
				}
			}
			if (players.length === 0) players = await fetchRosterResilient(env as unknown as BracketEnv, t.id, t.abbr);
			for (const p of players) map.set(normalizeName(p.name), t.abbr);
		}),
	);
	if (map.size > 0) ctx.waitUntil(env.FEED_TAGS.put(NWSL_NAMES_KEY, JSON.stringify([...map]), { expirationTtl: NWSL_NAMES_TTL }));
	return map;
}

function gateLedgerLookup(ledger: Record<string, LedgerEntry>, name: string): LedgerEntry["research"] | undefined {
	return ledger[normalizeName(name)]?.research;
}

/** Read the ledger; if it doesn't exist yet, seed it from the current featured 34 (all
 *  NT-caliber by curation → earned). Returns the in-memory object for the caller to merge + write. */
async function readNtLedger(env: Env): Promise<Record<string, LedgerEntry>> {
	const raw = await env.FEED_TAGS.get(NT_LEDGER_KEY);
	if (raw) {
		try {
			return JSON.parse(raw) as Record<string, LedgerEntry>;
		} catch {
			/* corrupt — reseed below */
		}
	}
	const now = new Date().toISOString();
	const seed: Record<string, LedgerEntry> = {};
	for (const p of await loadPlayerSocial(env)) seed[normalizeName(p.name)] = { name: p.name, firstSeen: now, source: "seed", nation: null };
	return seed;
}

/** GET /social/player-audit — admin-keyed audit surface for the Stage 1d discovery routine.
 *  1b ships the `?nt=<slug>` mode: fetch that federation's squads, intersect with NWSL rosters,
 *  append new matches to the ledger, return a run summary. (`?section=nwsl` report = Stage 1c.) */
async function handlePlayerAudit(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (!auditAuthed(request, env)) {
		return new Response("Authentication required.", { status: 401, headers: { "WWW-Authenticate": adminRealm("NWSLApp Admin") } });
	}
	const j = (body: unknown, status = 200) =>
		new Response(JSON.stringify(body, null, 2), { status, headers: { "Content-Type": "application/json" } });
	const url = new URL(request.url);
	const params = url.searchParams;
	const nt = params.get("nt");

	// ── Stage 1d: routine write-back — research memory + fully-automated apply ────────
	// GET /social/player-audit/scrape-meta — the IDENTITY-GATE data source (owner 2026-08-17:
	// verification is a MUST, not nice-to-have). Reads the MOST RECENT already-run Apify dataset
	// (a free API GET — never runs the actor, never spends scrape quota) and extracts each
	// scraped account's own IG metadata: verified flag, full name, follower count, whatever the
	// actor carries. This is Instagram's own answer for every featured handle — no login wall.
	if (request.method === "GET" && url.pathname === "/social/player-audit/scrape-meta") {
		const token = env.APIFY_TOKEN;
		if (!token) return j({ error: "APIFY_TOKEN unset" }, 500);
		const runsRes = await fetch(`${APIFY_API}/${APIFY_IG_ACTOR}/runs?token=${token}&desc=1&limit=1&status=SUCCEEDED`);
		if (!runsRes.ok) return j({ error: `apify runs list ${runsRes.status}` }, 502);
		const runs = (await runsRes.json()) as { data?: { items?: { id?: string; defaultDatasetId?: string; finishedAt?: string }[] } };
		const run = runs.data?.items?.[0];
		if (!run?.defaultDatasetId) return j({ error: "no succeeded runs found" }, 404);
		const dsRes = await fetch(`https://api.apify.com/v2/datasets/${run.defaultDatasetId}/items?token=${token}&clean=1&limit=2000`);
		if (!dsRes.ok) return j({ error: `dataset read ${dsRes.status}` }, 502);
		const items = (await dsRes.json()) as Record<string, unknown>[];
		// Aggregate per scraped account; field names are actor-specific, so probe the common
		// spellings and ALSO return one raw item's key list so gaps are diagnosable, not guessed.
		const byHandle: Record<string, { verified?: boolean; fullName?: string; followers?: number; private?: boolean; posts: number; selfPosts?: number }> = {};
		for (const it of items) {
			const user = (it.user ?? {}) as Record<string, unknown>;
			const handle = String(it.scraped_username ?? user.username ?? it.ownerUsername ?? "").toLowerCase();
			if (!handle) continue;
			const e = (byHandle[handle] ??= { posts: 0 });
			e.posts++;
			// ⚠️ `user` = the POST AUTHOR, not the profile owner: a COLLAB post on her profile
			// carries the CO-POSTER's author object (clubs/sponsors — "TJ Maxx" on Mallory Pugh's
			// probe; league/club names across 29 handles). Identity fields are taken ONLY from
			// SELF-AUTHORED posts (author == scraped account) — collab items contribute nothing.
			if (String(user.username ?? "").toLowerCase() !== handle) continue;
			e.selfPosts = (e.selfPosts ?? 0) + 1;
			const v = user.is_verified;
			if (typeof v === "boolean") e.verified = v;
			const fn = user.full_name;
			if (typeof fn === "string" && fn) e.fullName = fn;
			const fo = user.follower_count;
			if (typeof fo === "number") e.followers = fo;
			const pr = user.is_private;
			if (typeof pr === "boolean") e.private = pr;
		}
		const sample = items[0] ? Object.keys(items[0]) : [];
		const sampleUser = items[0] ? Object.keys((items[0].user as Record<string, unknown>) ?? {}) : [];
		return j({ runFinishedAt: run.finishedAt, datasetItems: items.length, accounts: Object.keys(byHandle).length, byHandle, sampleItemKeys: sample, sampleUserKeys: sampleUser });
	}

	if (request.method === "POST" && url.pathname === "/social/player-audit/research") {
		let body: { results?: { name?: string; status?: string; ig?: string; bsky?: string; category?: string; athleteClass?: boolean; verified?: boolean }[] };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return j({ error: "unparseable JSON" }, 400);
		}
		const ledger = await readNtLedger(env);
		const saved: string[] = [];
		const unknown: string[] = [];
		// NO-SILENT-FAILURES (bug found by the 2026-08-17 backfill run): malformed entries used to
		// be skipped without a trace — `saved:0, unknown:[]` looked like success-shaped nothing
		// while the caller retried format after format. Every rejected entry now says WHY.
		const skipped: { name?: string; reason: string }[] = [];
		if (!Array.isArray(body.results)) {
			return j({ saved: 0, unknown: [], skipped: [{ reason: `body must be {"results":[...]} — got keys ${Object.keys(body as object).join(",") || "(none)"}` }] }, 400);
		}
		const now = new Date().toISOString();
		for (const r of body.results ?? []) {
			if (!r.name || !["found", "none", "private"].includes(r.status ?? "")) {
				skipped.push({ name: r.name, reason: !r.name ? "missing name" : `status must be found|none|private (got ${JSON.stringify(r.status)})` });
				continue;
			}
			const entry = ledger[normalizeName(r.name)];
			if (!entry) {
				unknown.push(r.name);
				continue;
			}
			entry.research = {
				status: r.status as "found" | "none" | "private",
				ig: r.ig || undefined,
				bsky: r.bsky || undefined,
				category: r.category || undefined,
				athleteClass: typeof r.athleteClass === "boolean" ? r.athleteClass : undefined,
				verified: typeof r.verified === "boolean" ? r.verified : undefined,
				checkedAt: now,
			};
			saved.push(r.name);
		}
		await env.FEED_TAGS.put(NT_LEDGER_KEY, JSON.stringify(ledger));
		emitDiag(env, ctx, "socialResearchSaved", `${saved.length} saved${unknown.length ? `, ${unknown.length} unknown` : ""}`);
		return j({ saved: saved.length, unknown, skipped });
	}

	if (request.method === "POST" && url.pathname === "/social/player-audit/apply") {
		let body: { add?: { name?: string; abbr?: string; ig?: string }[]; drop?: string[] };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return j({ error: "unparseable JSON" }, 400);
		}
		const list = [...(await loadPlayerSocial(env))];
		const nwsl = await nwslNameMap(env, ctx, { live: true });
		const gateLedger = await readNtLedger(env);
		const clubs = new Set(nwsl.values());
		const igSeen = new Set(list.map((p) => p.ig.toLowerCase()));
		const nameSeen = new Set(list.map((p) => normalizeName(p.name)));
		const now = new Date().toISOString();
		const rejected: { name: string; reason: string }[] = [];
		const added: string[] = [];
		const dropped: string[] = [];

		for (const d of body.drop ?? []) {
			const norm = normalizeName(String(d));
			if (GRANDFATHERED_PLAYERS.has(norm)) {
				rejected.push({ name: d, reason: "grandfathered — owner-only removal" });
				continue;
			}
			const idx = list.findIndex((p) => normalizeName(p.name) === norm);
			if (idx === -1) {
				rejected.push({ name: d, reason: "not on the list" });
				continue;
			}
			const [gone] = list.splice(idx, 1);
			igSeen.delete(gone.ig.toLowerCase());
			nameSeen.delete(norm);
			dropped.push(gone.name);
		}

		for (const a of body.add ?? []) {
			const name = String(a.name ?? "").trim();
			const abbr = String(a.abbr ?? "").trim().toUpperCase();
			const ig = String(a.ig ?? "").trim().replace(/^@/, "");
			if (!name || !abbr || !ig) {
				rejected.push({ name: name || "(missing)", reason: "name/abbr/ig required" });
				continue;
			}
			// ⚠️ IDENTITY GATE (owner 2026-08-17, server-enforced — not even the routine can skip it):
			// an add requires research on the ledger with athleteClass:true — the account carries an
			// athlete-class IG professional-category label ("Athlete"/localized equivalent), the
			// same-name protection. The app must never claim a feed is a pro player's without it.
			const gate = gateLedger[normalizeName(name)]?.research;
			if (gate?.athleteClass !== true) {
				rejected.push({ name, reason: `identity gate: athlete-class category not confirmed${gate?.category ? ` (found: ${gate.category})` : ""}` });
				continue;
			}
			if (!/^[a-z0-9._]{1,30}$/i.test(ig)) {
				rejected.push({ name, reason: `invalid ig handle: ${ig.slice(0, 30)}` });
				continue;
			}
			if (!clubs.has(abbr)) {
				rejected.push({ name, reason: `unknown club abbr: ${abbr}` });
				continue;
			}
			if (nameSeen.has(normalizeName(name)) || igSeen.has(ig.toLowerCase())) {
				rejected.push({ name, reason: "already on the list" });
				continue;
			}
			if (list.length >= MAX_PLAYER_HANDLES) {
				rejected.push({ name, reason: `ceiling ${MAX_PLAYER_HANDLES} reached` });
				continue;
			}
			// Pool auto-assignment (owner rule): new adds join whichever pool is lighter — the
			// routine never needs pool awareness; balance converges on its own.
			list.push({ name, abbr, ig, addedAt: now, source: "routine", pool: lighterPool(list) });
			igSeen.add(ig.toLowerCase());
			nameSeen.add(normalizeName(name));
			added.push(name);
		}

		if (added.length > 0 || dropped.length > 0) {
			await env.FEED_TAGS.put(PLAYER_LIST_KEY, JSON.stringify(list));
		}
		emitDiag(env, ctx, "socialPlayerApply", `+${added.length} -${dropped.length} → ${list.length}/${MAX_PLAYER_HANDLES}${rejected.length ? ` (${rejected.length} rejected)` : ""}`);
		return j({ added, dropped, rejected, total: list.length, ceiling: MAX_PLAYER_HANDLES });
	}

	// ── Stage 1c: the decision report the discovery routine (and owner) reads ─────────
	if (params.get("section") === "nwsl") {
		const [nwsl, ledger, playerList] = await Promise.all([nwslNameMap(env, ctx, { live: true }), readNtLedger(env), loadPlayerSocial(env)]);
		const featured = new Map(playerList.map((p) => [normalizeName(p.name), p]));

		// candidates = (ledger ∩ current NWSL rosters) − featured, split by research state so the
		// routine only ever web-researches the NEW names (token efficiency, adjudication-style).
		// Each carries the feed that earned eligibility so majors can outrank friendly-only later.
		type Candidate = { name: string; club: string; nation: string | null; source: string; firstSeen: string; research?: LedgerEntry["research"] };
		const needsResearch: Candidate[] = [];
		const researched: Candidate[] = [];
		for (const [norm, e] of Object.entries(ledger)) {
			const club = nwsl.get(norm);
			if (!club || featured.has(norm)) continue;
			const c: Candidate = { name: e.name, club, nation: e.nation, source: e.source, firstSeen: e.firstSeen };
			if (e.research) {
				c.research = e.research;
				researched.push(c);
			} else {
				needsResearch.push(c);
			}
		}
		const byClub = (a: Candidate, b: Candidate) => a.club.localeCompare(b.club) || a.name.localeCompare(b.name);
		needsResearch.sort(byClub);
		researched.sort(byClub);

		// drops = featured − current NWSL rosters (the ONLY roster-based drop). Advisory: a name
		// ESPN spells differently would land here too, so the routine verifies before applying.
		const drops: { name: string; club: string; ig: string }[] = [];
		const grandfathered: { name: string; club: string; grandfathered: true }[] = [];
		for (const p of playerList) {
			const norm = normalizeName(p.name);
			if (nwsl.has(norm)) continue;
			if (GRANDFATHERED_PLAYERS.has(norm)) grandfathered.push({ name: p.name, club: p.abbr, grandfathered: true });
			else drops.push({ name: p.name, club: p.abbr, ig: p.ig });
		}

		// Featured-count per club, EVERY club listed (zeros are the point: BOS/DEN/LOU gaps).
		const clubCoverage: Record<string, number> = {};
		for (const abbr of new Set(nwsl.values())) clubCoverage[abbr] = 0;
		for (const p of playerList) if (p.abbr in clubCoverage) clubCoverage[p.abbr]++;

		const bySource: Record<string, number> = {};
		for (const e of Object.values(ledger)) bySource[e.source] = (bySource[e.source] ?? 0) + 1;

		return j({
			generatedAt: new Date().toISOString(),
			capacity: {
				used: playerList.length,
				ceiling: MAX_PLAYER_HANDLES,
				headroom: MAX_PLAYER_HANDLES - playerList.length,
				pools: { A: playerList.filter((p) => p.pool === "A").length, B: playerList.filter((p) => p.pool === "B").length, perRunBudget: MAX_POOL_HANDLES },
				note: "ceiling is a CEILING, never a target — carry exactly who qualifies (2 rotating pools; adds auto-assign to the lighter)",
			},
			clubCoverage,
			// The live featured list WITH each player's research/gate record — what the
			// re-curation + backfill passes read (candidates below exclude featured by definition).
			featured: playerList.map((p) => ({ name: p.name, abbr: p.abbr, ig: p.ig, pool: p.pool, research: gateLedgerLookup(ledger, p.name) })),
			candidates: { needsResearch, researched },
			drops: { players: drops, note: "not on any NWSL roster — verify (ESPN name variant lands here too) before applying" },
			grandfathered,
			ledger: { size: Object.keys(ledger).length, bySource, feedsCovered: Object.keys(bySource).filter((s) => s !== "seed") },
		});
	}

	if (nt) {
		if (!ntAuditFeeds().includes(nt)) return j({ error: "unknown or excluded nt slug", validNt: ntAuditFeeds() }, 400);
		const [ntPlayers, nwsl] = await Promise.all([fetchNtRosters(nt), nwslNameMap(env, ctx)]);
		const ledger = await readNtLedger(env);
		const before = Object.keys(ledger).length;
		const now = new Date().toISOString();
		let matched = 0;
		const added: { name: string; nation: string; club: string }[] = [];
		for (const p of ntPlayers) {
			const norm = normalizeName(p.name);
			const club = nwsl.get(norm);
			if (!club) continue;
			matched++;
			if (!ledger[norm]) {
				ledger[norm] = { name: p.name, firstSeen: now, source: nt, nation: p.nation };
				added.push({ name: p.name, nation: p.nation, club });
			}
		}
		// Persist BEFORE responding (not waitUntil) so the summary's ledgerSize is truthful.
		await env.FEED_TAGS.put(NT_LEDGER_KEY, JSON.stringify(ledger));
		emitDiag(env, ctx, "socialNtLedgerRun", `${nt}: ${ntPlayers.length} nt / ${matched} nwsl / +${added.length}`);
		return j({
			slug: nt,
			ntPlayersFetched: ntPlayers.length,
			nwslRosterSize: nwsl.size,
			nwslMatched: matched,
			newlyAdded: added.length,
			added,
			ledgerSize: { before, after: Object.keys(ledger).length },
		});
	}

	return j({ error: "specify ?section=nwsl (the audit report) or ?nt=<slug> (ledger populate)", validNt: ntAuditFeeds() }, 400);
}

// ── Social self-tuning · Stage 2d: reporter audit surface ─────────────────────────
/** GET /social/reporter-audit — admin/routine-keyed JSON for the reporter side of the
 *  self-tuning routine: default-handle health (same tier logic as the admin Status tab via
 *  bskySourceHealth), a consecutive-dormant streak (the settled drop rule: flagged dormant on
 *  TWO consecutive audits ⇒ strong drop candidate; one flag = watch, could be vacation/leave),
 *  and the fans' add-signals from anonymous analytics (the Stage-3 counter feeds this — built
 *  consumer-first per the backbone rule, empty until that ships). Discovery beyond signals is
 *  the ROUTINE's web research (follows-of-follows graph signals REJECTED by owner). */
/** CLUB BEAT admin surface (auth: owner x-admin-key OR the routine's x-audit-key).
 *  GET  /social/beat-audit        → the live list + fresh per-source health + per-club coverage.
 *  POST /social/beat-audit/apply  → {add:[BeatSource…], drop:[id…]} with server guards (schema,
 *       dedupe, per-club anti-spree rail) — the write path the owner's seed edits AND the future
 *       monthly routine (Part C) use. Quality judgment lives with the owner/routine; mechanics here. */
async function handleBeatAudit(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (!auditAuthed(request, env)) {
		return new Response("Authentication required.", { status: 401, headers: { "WWW-Authenticate": adminRealm("NWSLApp Admin") } });
	}
	const path = new URL(request.url).pathname;
	if (request.method === "POST" && path === "/social/beat-audit/apply") {
		let body: { add?: Partial<BeatSource>[]; drop?: string[] };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return jsonResponse({ error: "unparseable JSON" }, 400);
		}
		const res = applyBeatChanges(await loadBeatSources(env, ctx), body);
		if (res.added.length || res.dropped.length) await env.FEED_TAGS.put(BEAT_LIST_KEY, JSON.stringify(res.list));
		emitDiag(env, ctx, "socialBeatApply", `+${res.added.length} -${res.dropped.length} → ${res.list.length}${res.rejected.length ? ` (${res.rejected.length} rejected)` : ""}`);
		return jsonResponse({ added: res.added, dropped: res.dropped, rejected: res.rejected, total: res.list.length, perClubRail: MAX_BEAT_PER_CLUB }, 200);
	}
	if (request.method !== "GET") return jsonResponse({ error: "method not allowed" }, 405);
	const list = await loadBeatSources(env, ctx);
	const health = await beatSourceHealth(env);
	const perClub: Record<string, number> = {};
	for (const s of list) perClub[s.abbr] = (perClub[s.abbr] ?? 0) + 1;
	const uncovered = [...NEWS_TEAM_ABBR_SET].filter((a) => !perClub[a]).sort();
	return jsonResponse({ total: list.length, perClub, uncovered, sources: list, health }, 200);
}

/** NEWS OUTLETS admin surface (same auth). GET → list + fresh health. POST /apply →
 *  {add:[{url, source, kind?, titleMatch?}], drop:[url…]} with validation + dedupe by url. */
async function handleNewsFeedsAdmin(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (!auditAuthed(request, env)) {
		return new Response("Authentication required.", { status: 401, headers: { "WWW-Authenticate": adminRealm("NWSLApp Admin") } });
	}
	const path = new URL(request.url).pathname;
	if (request.method === "POST" && path === "/social/news-feeds/apply") {
		let body: { add?: Partial<NewsFeedSource>[]; drop?: string[] };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return jsonResponse({ error: "unparseable JSON" }, 400);
		}
		const list = [...(await loadNewsFeeds(env, ctx))];
		const added: string[] = [];
		const dropped: string[] = [];
		const rejected: { url?: string; reason: string }[] = [];
		for (const d of body.drop ?? []) {
			const i = list.findIndex((f) => f.url === d);
			if (i === -1) rejected.push({ url: d, reason: "not on the list" });
			else dropped.push(list.splice(i, 1)[0].url);
		}
		for (const a of body.add ?? []) {
			const f: NewsFeedSource = {
				url: String(a.url ?? ""),
				source: String(a.source ?? "").trim(),
				...(a.kind === "beehiiv" ? { kind: "beehiiv" as const } : {}),
				...(a.titleMatch ? { titleMatch: String(a.titleMatch) } : {}),
			};
			if (!isValidNewsFeeds([f])) rejected.push({ url: f.url, reason: "invalid (https url + source name required; kind rss|beehiiv)" });
			else if (list.some((x) => x.url === f.url)) rejected.push({ url: f.url, reason: "already on the list" });
			else {
				list.push(f);
				added.push(f.url);
			}
		}
		if (added.length || dropped.length) await env.FEED_TAGS.put(NEWS_FEEDS_KEY, JSON.stringify(list));
		emitDiag(env, ctx, "socialNewsFeedsApply", `+${added.length} -${dropped.length} → ${list.length}${rejected.length ? ` (${rejected.length} rejected)` : ""}`);
		return jsonResponse({ added, dropped, rejected, total: list.length }, 200);
	}
	if (request.method !== "GET") return jsonResponse({ error: "method not allowed" }, 405);
	return jsonResponse({ feeds: await loadNewsFeeds(env, ctx), health: await newsFeedHealth(env) }, 200);
}

const REPORTER_AUDIT_STREAK_KEY = "social:reporter-dormant-streak";
async function handleReporterAudit(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (!auditAuthed(request, env)) {
		return new Response("Authentication required.", { status: 401, headers: { "WWW-Authenticate": adminRealm("NWSLApp Admin") } });
	}
	const url0 = new URL(request.url);

	// POST /social/reporter-audit/apply — the routine's AUTO-APPLY write path (owner 2026-08-17:
	// automate at ~90%, tune from real runs). Server guardrails the routine cannot bypass:
	// ≤ MAX_REPORTER_ADDS_PER_CALL adds per call, the MAX_FEED_HANDLES budget ceiling, handle
	// validation + dedupe. The quality bar (distinctive NWSL coverage, activity recency) lives
	// in the routine prompt; the mechanical limits live HERE.
	if (request.method === "POST" && url0.pathname === "/social/reporter-audit/apply") {
		let body: { add?: { handle?: string; kind?: string }[]; drop?: string[] };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return new Response(JSON.stringify({ error: "unparseable JSON" }), { status: 400, headers: { "Content-Type": "application/json" } });
		}
		const list = [...(await loadFeedHandles(env))];
		const seen = new Set(list.map((h) => h.handle.toLowerCase()));
		const added: string[] = [];
		const dropped: string[] = [];
		const rejected: { handle?: string; reason: string }[] = [];

		for (const d of body.drop ?? []) {
			const key = String(d).toLowerCase().replace(/^@/, "");
			const idx = list.findIndex((h) => h.handle.toLowerCase() === key);
			if (idx === -1) {
				rejected.push({ handle: d, reason: "not on the list" });
				continue;
			}
			list.splice(idx, 1);
			seen.delete(key);
			dropped.push(key);
		}

		for (const a of body.add ?? []) {
			const handle = String(a.handle ?? "").trim().replace(/^@/, "").toLowerCase();
			const kind = a.kind === "league" ? "league" : "reporter";
			if (!handle || !/^[a-z0-9][a-z0-9.-]{2,60}$/.test(handle) || !handle.includes(".")) {
				rejected.push({ handle: a.handle, reason: "invalid bluesky handle" });
				continue;
			}
			if (seen.has(handle)) {
				rejected.push({ handle, reason: "already on the list" });
				continue;
			}
			if (added.length >= MAX_REPORTER_ADDS_PER_CALL) {
				rejected.push({ handle, reason: `per-call add cap (${MAX_REPORTER_ADDS_PER_CALL}) reached` });
				continue;
			}
			if (list.length >= MAX_FEED_HANDLES) {
				rejected.push({ handle, reason: `budget ceiling ${MAX_FEED_HANDLES} reached` });
				continue;
			}
			list.push({ handle, kind });
			seen.add(handle);
			added.push(handle);
		}

		if (added.length > 0 || dropped.length > 0) {
			await env.FEED_TAGS.put(REPORTER_LIST_KEY, JSON.stringify(list));
		}
		emitDiag(env, ctx, "socialReporterApply", `+${added.length} -${dropped.length} → ${list.length}/${MAX_FEED_HANDLES}${rejected.length ? ` (${rejected.length} rejected)` : ""}`);
		return new Response(JSON.stringify({ added, dropped, rejected, total: list.length, ceiling: MAX_FEED_HANDLES }, null, 2), { headers: { "Content-Type": "application/json" } });
	}
	const health = await bskySourceHealth(env);

	// Consecutive-dormant streaks: previous audit's flagged set ∩ this one's.
	// ⚠️ OUTAGE GUARD (live-proven necessary during the 2026-08-16 Bluesky outage, when all 16
	// read "dead"): a MAJORITY flagged at once means Bluesky is down, not 16 simultaneous
	// retirements — freeze the streak state (don't persist, don't advance) and say so, so an
	// audit run during an outage can never manufacture mass drop candidates.
	const flaggedNow = health.filter((h) => h.tier === "dormant" || h.tier === "empty" || h.tier === "dead").map((h) => h.handle);
	const outageSuspected = flaggedNow.length > health.length / 2;
	let prevFlagged: string[] = [];
	try {
		prevFlagged = JSON.parse((await env.FEED_TAGS.get(REPORTER_AUDIT_STREAK_KEY)) ?? "[]") as string[];
	} catch {
		/* first run / corrupt — no streaks */
	}
	const secondConsecutive = outageSuspected ? [] : flaggedNow.filter((h) => prevFlagged.includes(h));
	if (!outageSuspected) ctx.waitUntil(env.FEED_TAGS.put(REPORTER_AUDIT_STREAK_KEY, JSON.stringify(flaggedNow)));
	else emitDiag(env, ctx, "reporterAuditOutage", `${flaggedNow.length}/${health.length} flagged — streaks frozen`);

	// Fans' add-signals (anonymous Level-3 counters; NO ids ever): reporter_added rows carry
	// param "TEAM|handle", reporter_add_session is the adders denominator. The threshold rule
	// (owner): 3+ adds of one handle among a team's fans ⇒ escalate to routine research.
	let addSignals: { handle: string; totalAdds: number; byTeam: Record<string, number> }[] = [];
	let totalAdders = 0;
	const sb = env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string };
	if (sb.SUPABASE_URL && sb.SUPABASE_SERVICE_ROLE_KEY) {
		try {
			const base = sb.SUPABASE_URL.replace(/\/$/, "");
			const r = await fetch(
				`${base}/rest/v1/analytics_counters?event=in.(reporter_added,reporter_add_session)&select=event,param,count`,
				{ headers: { apikey: sb.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${sb.SUPABASE_SERVICE_ROLE_KEY}` } },
			);
			if (r.ok) {
				const rows = (await r.json()) as { event: string; param: string; count: number }[];
				const byHandle = new Map<string, { totalAdds: number; byTeam: Record<string, number> }>();
				for (const row of rows) {
					if (row.event === "reporter_add_session") {
						totalAdders += row.count;
						continue;
					}
					const [team, ...rest] = row.param.split("|");
					const handle = rest.join("|");
					if (!handle) continue;
					const e = byHandle.get(handle) ?? { totalAdds: 0, byTeam: {} };
					e.totalAdds += row.count;
					e.byTeam[team] = (e.byTeam[team] ?? 0) + row.count;
					byHandle.set(handle, e);
				}
				addSignals = [...byHandle.entries()].map(([handle, e]) => ({ handle, ...e })).sort((a, b) => b.totalAdds - a.totalAdds);
			} else {
				emitDiag(env, ctx, "reporterAuditSbFail", `analytics read ${r.status}`);
			}
		} catch (e) {
			emitDiag(env, ctx, "reporterAuditSbFail", String((e as Error)?.message ?? e).slice(0, 60));
		}
	}

	return new Response(
		JSON.stringify(
			{
				generatedAt: new Date().toISOString(),
				defaults: health,
				outageSuspected,
				dropCandidates: outageSuspected
					? { secondConsecutiveFlag: [], firstFlag: [], note: "MAJORITY of defaults flagged at once ⇒ Bluesky outage suspected — streaks frozen, no candidates this run; re-audit when healthy" }
					: {
							secondConsecutiveFlag: secondConsecutive,
							firstFlag: flaggedNow.filter((h) => !secondConsecutive.includes(h)),
							note: "two consecutive flagged audits = strong drop candidate; one = watch (vacation/leave)",
						},
				addSignals: { totalAdders, handles: addSignals, note: "empty until the reporter_added counter ships (Stage 3); threshold = 3+ adds of one handle among a team's fans" },
			},
			null,
			2,
		),
		{ headers: { "Content-Type": "application/json" } },
	);
}

/** Write one side's fresh cards to its KV key — or, when THIS scrape came back empty
 *  (outage / aborted run), re-put the last-good snapshot with a fresh TTL so the safety
 *  net can't age out mid-outage. Seeds from the LEGACY combined key when the side's own
 *  key doesn't exist yet (first post-split runs). Returns the card count now in KV. */
async function writeSideOrKeepLastGood(
	env: Env,
	ctx: ExecutionContext | undefined,
	key: string,
	fresh: unknown[],
	side: "club" | "player",
	ttl: number = SOCIAL_CACHE_TTL,
): Promise<number> {
	let cards = fresh;
	// Fresh cards are stamped with the write time (read back by the 15:00 retry check via KV list); a
	// keep-last-good re-put carries the OLD stamp, so an empty scrape still reads as "not refreshed today".
	let stamp: SnapshotStamp = { at: Date.now() };
	if (cards.length === 0) {
		const placement = side === "club" ? "home" : "feed";
		const [own, legacy] = await Promise.all([
			env.FEED_TAGS.getWithMetadata<SnapshotStamp>(key, "json") as Promise<{ value: unknown[] | null; metadata: SnapshotStamp | null }>,
			env.FEED_TAGS.get(SOCIAL_CACHE_KEY, "json") as Promise<Array<{ placement?: string }> | null>,
		]);
		cards = own.value ?? (legacy ?? []).filter((c) => c.placement === placement);
		stamp = { at: stampAt(own.metadata) };
		if (ctx) emitDiag(env, ctx, "socialScrapeEmpty", `${side}: kept last-good ${cards.length}`);
	}
	if (cards.length === 0) return 0; // nothing now, nothing before — keep KV as-is
	await env.FEED_TAGS.put(key, JSON.stringify(cards), { expirationTtl: ttl, metadata: stamp });
	return cards.length;
}

/** Fire the ASYNC Bright Data scrape for the 16 club handles. Results arrive minutes
 *  later at POST /brightdata-webhook (delivery params on the trigger: our endpoint URL +
 *  BD_WEBHOOK_SECRET echoed as the Authorization header). Returns a status note for
 *  /refresh-social. Only called when BRIGHTDATA_TOKEN + BD_WEBHOOK_SECRET are set. */
async function triggerBrightDataClubs(env: Env, ctx?: ExecutionContext): Promise<string> {
	const clubs = CLUB_HANDLES;
	// Discover-by-profile-URL with a per-profile cap — BD honors num_of_posts (unlike the
	// cheap Apify actor), which is what keeps us inside the free 5k records/mo.
	const inputs = clubs.map((h) => ({
		url: `https://www.instagram.com/${h.handle}/`,
		num_of_posts: BD_POSTS_PER_PROFILE,
	}));
	const params = new URLSearchParams({
		dataset_id: BRIGHTDATA_IG_DATASET,
		type: "discover_new",
		discover_by: "url",
		endpoint: `${PROXY_PUBLIC_ORIGIN}/brightdata-webhook`,
		auth_header: env.BD_WEBHOOK_SECRET as string,
		format: "json",
		uncompressed_webhook: "true",
	});
	const r = await fetch(`${BRIGHTDATA_API}/trigger?${params}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${env.BRIGHTDATA_TOKEN}`, "Content-Type": "application/json" },
		body: JSON.stringify(inputs),
	});
	if (!r.ok) {
		const body = await r.text().catch(() => "");
		if (ctx) emitDiag(env, ctx, "bdTriggerFail", `${r.status} ${body.slice(0, 60)}`);
		return `bd-trigger-failed:${r.status}`;
	}
	const json = (await r.json().catch(() => null)) as { snapshot_id?: string } | null;
	return `bd-triggered:${json?.snapshot_id ?? "?"}`;
}

/** Read the social snapshot (club + player sides merged), falling back per side to the
 *  legacy combined key until the split keys exist. [] if nothing yet. */
async function readSocialCards(env: Env): Promise<unknown[]> {
	const [club, poolA, poolB, playerLegacy, legacy] = await Promise.all([
		env.FEED_TAGS.get(SOCIAL_CLUB_KEY, "json") as Promise<unknown[] | null>,
		env.FEED_TAGS.get(poolKey("A"), "json") as Promise<unknown[] | null>,
		env.FEED_TAGS.get(poolKey("B"), "json") as Promise<unknown[] | null>,
		env.FEED_TAGS.get(SOCIAL_PLAYER_KEY, "json") as Promise<unknown[] | null>,
		env.FEED_TAGS.get(SOCIAL_CACHE_KEY, "json") as Promise<Array<{ placement?: string }> | null>,
	]);
	const legacyArr = legacy ?? [];
	const clubs = club ?? legacyArr.filter((c) => c.placement === "home");
	// Rotation: players = the MERGE of both pool snapshots (each refreshed on alternate runs, so
	// every featured player is served all week). Pre-rotation keys are fallback-only migration.
	const players =
		poolA || poolB
			? [...(poolA ?? []), ...(poolB ?? [])]
			: (playerLegacy ?? legacyArr.filter((c) => c.placement === "feed"));
	return [...clubs, ...players];
}

/** Filter the social snapshot to the requested teams + the allowed placements
 *  (Home wants "home", Feed wants "feed"). */
export function socialFor(
	cards: unknown[],
	teams: string[],
	placements: Set<string>,
	extraPlayers: Set<string> = new Set(),
): unknown[] {
	if (teams.length === 0 && extraPlayers.size === 0) return [];
	const wanted = new Set(teams);
	return (
		cards as Array<{ teamAbbreviation?: string; placement?: string; handle?: string; sourceType?: string }>
	).filter((c) => {
		if (!c.placement || !placements.has(c.placement)) return false;
		// A followed-team card…
		if (c.teamAbbreviation && wanted.has(c.teamAbbreviation)) return true;
		// …or a player the user follows across team lines (card `handle` is "@<ig>",
		// matched against the followed player-id set, Phase 3).
		if (extraPlayers.size > 0 && c.sourceType === "player" && c.handle) {
			return extraPlayers.has(c.handle.replace(/^@/, "").toLowerCase());
		}
		return false;
	});
}

/**
 * Classify the third-party Bluesky bucket (reporter + league-outlet posts): gate
 * relevance AND team-tag, then keep/drop per decideFeedItem against the requested
 * `teams`. A post about a followed club gets that club's abbr (color/label); a
 * genuinely league-wide NWSL-news post is kept league-wide; off-topic, non-followed
 * -team, and general-chatter posts are dropped. Each post's verdict is cached in KV
 * by its stable post id under a versioned key (`sv2-`, so the schema change
 * invalidates the old relevance-only verdicts); only never-seen posts hit Haiku on a
 * miss. Fails toward DROP when unjudged (KV miss + Haiku error/no key) — the club +
 * player fast paths keep the feed populated. KV writes are deferred via
 * ctx.waitUntil so tagging never blocks longer than the one Haiku round-trip.
 */
// Deterministic backstop for the Haiku social gate. A post that centers a NON-NWSL
// competition (England's WSL, Liga F, the UWCL, …) and carries NO NWSL/USWNT signal is
// dropped even if Haiku mislabels it `isNWSL` — Haiku is probabilistic, and these
// foreign-league false positives (e.g. a 5-month-old "WSL audience in Japan" post)
// should never reach the feed. Conservative: fires ONLY when a foreign-league phrase is
// present AND nothing ties the post to the NWSL, so genuine NWSL posts that merely name
// another league in comparison still pass (they'll carry an NWSL signal). `\bWSL\b` does
// not match inside "NWSL" (no word boundary before the W).
const FOREIGN_LEAGUE_RE =
	/\bWSL\b|women'?s super league|\bliga\s?f\b|frauen[-\s]?bundesliga|uefa women|women'?s champions league|\bUWCL\b|d1 arkema|premi[eè]re ligue/i;
const NWSL_SIGNAL_RE =
	/\bNWSL\b|\bUSWNT\b|national women'?s soccer|angel city|\bbay fc\b|boston legacy|chicago stars|gotham|houston dash|kansas city current|north carolina courage|orlando pride|portland thorns|racing louisville|san diego wave|seattle reign|utah royals|washington spirit/i;

export function centersNonNWSLLeague(text: string | undefined): boolean {
	if (!text) return false;
	return FOREIGN_LEAGUE_RE.test(text) && !NWSL_SIGNAL_RE.test(text);
}

async function classifySocialBluesky(
	cards: unknown[],
	teams: string[],
	env: Env,
	ctx: ExecutionContext,
): Promise<unknown[]> {
	const typed = cards as FeedCard[];
	if (typed.length === 0) return [];
	const followed = new Set(teams);
	const verdicts = await socialVerdicts(typed, env, ctx, "social");

	// 3. Keep + tag (or drop). Social fails CLOSED on an unjudged post. The league-wide
	//    bar is split by source: official LEAGUE outlets must clear the hard-news bar
	//    (requireLeagueNews), but REPORTERS don't — a reporter's value is exactly the
	//    analysis / rumor / transfer chatter that bar would drop, so general league-wide
	//    NWSL reporter posts are kept (still gated on isNWSL + still fail-closed). The
	//    curated flood guard (capCuratedPerDayPerClub) bounds how many any one reporter contributes per day.
	const keepers: unknown[] = [];
	for (const c of typed) {
		// Deterministic foreign-league backstop — drop before trusting the Haiku verdict
		// (also catches stale cached verdicts, no cache-key bump needed).
		if (centersNonNWSLLeague(c.bodyText)) continue;
		const v = c.id ? verdicts.get(c.id) : undefined;
		const isReporter = c.sourceType === "reporter";
		const d = decideFeedItem(v, followed, { requireLeagueNews: !isReporter, failClosed: true });
		if (!d.keep) continue;
		if (d.abbr) {
			c.teamAbbreviation = d.abbr;
			c.isLeague = false;
		} else {
			c.teamAbbreviation = undefined;
			c.isLeague = true;
		}
		keepers.push(c);
	}
	return keepers;
}

/** The Haiku social verdicts for a set of Bluesky cards: cached `sv3-<id>` verdicts first (one KV
 *  read per card), misses classified in HAIKU_BATCH batches and written back. Shared by the
 *  reporter/league gate (classifySocialBluesky) and the Club Beat `mixed` gate (buildBeatCards).
 *  A Haiku failure leaves those posts unjudged (callers fail CLOSED) and emits `haikuFailure` —
 *  never silent. `onHaikuCall` lets a budgeted caller count the external call. */
async function socialVerdicts(
	typed: FeedCard[],
	env: Env,
	ctx: ExecutionContext,
	scope: string,
	onHaikuCall?: () => void,
): Promise<Map<string, SocialVerdict>> {
	const verdicts = new Map<string, SocialVerdict>();
	// sv2→sv3 (2026-08-16): player-centric international rule — bump orphans week-old verdicts
	// judged under the old "USWNT-only" policy so the new rule applies immediately.
	const vkey = (id: string) => `sv3-${id}`;

	// 1. Load cached verdicts in ONE ContentStore batch (never KV — docs/decisions.md 2026-10-08).
	const cached = await contentGet(env, ctx, typed.filter((c) => c.id).map((c) => vkey(c.id!)));
	const uncached: FeedCard[] = [];
	for (const c of typed) {
		if (!c.id) continue;
		const v = parseJSON<SocialVerdict>(cached.get(vkey(c.id)));
		if (v) verdicts.set(c.id, v);
		else uncached.push(c);
	}
	const fresh: ContentPut[] = [];

	// 2. Classify the misses via Haiku, batched. No key / a failed batch → those stay unjudged
	//    (callers fail CLOSED) and it's LOUD (`haikuFailure`), never a silent empty.
	if (uncached.length > 0 && !env.ANTHROPIC_API_KEY) {
		emitDiag(env, ctx, "haikuFailure", `${scope}: no ANTHROPIC_API_KEY — ${uncached.length} post(s) unjudged`);
	}
	if (uncached.length > 0 && env.ANTHROPIC_API_KEY) {
		const playerMap = featuredPlayerMapBlock(await loadPlayerSocial(env));
		for (let i = 0; i < uncached.length; i += HAIKU_BATCH) {
			const batch = uncached.slice(i, i + HAIKU_BATCH);
			let out: SocialVerdict[] | null;
			try {
				onHaikuCall?.();
				out = await haikuClassifySocialBatch(batch, env.ANTHROPIC_API_KEY, playerMap);
			} catch (e) {
				out = null; // fail closed: this batch stays unjudged → dropped by the caller
				emitDiag(env, ctx, "haikuFailure", `${scope}: ${String((e as Error)?.message ?? e).slice(0, 80)} (${batch.length} unjudged)`);
			}
			if (out) {
				for (const v of out) {
					if (!v?.id) continue;
					const tms = (v.teams ?? []).filter((t) => NEWS_TEAM_ABBR_SET.has(t));
					const clean: SocialVerdict = {
						id: v.id,
						isNWSL: v.isNWSL === true,
						teams: tms,
						leagueNews: v.leagueNews === true,
					};
					verdicts.set(v.id, clean);
					fresh.push({ key: vkey(v.id), value: JSON.stringify(clean), ttlSec: TAG_TTL });
				}
			}
		}
	}
	// One batched store write for every new verdict (was one KV write per post).
	if (fresh.length) ctx.waitUntil(contentPut(env, ctx, fresh).then(() => undefined));
	return verdicts;
}

/** Classify one batch of social posts via a single Haiku call (forced JSON). */
async function haikuClassifySocialBatch(
	cards: FeedCard[],
	apiKey: string,
	playerMap: string,
	model: string = HAIKU_MODEL,
	onUsage?: (u: ClassifierUsage) => void,
	effort?: string,
): Promise<SocialVerdict[]> {
	const list = cards
		.map((c) => {
			const handle = (c.handle ?? "").replace(/^@/, "");
			const text = (c.bodyText ?? "").replace(/\s+/g, " ").slice(0, 400);
			return `[${c.id}] @${handle}: ${text}`;
		})
		.join("\n\n");

	const { text, usage } = await classifierCall(
		apiKey,
		model,
		`${SOCIAL_POLICY}\n\n${playerMap}\n\nClassify each post. Echo its id exactly.\n\n${list}`,
		SOCIAL_SCHEMA,
		"haiku",
		effort,
	);
	onUsage?.(usage);
	return (JSON.parse(text) as { verdicts?: SocialVerdict[] }).verdicts ?? [];
}

// ---------------------------------------------------------------------------
// Haiku relevance gate + team-tagging for News cards (B1). Same KV-cache + batch
// mechanics as filterReporterRelevance; the verdict both gates on NWSL relevance
// (the per-outlet feeds carry non-NWSL items — PWHL, WSL, men's soccer) and tags
// the keepers to team(s).
// ---------------------------------------------------------------------------

interface NewsVerdict {
	id: string;
	isNWSL: boolean;
	teams: string[];
}

/**
 * Gate each news card on NWSL relevance, tag the keepers to team(s), AND filter by
 * the requested `teams` (verdict KV-cached by card id, ~7d). Per decideFeedItem: a
 * card judged non-NWSL is dropped; a card tagged to specific team(s) is kept ONLY if
 * one is followed (tagged for color), else dropped (someone else's team); a
 * league-wide NWSL card is kept league-wide and shown to all followers. News fails
 * OPEN (no key / Haiku error → kept league-wide) so an outage degrades to the
 * un-gated feed rather than an empty chip. Unknown abbreviations are ignored.
 */
async function tagNewsTeams(
	cards: NewsCard[],
	teams: string[],
	env: Env,
	ctx: ExecutionContext,
	allowHaiku = true,
): Promise<NewsCard[]> {
	if (cards.length === 0) return cards;
	return applyNewsVerdicts(cards, await newsVerdicts(cards, env, ctx, allowHaiku), teams);
}

/** News verdicts for these cards: cached `nv3-<id>` first (one ContentStore batch read), misses via Haiku in
 *  HAIKU_BATCH batches (written back) — unless `allowHaiku` is false (the request-path fallback), in which
 *  case misses stay unjudged and fail OPEN. Since 2026-10-08 this runs in the hourly sources refresh (the
 *  verdict is stored on each snapshot item), never when a fan opens Social. */
async function newsVerdicts(
	cards: NewsCard[],
	env: Env,
	ctx: ExecutionContext,
	allowHaiku: boolean,
): Promise<Map<string, NewsVerdict>> {
	const verdicts = new Map<string, NewsVerdict>();
	if (cards.length === 0) return verdicts;
	// The key is versioned (`nv3-`) so a policy/schema change rolls by bumping the version rather than
	// waiting out every cached verdict's TTL. (nv1→nv2: dropped the USWNT/NT allowance. nv2→nv3,
	// 2026-08-16: that exclusion is REVERSED into the unified player-centric international rule.)
	const vkey = (id: string) => `nv3-${id}`;
	const cached = await contentGet(env, ctx, cards.map((c) => vkey(c.id)));
	const uncached: NewsCard[] = [];
	for (const c of cards) {
		const v = parseJSON<NewsVerdict>(cached.get(vkey(c.id)));
		if (v) verdicts.set(c.id, v);
		else uncached.push(c);
	}
	if (!allowHaiku || uncached.length === 0) return verdicts;
	if (!env.ANTHROPIC_API_KEY) {
		emitDiag(env, ctx, "haikuFailure", `news: no ANTHROPIC_API_KEY — ${uncached.length} article(s) unjudged, kept league-wide`);
		return verdicts;
	}
	const playerMap = featuredPlayerMapBlock(await loadPlayerSocial(env));
	const fresh: ContentPut[] = [];
	for (let i = 0; i < uncached.length; i += HAIKU_BATCH) {
		const batch = uncached.slice(i, i + HAIKU_BATCH);
		let out: NewsVerdict[] | null;
		try {
			out = await haikuTagNewsBatch(batch, env.ANTHROPIC_API_KEY, playerMap);
		} catch (e) {
			out = null; // fail open: batch unjudged → kept league-wide
			emitDiag(env, ctx, "haikuFailure", `news: ${String((e as Error)?.message ?? e).slice(0, 80)} (${batch.length} unjudged, kept league-wide)`);
		}
		for (const v of out ?? []) {
			if (!v?.id) continue;
			const teams = (v.teams ?? []).filter((t) => NEWS_TEAM_ABBR_SET.has(t));
			const clean: NewsVerdict = { id: v.id, isNWSL: v.isNWSL !== false, teams };
			verdicts.set(v.id, clean);
			fresh.push({ key: vkey(v.id), value: JSON.stringify(clean), ttlSec: TAG_TTL });
		}
	}
	if (fresh.length) ctx.waitUntil(contentPut(env, ctx, fresh).then(() => undefined));
	return verdicts;
}

/** Keep + tag (or drop) news cards per the shared rule — pure, cheap, per request. News fails OPEN on an
 *  unjudged card (kept league-wide) and has no league-news bar (an article is news). Returns COPIES (the
 *  snapshot items are shared across requests). */
function applyNewsVerdicts(cards: NewsCard[], verdicts: Map<string, NewsVerdict>, teams: string[]): NewsCard[] {
	const followed = new Set(teams);
	const keepers: NewsCard[] = [];
	for (const c of cards) {
		const d = decideFeedItem(verdicts.get(c.id), followed, { requireLeagueNews: false, failClosed: false });
		if (!d.keep) continue;
		const { nwslVerdict: _stored, ...card } = c as NewsCard & { nwslVerdict?: NewsVerdict };
		keepers.push(d.abbr ? { ...card, teamAbbreviation: d.abbr, isLeague: false } : { ...card, teamAbbreviation: undefined, isLeague: true });
	}
	return keepers;
}

/** Tag one batch of news cards to team(s) via a single Haiku call (forced JSON). */
async function haikuTagNewsBatch(
	cards: NewsCard[],
	apiKey: string,
	playerMap: string,
	model: string = HAIKU_MODEL,
	onUsage?: (u: ClassifierUsage) => void,
	effort?: string,
): Promise<NewsVerdict[]> {
	const list = cards
		.map((c) => {
			const src = c.sourceName ?? "";
			const headline = (c.headline ?? "").replace(/\s+/g, " ").slice(0, 200);
			const blurb = (c.blurb ?? "").replace(/\s+/g, " ").slice(0, 200);
			return `[${c.id}] (${src}) ${headline}${blurb ? ` — ${blurb}` : ""}`;
		})
		.join("\n\n");

	const { text, usage } = await classifierCall(
		apiKey,
		model,
		`${NEWS_POLICY}\n\n${playerMap}\n\nTag each article. Echo its id exactly.\n\n${list}`,
		NEWS_SCHEMA,
		"haiku news",
		effort,
	);
	onUsage?.(usage);
	return (JSON.parse(text) as { verdicts?: NewsVerdict[] }).verdicts ?? [];
}

const TRIVIA_TTL = 6 * 3600; // 6h edge cache — the question pool changes rarely (owner reloads via scripts/load_trivia.mjs)
const TRIVIA_BRIDGE_TTL = 300; // 5m — a BRIDGE slice (no grouped pool yet) is transitional; short-cache it so a
// publish becomes visible within minutes instead of being masked by a stale bridge entry for the full 6h.
const TRIVIA_POOL_KEY = "trivia-pool-v1"; // KV key for the owner-loaded question pool

/** NWSL Trivia's question serving. Two shapes for a clean rollout:
 *   • `GET /trivia?round=<editionKey>` (current app) — returns THAT round's pre-grouped 10 questions from the
 *     v2 doc (routine-generated, no in-year repeats). Missing/future rounds WRAP to the stored season (a
 *     missed annual refresh degrades to cross-year repeats, never empty) + emit a throttled stale diag.
 *   • `GET /trivia` with NO round (legacy app builds) — the flat v1 pool the app slices client-side; kept so
 *     builds in the wild keep working. Retire after the min-build gate clears. */
async function handleTrivia(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const round = url.searchParams.get("round");
	if (!round) return handleTriviaLegacyFlat(url, env, ctx);

	const cache = caches.default;
	const cacheUrl = new URL(url);
	cacheUrl.search = "";
	cacheUrl.searchParams.set("cv", "3"); // v2 = the round-grouped doc; bump to abandon stale edge entries
	cacheUrl.searchParams.set("round", round);
	const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");

	let doc: TriviaPoolDoc | null = null;
	try {
		doc = (await env.FEED_TAGS.get(TRIVIA_POOL_V2_KEY, "json")) as TriviaPoolDoc | null;
	} catch {
		return serveStaleOr502(env, ctx, cache, cacheKey, url.pathname);
	}

	const resolved = resolveRound(doc, round);
	let questions: TriviaQuestion[];
	let isBridge = false;
	if (resolved) {
		questions = resolved.questions;
		if (resolved.wrapped && doc) {
			// The requested round isn't in the stored season → a missed annual refresh; we serve a prior year
			// (cross-year repeat, acceptable) but say so LOUDLY server-side, throttled 1/day (KHG stale pattern).
			ctx.waitUntil((async () => {
				const THROTTLE_KEY = "trivia:stale-diag-at";
				const last = Number(await env.FEED_TAGS.get(THROTTLE_KEY)) || 0;
				if (Date.now() - last > 24 * 3600 * 1000) {
					await env.FEED_TAGS.put(THROTTLE_KEY, String(Date.now()), { expirationTtl: 7 * 24 * 3600 });
					emitDiag(env, ctx, "triviaStaleServe", `requested ${round}, wrapped to stored season ${doc.season} — annual refresh missed`);
				}
			})());
		}
	} else {
		// BRIDGE (no v2 doc published yet — the Phase-1→Phase-2 content gap): serve a deterministic round
		// sliced from the legacy flat pool so a round-aware build isn't empty. Falls away the moment the
		// grouped v2 doc lands.
		isBridge = true;
		const parsed = parseEditionKey(round);
		const flat = ((await env.FEED_TAGS.get(TRIVIA_POOL_KEY, "json")) as TriviaQuestion[] | null) ?? [];
		questions = parsed ? sliceFlatPool(flat, parsed.round, DEFAULT_GROUP_CONFIG.perRound) : [];
	}

	const headers = new Headers();
	headers.set("Content-Type", "application/json");
	// Never long-cache an empty round (pre-load / never-published) — the app shows an honest error and
	// re-checks each launch. A real GROUPED round is frozen for the season → full 6h TTL. A BRIDGE slice is
	// transitional → short TTL so the first publish (or an annual re-group) isn't masked by a stale bridge.
	const ttl = questions.length === 0 ? 0 : isBridge ? TRIVIA_BRIDGE_TTL : TRIVIA_TTL;
	headers.set("Cache-Control", ttl > 0 ? `public, max-age=${ttl}` : "no-store");
	const body = new Response(JSON.stringify(questions), { status: 200, headers });
	if (ttl > 0) ctx.waitUntil(cache.put(cacheKey, body.clone()));
	return withCacheStatus(body, "MISS");
}

/** LEGACY flat pool (no `round` param): the owner-loaded `[TriviaQuestion]` array straight from KV. Kept for
 *  old app builds that slice client-side; safe to serve `[]` before the pool exists. */
async function handleTriviaLegacyFlat(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const cache = caches.default;
	// Normalized, versioned cache key: the pool is league-wide, so every request
	// (with or without a cache-busting query) maps to ONE entry. `cv` is a manual
	// cache-version lever — bump it to abandon a stale edge entry without waiting
	// out the TTL.
	const cacheUrl = new URL(url);
	cacheUrl.search = "";
	cacheUrl.searchParams.set("cv", "1");
	const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");

	let pool: unknown[] = [];
	try {
		pool = ((await env.FEED_TAGS.get(TRIVIA_POOL_KEY, "json")) as unknown[] | null) ?? [];
	} catch {
		// A KV read failure serves a stale copy if we have one, else 502 (the app
		// falls back to its seed on any non-2xx).
		return serveStaleOr502(env, ctx, cache, cacheKey, url.pathname);
	}

	const headers = new Headers();
	headers.set("Content-Type", "application/json");
	// Never cache an EMPTY pool — at the edge OR on the client. A `[]` sent with a 6h max-age
	// would make URLSession keep serving "no trivia" for 6h after a load; `no-store` re-checks
	// each launch until the pool exists. Only a real pool gets the long TTL + edge cache.
	headers.set("Cache-Control", pool.length > 0 ? `public, max-age=${TRIVIA_TTL}` : "no-store");
	const body = new Response(JSON.stringify(pool), { status: 200, headers });
	if (pool.length > 0) {
		ctx.waitUntil(cache.put(cacheKey, body.clone()));
	}
	return withCacheStatus(body, "MISS");
}

const KNOWHER_TTL = 5 * 60; // 5 min — SHORT so owner content edits (iteration + the weekly swap) go live
// near-instantly, not after 6h. The pool is tiny, so a 5-min edge/client cache still sheds ~all load.

/** Know Her Game's weekly pool, filtered to the requested `teams` (docs §3/§4): the app
 *  fetches `?teams=WAS,POR` and gets only those followed teams' featured players. Returns an
 *  empty `players` array (never cached) when the pool hasn't been loaded — the app then hides
 *  the game (online-only, no seed). Content lives in KV `knowher-pool-v1`, loaded by the owner
 *  via GET /knowher/admin (manual mode) or the deferred auto generator. */
async function handleKnowHer(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const teams = normalizeTeams(url.searchParams.get("teams"));

	const cache = caches.default;
	const cacheUrl = new URL(url);
	cacheUrl.search = "";
	cacheUrl.searchParams.set("teams", teams.join(","));
	cacheUrl.searchParams.set("cv", "2"); // bump to abandon the old 6h-TTL edge entries on deploy
	const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");

	let pool: KnowHerPool | null;
	try {
		pool = (await env.FEED_TAGS.get(KNOWHER_POOL_KEY, "json")) as KnowHerPool | null;
	} catch {
		// A KV read failure serves a stale copy if we have one, else 502 (the app treats any
		// non-2xx as "couldn't load" and hides the game — no seed fallback, online-only).
		return serveStaleOr502(env, ctx, cache, cacheKey, url.pathname);
	}

	const filtered = pool ? filterPoolByTeams(pool, teams) : { weekKey: "", season: 0, players: [] };
	const hasPlayers = filtered.players.length > 0;
	// Staleness telemetry (BIWEEKLY-automation watchdog): a KHG edition is live for 2 ISO weeks, so a
	// pool stamped the current OR the immediately-previous ISO week is healthy. Only a pool ≥2 weeks
	// behind means a biweekly generation run was missed — the app keeps serving the old players
	// (deliberate graceful degradation), but that must be LOUD server-side. Throttled to one diag/day.
	const currentWeek = isoWeekKey();
	const prevWeek = isoWeekKey(new Date(Date.now() - 7 * 86_400_000));
	if (pool && pool.weekKey !== currentWeek && pool.weekKey !== prevWeek) {
		const month = new Date().getUTCMonth() + 1;
		if (month >= 3 && month <= 11) {
			ctx.waitUntil((async () => {
				const THROTTLE_KEY = "knowher:stale-diag-at";
				const last = Number(await env.FEED_TAGS.get(THROTTLE_KEY)) || 0;
				if (Date.now() - last > 24 * 3600 * 1000) {
					await env.FEED_TAGS.put(THROTTLE_KEY, String(Date.now()), { expirationTtl: 7 * 24 * 3600 });
					emitDiag(env, ctx, "knowherStaleWeek", `serving ${pool.weekKey}, current ${currentWeek} (biweekly: prev ${prevWeek} also ok)`);
				}
			})());
		}
	}
	const headers = new Headers();
	headers.set("Content-Type", "application/json");
	// Never cache an EMPTY result — not at the edge AND not on the client. An empty response
	// means the game isn't available yet (pre-load / offseason / no featured followed team); if
	// the CLIENT caches that for 6h (URLSession honors max-age), it keeps showing "no game" long
	// after the pool is loaded. `no-store` makes the app re-check every launch until content lands.
	headers.set("Cache-Control", hasPlayers ? `public, max-age=${KNOWHER_TTL}` : "no-store");
	const body = new Response(JSON.stringify(filtered), { status: 200, headers });
	if (hasPlayers) {
		ctx.waitUntil(cache.put(cacheKey, body.clone()));
	}
	return withCacheStatus(body, "MISS");
}

/** `POST /knowher/ingest` — the automated weekly publish (the scheduled Claude routine's target).
 *  Auth = the dedicated `x-ingest-key` (KNOWHER_INGEST_KEY secret; unset → always 401, same
 *  fail-closed rule as adminAuthed). Body = the generated pool JSON, either raw or wrapped as
 *  `{ pool }` (the generator emits the raw document; the wrapper matches the admin op's shape).
 *  Delegates to the ONE publish path (validate → KV → markFeatured). Diags: every accept AND
 *  every rejection — the weekly pipeline has no human watching the POST. */
async function handleKnowHerIngest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method not allowed. Use POST.", { status: 405, headers: { Allow: "POST" } });
	}
	const key = (env as unknown as KnowHerEnv).KNOWHER_INGEST_KEY;
	if (!key || request.headers.get("x-ingest-key") !== key) {
		emitDiag(env, ctx, "knowherIngestAuth", key ? "bad x-ingest-key" : "KNOWHER_INGEST_KEY unset");
		return new Response(JSON.stringify({ error: "unauthorized" }), {
			status: 401, headers: { "Content-Type": "application/json" },
		});
	}
	let body: Record<string, unknown>;
	try {
		body = (await request.json()) as Record<string, unknown>;
	} catch {
		emitDiag(env, ctx, "knowherIngestReject", "body is not JSON");
		return new Response(JSON.stringify({ error: "body must be JSON" }), {
			status: 400, headers: { "Content-Type": "application/json" },
		});
	}
	// requireSource: the ingest path is now the VERIFIER's publish — it only ever posts a gate-passed pool,
	// and every human question must carry the `source` the verifier re-confirmed it from.
	const result = await publishKnowHerPool(env as unknown as KnowHerEnv, body.pool ?? body, { requireSource: true });
	if ("error" in result) {
		emitDiag(env, ctx, "knowherIngestReject", result.error.slice(0, 70));
		return new Response(JSON.stringify(result), { status: 400, headers: { "Content-Type": "application/json" } });
	}
	emitDiag(env, ctx, "knowherIngestOk", `${result.weekKey} players=${result.playerCount}`);
	return new Response(JSON.stringify(result), { status: 200, headers: { "Content-Type": "application/json" } });
}

/** `POST /knowher/candidate` — the GENERATOR routine stages its pool here (auth: the weaker
 *  x-candidate-key). Validates shape + club-completeness + per-fact source, but does NOT go live and does
 *  NOT touch the featured ledger. `GET /knowher/candidate` — the VERIFIER routine reads it back (auth: the
 *  stronger x-ingest-key, since only the verifier should see/act on it). This is the split that stops the
 *  generator from being judge of its own work: it can stage, only the verifier can publish. */
async function handleKnowHerCandidate(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const kenv = env as unknown as KnowHerEnv;
	const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
	if (request.method === "GET") {
		// Verifier read — gated by the publish key (only the verifier reads candidates).
		const key = kenv.KNOWHER_INGEST_KEY;
		if (!key || request.headers.get("x-ingest-key") !== key) {
			emitDiag(env, ctx, "knowherCandidateAuth", key ? "bad x-ingest-key (GET)" : "KNOWHER_INGEST_KEY unset");
			return json({ error: "unauthorized" }, 401);
		}
		const cand = await readKnowHerCandidate(kenv);
		if (!cand) return json({ error: "no candidate staged" }, 404);
		return json(cand);
	}
	if (request.method === "POST") {
		// Generator stage — gated by the WEAKER candidate key (can stage, never publish).
		const key = kenv.KNOWHER_CANDIDATE_KEY_SECRET;
		if (!key || request.headers.get("x-candidate-key") !== key) {
			emitDiag(env, ctx, "knowherCandidateAuth", key ? "bad x-candidate-key" : "KNOWHER_CANDIDATE_KEY_SECRET unset");
			return json({ error: "unauthorized" }, 401);
		}
		let body: Record<string, unknown>;
		try { body = (await request.json()) as Record<string, unknown>; }
		catch { emitDiag(env, ctx, "knowherCandidateReject", "body is not JSON"); return json({ error: "body must be JSON" }, 400); }
		const result = await stageKnowHerCandidate(kenv, body.pool ?? body);
		if ("error" in result) {
			emitDiag(env, ctx, "knowherCandidateReject", result.error.slice(0, 70));
			return json(result, 400);
		}
		emitDiag(env, ctx, "knowherCandidateStaged", `${result.weekKey} players=${result.playerCount} human=${result.humanQuestions}`);
		return json({ ...result, note: "Staged for the verify gate — NOT live. The verifier re-confirms each fact, then publishes." });
	}
	return new Response("Method not allowed. Use GET (verifier) or POST (generator).", { status: 405, headers: { Allow: "GET, POST" } });
}

/** `POST /knowher/candidate/bio` — the BIO routine stages its career/bio-only partial (auth: the weaker
 *  x-candidate-key). `GET /knowher/candidate/bio` — the FUN routine reads it back (SAME candidate key: both
 *  are the generation half, and neither publishes; only the verifier holds the ingest key). The fun routine
 *  appends its fun facts and stages the COMBINED pool at /knowher/candidate, which the verifier reads
 *  unchanged. This is the intermediate hand-off of the 2026-09-07 3-routine split (bio → fun → verify): two
 *  isolated generators instead of one, so neither carries both jobs in a single context window. */
async function handleKnowHerBioCandidate(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const kenv = env as unknown as KnowHerEnv;
	const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
	// Both methods are the GENERATION tier — gated by the WEAKER candidate key (can stage/read the partial,
	// never publish). The verifier's stronger ingest key never touches this intermediate artifact.
	const key = kenv.KNOWHER_CANDIDATE_KEY_SECRET;
	if (!key || request.headers.get("x-candidate-key") !== key) {
		emitDiag(env, ctx, "knowherBioAuth", key ? "bad x-candidate-key" : "KNOWHER_CANDIDATE_KEY_SECRET unset");
		return json({ error: "unauthorized" }, 401);
	}
	if (request.method === "GET") {
		const cand = await readBioCandidate(kenv);
		if (!cand) return json({ error: "no bio partial staged" }, 404);
		return json(cand);
	}
	if (request.method === "POST") {
		let body: Record<string, unknown>;
		try { body = (await request.json()) as Record<string, unknown>; }
		catch { emitDiag(env, ctx, "knowherBioReject", "body is not JSON"); return json({ error: "body must be JSON" }, 400); }
		const result = await stageBioCandidate(kenv, body.pool ?? body);
		if ("error" in result) {
			emitDiag(env, ctx, "knowherBioReject", result.error.slice(0, 70));
			return json(result, 400);
		}
		emitDiag(env, ctx, "knowherBioStaged", `${result.weekKey} players=${result.playerCount} bio=${result.bioQuestions}`);
		return json({ ...result, note: "Bio partial staged — NOT live. The fun routine appends fun facts, then stages the combined pool at /knowher/candidate." });
	}
	return new Response("Method not allowed. Use GET (fun routine) or POST (bio routine).", { status: 405, headers: { Allow: "GET, POST" } });
}

/** `POST /trivia/ingest` — the VERIFIER routine (or the owner, supervised) publishes the yearly Trivia pool.
 *  Auth = x-ingest-key (TRIVIA_INGEST_KEY; unset → 401). Body = the flat verified `[TriviaQuestion]` (or
 *  `{ questions }`). `?season=YYYY` (required) is the season to group for; `?dryRun=1` groups+validates
 *  without writing; `?force=1` overrides the "don't rewrite an already-published season" guard. Delegates to
 *  the ONE publish path (validate → group → KV). Diags every accept AND rejection (no human watches the POST). */
async function handleTriviaIngest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") return new Response("Method not allowed. Use POST.", { status: 405, headers: { Allow: "POST" } });
	const tenv = env as unknown as TriviaEnv;
	const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
	const key = tenv.TRIVIA_INGEST_KEY;
	if (!key || request.headers.get("x-ingest-key") !== key) {
		emitDiag(env, ctx, "triviaIngestAuth", key ? "bad x-ingest-key" : "TRIVIA_INGEST_KEY unset");
		return json({ error: "unauthorized" }, 401);
	}
	const url = new URL(request.url);
	const season = parseInt(url.searchParams.get("season") ?? "", 10);
	if (!Number.isInteger(season)) return json({ error: "missing/invalid ?season=YYYY" }, 400);
	const dryRun = url.searchParams.get("dryRun") === "1";
	const force = url.searchParams.get("force") === "1";
	let body: unknown;
	try { body = await request.json(); }
	catch { emitDiag(env, ctx, "triviaIngestReject", "body is not JSON"); return json({ error: "body must be JSON" }, 400); }
	const result = await publishTriviaPool(tenv, body, { season, dryRun, force });
	if ("error" in result) {
		// Group-infeasibility is the loud, pageable failure (the pool couldn't satisfy the round constraints);
		// everything else is a plain reject.
		const kind = /infeasible|^round \d+/.test(result.error) ? "triviaGroupInfeasible" : "triviaIngestReject";
		emitDiag(env, ctx, kind, result.error.slice(0, 90));
		return json(result, 400);
	}
	emitDiag(env, ctx, "triviaIngestOk", `season ${result.season} ${result.roundCount}×${result.perRound} lib=${result.library}${result.dryRun ? " (dryRun)" : ""}`);
	return json(result);
}

/** `POST /trivia/candidate` — the GENERATOR routine stages a category-BATCH (auth: weak x-candidate-key),
 *  MERGED into the accumulating yearly library. `GET /trivia/candidate` — the VERIFIER reads the whole staged
 *  library back (auth: strong x-ingest-key). Same generator-can't-judge-itself split as KHG; staging is never
 *  live. */
async function handleTriviaCandidate(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const tenv = env as unknown as TriviaEnv;
	const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
	if (request.method === "GET") {
		const key = tenv.TRIVIA_INGEST_KEY;
		if (!key || request.headers.get("x-ingest-key") !== key) {
			emitDiag(env, ctx, "triviaCandidateAuth", key ? "bad x-ingest-key (GET)" : "TRIVIA_INGEST_KEY unset");
			return json({ error: "unauthorized" }, 401);
		}
		const cand = await readTriviaCandidate(tenv);
		if (!cand) return json({ error: "no candidate staged" }, 404);
		return json(cand);
	}
	if (request.method === "POST") {
		const key = tenv.TRIVIA_CANDIDATE_KEY;
		if (!key || request.headers.get("x-candidate-key") !== key) {
			emitDiag(env, ctx, "triviaCandidateAuth", key ? "bad x-candidate-key" : "TRIVIA_CANDIDATE_KEY unset");
			return json({ error: "unauthorized" }, 401);
		}
		let body: unknown;
		try { body = await request.json(); }
		catch { emitDiag(env, ctx, "triviaCandidateReject", "body is not JSON"); return json({ error: "body must be JSON" }, 400); }
		const result = await stageTriviaCandidate(tenv, body);
		if ("error" in result) { emitDiag(env, ctx, "triviaCandidateReject", result.error.slice(0, 90)); return json(result, 400); }
		emitDiag(env, ctx, "triviaCandidateStaged", `+${result.added} → ${result.total} staged`);
		return json({ ...result, note: "Staged into the yearly library — NOT live. The verifier re-confirms, then publishes." });
	}
	return new Response("Method not allowed. Use GET (verifier) or POST (generator).", { status: 405, headers: { Allow: "GET, POST" } });
}

/** `POST /knowher/candidate/verified` — the VERIFIER stages its cleaned, HUMAN-ONLY pool here (auth: the
 *  publish key, since only the verifier reaches this). This is NOT live: the Monday publish-verified pass
 *  injects fresh stats + Lever 1 and publishes. A short-of-5-human player is rejected (400) so the hold
 *  surfaces at the verifier, on the weekend, when the owner can still hand-fix. (2026-08-12 split.) */
async function handleKnowHerVerifiedCandidate(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method not allowed. Use POST.", { status: 405, headers: { Allow: "POST" } });
	}
	const kenv = env as unknown as KnowHerEnv;
	const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
	const key = kenv.KNOWHER_INGEST_KEY;
	if (!key || request.headers.get("x-ingest-key") !== key) {
		emitDiag(env, ctx, "knowherVerifiedAuth", key ? "bad x-ingest-key" : "KNOWHER_INGEST_KEY unset");
		return json({ error: "unauthorized" }, 401);
	}
	let body: Record<string, unknown>;
	try { body = (await request.json()) as Record<string, unknown>; }
	catch { emitDiag(env, ctx, "knowherVerifiedReject", "body is not JSON"); return json({ error: "body must be JSON" }, 400); }
	const result = await stageVerifiedCandidate(kenv, body.pool ?? body);
	if ("error" in result) {
		emitDiag(env, ctx, "knowherVerifiedReject", result.error.slice(0, 70));
		return json(result, 400);
	}
	emitDiag(env, ctx, "knowherVerifiedStaged", `${result.weekKey} players=${result.playerCount}`);
	return json({ ...result, note: "Verified human-only pool staged — NOT live. Monday's publish-verified pass injects fresh stats + publishes." });
}

/** `POST /knowher/publish-verified` — the MONDAY half of the split (2026-08-12). The watcher's Monday
 *  10:00-UTC pass calls this (via the service binding, holding the publish key); the owner also curls it for
 *  the supervised first run. Reads the weekend-verified pool, injects FRESH ESPN stats (so Sunday-night
 *  games count) + Lever 1, and publishes. Every outcome diags: an unattended 3am publish must be loud. */
async function handleKnowHerPublishVerified(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") {
		return new Response("Method not allowed. Use POST.", { status: 405, headers: { Allow: "POST" } });
	}
	const kenv = env as unknown as KnowHerEnv;
	const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });
	const key = kenv.KNOWHER_INGEST_KEY;
	if (!key || request.headers.get("x-ingest-key") !== key) {
		emitDiag(env, ctx, "knowherPublishVerifiedAuth", key ? "bad x-ingest-key" : "KNOWHER_INGEST_KEY unset");
		return json({ error: "unauthorized" }, 401);
	}
	// ?dryRun=1 — the supervised first run: assemble + validate the Monday pool but write NOTHING live.
	const dryRun = new URL(request.url).searchParams.get("dryRun") === "1";
	// THE CALENDAR GATE (2026-09-14): a paused round (no NWSL fixture in this round's 14-day window —
	// offseason / a break) publishes NOTHING, so the phone's nudge (same calendar) and the game agree.
	// 200 + `skipped` (not an error): the watcher logs the body; the last edition simply stays live.
	// Fails OPEN (calendar unavailable → publish as before) so a derivation blip can't silence a real round.
	const thisMonday = khgYMD(khgMondayStart(new Date()));
	const calendar = await loadKnowHerCalendar(env, fetchKHGCalendarEvents, KHG_COMPILED_ANCHOR, new Date(),
		(kind, detail) => emitDiag(env, ctx, kind, detail));
	if (calendar && isKHGPausedMonday(calendar, thisMonday)) {
		const why = calendar.seasonEnd && thisMonday >= calendar.seasonEnd ? "season over" : "no fixtures in window";
		emitDiag(env, ctx, "knowherPublishPaused", `${thisMonday} (${why})`);
		return json({ skipped: "paused", monday: thisMonday, reason: why, seasonEnd: calendar.seasonEnd,
			note: `Nothing published; the current edition stays live. Override: /admin/khg-calendar?live=${thisMonday}` });
	}
	let result;
	try {
		result = await publishVerifiedPool(kenv, { dryRun });
	} catch (e) {
		// A thrown error here (e.g. ESPN unreachable for the stat fetch) means we could NOT build the pool —
		// so nothing publishes and the last edition stays live. Loud, never a silent non-publish.
		const msg = `${(e as Error).message ?? e}`;
		emitDiag(env, ctx, "knowherPublishVerifiedError", msg.slice(0, 70));
		return json({ error: msg }, 500);
	}
	if ("error" in result) {
		// A held run (a player below the floor even with stat top-up, or no candidate staged) — report every
		// held player + reason so the owner sees exactly what fell short.
		emitDiag(env, ctx, "knowherPublishVerifiedHeld", `${result.error.slice(0, 60)}${result.held ? ` [${result.held.length}]` : ""}`);
		return json(result, result.held ? 409 : 404);
	}
	if (result.lever1.length > 0) {
		// Lever 1 fired for ≥1 player — loud but not fatal (the run still published on time). Names them so
		// the owner can improve those players' human facts next cycle.
		emitDiag(env, ctx, "knowherLever1", result.lever1.map((f) => `${f.team}:${f.human}h+${f.stat}s`).join(" "));
	}
	emitDiag(env, ctx, "knowherPublishVerifiedOk", `${result.dryRun ? "DRYRUN " : ""}${result.weekKey} players=${result.playerCount} lever1=${result.lever1.length}`);
	return json(result);
}

/** Roster-learning eligibility for one team (docs §4): `?team=WAS` → the players who started
 *  ≥ 1 match this season, ranked core-starters-first. Powers the admin's "who's pickable" view and the
 *  weekend routine. Built from the club's SAVED stats copy (2026-10-20) — zero ESPN stats calls. */
async function handleKnowHerEligible(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const team = (url.searchParams.get("team") ?? "").toUpperCase();
	if (!team) return new Response(`Missing ?team=`, { status: 400 });
	const year = Number(url.searchParams.get("year")) || new Date().getUTCFullYear();
	let players;
	let featuredCount = 0;
	try {
		const featured = await readFeaturedIds(env as unknown as KnowHerEnv, year);
		featuredCount = featured.size;
		players = await computeEligiblePlayers(env as unknown as KnowHerEnv, team, year, featured);
	} catch (e) {
		// NO SILENT FAILURES: no saved copy (or an unreachable store) is an ERROR, never "0 eligible".
		emitDiag(env, ctx, "knowherEligibleError", `team=${team}: ${e instanceof Error ? e.message : String(e)}`);
		return upstreamError();
	}
	// Not edge-cached: a store read is cheap (no ESPN), and the featured ledger moves at publish.
	return jsonResponse({ team, year, count: players.length, featuredThisSeason: featuredCount, players }, 200);
}

/** Edge TTL for /team-stats. The copy only changes after a club plays (event-driven refresh), so the edge
 *  cache only saves ContentStore reads — never ESPN calls. 1h keeps a just-refreshed copy visible quickly. */
const TEAM_STATS_EDGE_TTL = 3600;

/** `GET /team-stats?team={id}` — every rostered athlete of a club with their FULL flattened season stats
 *  (`"category.statName" → value`, the exact shape the app's PlayerSeasonStats.all consumes), in ONE call.
 *  Served from the club's SAVED stats copy (2026-10-20, src/team-stats-store.ts): ESPN refreshed after each
 *  of its matches, the NWSL league feed nightly as the backup. NEVER fetches ESPN on request. No copy →
 *  an error, and the app falls back to its own per-athlete phone fetch (degrades, never blanks). */
async function handleTeamStats(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const id = (url.searchParams.get("team") ?? "").replace(/[^0-9]/g, "");
	if (!id) return new Response("missing ?team", { status: 400 });
	const year = Number(url.searchParams.get("year")) || new Date().getUTCFullYear();
	const cache = caches.default;
	const cacheKey = new Request(url.toString(), { method: "GET" });
	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");
	let resolved;
	try {
		resolved = await readResolvedTeamStats(env, id, year);
	} catch (e) {
		emitDiag(env, ctx, "teamStatsError", `${id}: ${(e as Error).message.slice(0, 60)}`);
		return upstreamError();
	}
	if (!resolved || resolved.players.length === 0) {
		emitDiag(env, ctx, "teamStatsEmpty", `${id}: no saved stats copy yet`);
		return cacheableUpstreamError(ctx, cacheKey, upstreamError());
	}
	const players = resolved.players.map((p) => ({ athleteId: p.athleteId, stats: p.stats }));
	const headers = new Headers();
	headers.set("Content-Type", "application/json");
	headers.set("Cache-Control", `public, max-age=${TEAM_STATS_EDGE_TTL}`);
	const body = new Response(JSON.stringify({ team: id, year, players, source: resolved.source, asOf: new Date(resolved.asOf).toISOString() }), { status: 200, headers });
	ctx.waitUntil(cache.put(cacheKey, body.clone()));
	return withCacheStatus(body, "MISS");
}

/** `GET /knowher/todo?team=WAS` — the weekly generation feed (docs §5b): THIS week's featured pick for one
 *  team WITH its stats attached, so the Claude routine never fetches stats. Built from the club's SAVED
 *  stats copy (zero ESPN calls). Excludes already-featured players (once-per-season ledger); a null player
 *  in-season is a loud diag; no saved copy is an ERROR (a GAP the routine reports), never a silent empty. */
async function handleKnowHerTodo(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const team = (url.searchParams.get("team") ?? "").toUpperCase();
	if (!team) return new Response(`Missing ?team=`, { status: 400 });
	const year = Number(url.searchParams.get("year")) || new Date().getUTCFullYear();
	let player;
	try {
		const featured = await readFeaturedIds(env as unknown as KnowHerEnv, year);
		player = pickWeeklyFeatured(await computeEligiblePlayers(env as unknown as KnowHerEnv, team, year, featured));
	} catch (e) {
		emitDiag(env, ctx, "knowherTodoError", `team=${team}: ${e instanceof Error ? e.message : String(e)}`);
		return upstreamError();
	}
	if (!player) {
		const month = new Date().getUTCMonth() + 1;
		if (month >= 3 && month <= 11) emitDiag(env, ctx, "knowherTodoEmpty", `team=${team} season=${year}`);
	}
	return jsonResponse({ team, year, season: year, player }, 200);
}

// ── After-match player-stats refresh (2026-10-20, src/team-stats-store.ts) ───────────────────────────────
// No timer: each club's ESPN copy refreshes ONCE ~2h after each of its settled regular-season matches (plus
// one lag retry). The check below runs every 30 min on the 5-min tick and costs ZERO ESPN calls (finals come
// from the shared scoreboard copy, read inside the EspnFetcher DO); each due club refreshes in its OWN
// invocation via SELF (~29 ESPN calls — the only place the proxy calls ESPN's stats API now).
/** When ESPN's Core service (player stats, the event stream behind heat maps) may be asked again: the later of the
 *  automatic block marker (6h after a refusal) and the owner's manual hold `ESPN_CORE_HOLD_UNTIL` (an ISO time or
 *  epoch ms, set with `wrangler secret put` — changeable without a deploy). 2026-10-21: Core refuses EVERY
 *  Cloudflare Worker request (our UA and a browser UA alike, while the same request is 200 from a home IP), so it
 *  is held while a non-Cloudflare relay is built. Gates the after-match stats refresh, the analytics heat step and
 *  the stats-refresh route itself. ESPN's main (site) service is NOT affected. */
async function espnCoreBlockedUntil(env: Env): Promise<number> {
	const marker = await readNumber(env, STATS_ESPN_BLOCK_KEY).catch(() => 0);
	const raw = String((env as unknown as { ESPN_CORE_HOLD_UNTIL?: string }).ESPN_CORE_HOLD_UNTIL ?? "").trim();
	const hold = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw) || 0;
	return Math.max(marker, hold);
}

async function maybeScheduleStatsRefresh(env: Env, ctx: ExecutionContext, scheduledTime: number): Promise<void> {
	if (new Date(scheduledTime).getUTCMinutes() % 30 >= 5) return; // :00 and :30 ticks only
	const e = env as unknown as { SELF?: Fetcher; BRACKET_ADMIN_KEY?: string };
	if (!e.SELF || !e.BRACKET_ADMIN_KEY || !env.CONTENT_STORE || !env.ESPN_FETCHER) return;
	const now = Date.now();
	const year = new Date(now).getUTCFullYear();
	// The ESPN kill switch + circuit breaker gate at the EDGE, before the shared fetcher — this path skips the
	// edge, so it checks them itself (never poll a paused or failing ESPN).
	if ((await isEspnManuallyPaused(env)) || (await isEspnBreakerOpen(env))) return;
	const { finals: allFinals } = (await espnFetcherStub(env).recentFinals(year, 12 * 3600 * 1000)) as { finals: SettledMatch[] };
	if (allFinals.length === 0) return;
	// Match analytics (shots from the summary = ESPN's SITE service, not the blocked Core stats API) — planned
	// before the stats block check below so a Core refusal never stops shot maps.
	try {
		await scheduleMatchAnalytics(env, ctx, allFinals, now, year);
	} catch (e) {
		emitDiag(env, ctx, "matchAnalyticsScheduleFail", String((e as Error)?.message ?? e).slice(0, 80));
	}
	const blockedUntil = await espnCoreBlockedUntil(env);
	if (now < blockedUntil) return; // ESPN refusing Cloudflare (or held) — the NWSL backup serves meanwhile
	const finals = allFinals.filter((f) => !f.playoff); // player stats = regular season
	const teamIds = [...new Set(finals.flatMap((f) => f.teamIds))];
	const copies = await readTeamStatsCopies(env, teamIds, year);
	const espnCopies = new Map([...copies].map(([t, c]) => [t, c.espn]));
	const due = planStatsRefresh({ finals, espnCopies, now, blockedUntil });
	for (const d of due) {
		const r = await selfJob(e.SELF, `${PROXY_PUBLIC_ORIGIN}/internal/team-stats/refresh?team=${d.teamId}&event=${d.eventId}`, e.BRACKET_ADMIN_KEY);
		if (r.status === 503) break; // ESPN refused → the job wrote the block marker; stop this check
	}
}

/** `POST /internal/team-stats/refresh?team=<espnTeamId>&event=<eventId>` (SELF, admin key) — refresh ONE
 *  club's ESPN stats copy for the settled match `event`. Stores a copy only when most stats came back; a
 *  refusal (403/429) writes the durable block marker (6h) and answers 503. */
async function handleTeamStatsRefresh(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const adminKey = (env as unknown as { BRACKET_ADMIN_KEY?: string }).BRACKET_ADMIN_KEY;
	if (request.method !== "POST" || !adminAuthed(request, adminKey)) return new Response("forbidden", { status: 403 });
	const teamId = (url.searchParams.get("team") ?? "").replace(/[^0-9]/g, "");
	const eventId = (url.searchParams.get("event") ?? "").replace(/[^0-9]/g, "");
	if (!teamId || !eventId) return new Response("team + event required", { status: 400 });
	if (await isEspnManuallyPaused(env)) return new Response("ESPN paused", { status: 503 });
	if (Date.now() < (await espnCoreBlockedUntil(env))) return new Response("ESPN Core held", { status: 503 });
	const now = Date.now();
	const year = new Date(now).getUTCFullYear();
	const teams = await fetchTeamAbbrs();
	const abbr = teams.find((t) => String(t.id) === teamId)?.abbr ?? "";
	const roster = await fetchRosterResilient(env as unknown as BracketEnv, teamId, abbr);
	if (roster.length === 0) {
		emitDiag(env, ctx, "teamStatsRefreshFail", `${abbr || teamId}: no roster`);
		return new Response("no roster", { status: 502 });
	}
	const report = await fetchStatsReport(roster.map((p) => p.id), year, env as unknown as CoreRelayEnv);
	const why = Object.entries(report.reasons).map(([k, n]) => `${k}×${n}`).join(" ");
	// Every canary on record (owner 2026-10-20): when, which link, what ESPN said. Plus any relay trouble.
	if (report.probe) emitDiag(env, ctx, "espnCoreProbe", `stats ${abbr}: ${report.probe.link ?? "?"} → ${report.probe.result}`);
	const relayWhy = Object.entries(report.relayFailures).map(([k, n]) => `${k}×${n}`).join(" ");
	if (relayWhy) emitDiag(env, ctx, "espnCoreRelayFail", `stats ${abbr}: ${relayWhy}`);
	if (report.failed * 2 >= roster.length) {
		const refused = Object.keys(report.reasons).some((k) => k === "HTTP 403" || k === "HTTP 429" || k.startsWith(STATS_BACKOFF_PREFIX));
		if (refused) await writeStats(env, [], [{ key: STATS_ESPN_BLOCK_KEY, value: String(now + STATS_ESPN_BLOCK_MS) }]);
		emitDiag(env, ctx, "teamStatsRefreshFail", `${abbr}: ${report.failed}/${roster.length} failed (${why})${refused ? " → ESPN paused 6h" : ""}`);
		return new Response("stats unavailable", { status: refused ? 503 : 502 });
	}
	const prev = (await readTeamStatsCopies(env, [teamId], year)).get(teamId)?.espn ?? null;
	const players = roster.map((p) => ({
		athleteId: p.id, name: p.name, jersey: p.jersey, position: p.position, age: p.age ?? null, country: p.country ?? null,
		stats: report.stats.get(p.id) ?? {},
	}));
	const copy = nextEspnCopy({ prev, teamId, teamAbbr: abbr, year, eventId, players, now });
	const ok = await writeStats(env, [copy]);
	const viaWhy = Object.entries(report.via).map(([k, n]) => `${k}×${n}`).join(" ");
	emitDiag(env, ctx, "teamStatsRefresh", `${abbr} event ${eventId}: ${roster.length - report.failed}/${roster.length} ok via ${viaWhy || "-"}, apps ${copy.appearancesTotal}${copy.retryAfter ? " (ESPN not updated yet — retry in 22h)" : ""}${ok ? "" : " — STORE WRITE FAILED"}`);
	return jsonResponse({ team: abbr, event: eventId, players: players.length, failed: report.failed, via: report.via, appearancesTotal: copy.appearancesTotal, retryScheduled: !!copy.retryAfter, stored: ok }, 200);
}

// ── Match analytics: shot maps, xG, heat maps (2026-10-20, src/match-analytics.ts) ─────────────────────────────
// Built ONCE per settled match (+ one ASA retry, + heat when ESPN Core accepts us), saved permanently in the
// ContentStore; readers (/match-analytics, /team-analytics) never call ESPN or ASA. Sources + second sources:
// docs/backend.md "Match analytics".
const analyticsMatchKey = (eventId: string) => `analytics:match:${eventId}`;
const analyticsTeamKey = (teamId: string, year: number) => `analytics:team:${teamId}:${year}`;
const analyticsIndexKey = (year: number) => `analytics:index:${year}`;
/** Builds per 30-min check for recent matches (a busy match weekend). */
const ANALYTICS_BUILDS_PER_CHECK = 4;
/** One-time season backfill (owner 2026-10-23): ONE old match per check, only in a slot recent matches leave free → ≤2 an
 *  hour (~1 ESPN /summary + ~4 Core pages + ASA's per-day set, shared by that day's matches). Reads like a fan opening
 *  old matches, never a scraper; ~170 matches take ~3.5 days. */
const ANALYTICS_BACKFILL_PER_CHECK = 1;
const HEAT_RETRY_MS = 24 * 3600_000;
/** Bump with the saved copy's format (MatchAnalytics.v) so edge caches of the old format are never served. */
const ANALYTICS_FORMAT = 2;
const ASA_API = "https://app.americansocceranalysis.com/api/v1/nwsl";

/** Which settled matches need a build: never built · ASA's real xG due (one retry) · heat due (Core reachable). */
async function scheduleMatchAnalytics(env: Env, ctx: ExecutionContext, finals: SettledMatch[], now: number, year: number): Promise<void> {
	const e = env as unknown as { SELF?: Fetcher; BRACKET_ADMIN_KEY?: string };
	if (!e.SELF || !e.BRACKET_ADMIN_KEY) return;
	const index = (await contentGetJSON<AnalyticsIndex>(env, ctx, analyticsIndexKey(year))) ?? {};
	const coreBlocked = now < (await espnCoreBlockedUntil(env));
	// Newest first: this weekend's matches beat the backfill.
	const due = planAnalyticsBuilds({ finals, index, now, coreBlocked, afterKickoffMs: STATS_REFRESH_AFTER_KICKOFF_MS, max: ANALYTICS_BUILDS_PER_CHECK, maxBackfill: ANALYTICS_BACKFILL_PER_CHECK });
	for (const eventId of due) {
		const r = await selfJob(e.SELF, `${PROXY_PUBLIC_ORIGIN}/internal/match-analytics/build?event=${eventId}`, e.BRACKET_ADMIN_KEY);
		if (!r.ok) emitDiag(env, ctx, "matchAnalyticsBuildFail", `${eventId}: HTTP ${r.status}`);
	}
}

/** ASA data for the match day, cached in the ContentStore so every match that day (and the next-day retry)
 *  shares one fetch: the day's games + team xG + per-player rows (6h), the team list (30d), the player list (7d).
 *  Any failure → null (the build uses our estimate, labelled) + a diag. */
async function loadAsaForKickoff(env: Env, ctx: ExecutionContext, kickoffIso: string): Promise<{ teams: AsaTeam[]; games: AsaGame[]; gameXg: AsaGameXg[]; playerXg: AsaPlayerXg[]; players: AsaPlayer[]; depth: AsaDepth } | null> {
	const day = kickoffIso.slice(0, 10);
	const d0 = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
	const d1 = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
	const get = async <T>(key: string, url: string, ttlSec: number): Promise<T> => {
		const cached = await contentGetJSON<T>(env, ctx, key);
		if (cached) return cached;
		const r = await fetchBounded(url, { headers: { "User-Agent": PROXY_UA, Accept: "application/json" } });
		if (!r.ok) throw new Error(`ASA ${new URL(url).pathname.split("/").slice(-2).join("/")} HTTP ${r.status}`);
		const body = (await r.json()) as T;
		await contentPut(env, ctx, [{ key, value: JSON.stringify(body), ttlSec }]);
		return body;
	};
	try {
		const range = `start_date=${d0}&end_date=${d1}`;
		const [teams, players, games, gameXg, playerXg] = await Promise.all([
			get<AsaTeam[]>("asa:teams", `${ASA_API}/teams`, 30 * 86_400),
			get<AsaPlayer[]>("asa:players", `${ASA_API}/players`, 7 * 86_400),
			get<AsaGame[]>(`asa:games:${day}`, `${ASA_API}/games?${range}`, 6 * 3600),
			get<AsaGameXg[]>(`asa:gamexg:${day}`, `${ASA_API}/games/xgoals?${range}`, 6 * 3600),
			get<AsaPlayerXg[]>(`asa:playerxg:${day}`, `${ASA_API}/players/xgoals?split_by_games=true&${range}`, 6 * 3600),
		]);
		// Phase 2 (keepers · g+ · xPass): one call each per match DAY. Each is optional — a failure here
		// never costs the xG above (the section just waits for the next build).
		const opt = <T>(p: Promise<T>, what: string): Promise<T | undefined> =>
			p.catch((e) => { emitDiag(env, ctx, "asaFetchFail", `${what}: ${String((e as Error)?.message ?? e).slice(0, 60)}`); return undefined; });
		const split = `split_by_games=true&${range}`;
		const [gkXg, playerGplus, gkGplus, xpass] = await Promise.all([
			opt(get<AsaGkXg[]>(`asa:gkxg:${day}`, `${ASA_API}/goalkeepers/xgoals?${split}`, 6 * 3600), "gk xg"),
			opt(get<AsaGplusRow[]>(`asa:gplus:${day}`, `${ASA_API}/players/goals-added?${split}`, 6 * 3600), "g+"),
			opt(get<AsaGplusRow[]>(`asa:gkgplus:${day}`, `${ASA_API}/goalkeepers/goals-added?${split}`, 6 * 3600), "gk g+"),
			opt(get<AsaXpass[]>(`asa:xpass:${day}`, `${ASA_API}/players/xpass?${split}`, 6 * 3600), "xpass"),
		]);
		return { teams, players, games, gameXg, playerXg, depth: { gkXg, playerGplus, gkGplus, xpass } };
	} catch (err) {
		emitDiag(env, ctx, "asaFetchFail", String((err as Error)?.message ?? err).slice(0, 80));
		return null;
	}
}

/** ASA's per-shot rows (ASA xG / post-shot xG / situation) for ONE game. A match's rows never change once posted
 *  → kept 30 days; an EMPTY answer (not posted yet) only 6h. */
async function loadAsaGameDepth(env: Env, ctx: ExecutionContext, gameId: string): Promise<Pick<AsaDepth, "shots">> {
	const one = async <T>(key: string, url: string): Promise<T[] | undefined> => {
		const cached = await contentGetJSON<T[]>(env, ctx, key);
		if (cached) return cached;
		try {
			const r = await fetchBounded(url, { headers: { "User-Agent": PROXY_UA, Accept: "application/json" } });
			if (!r.ok) throw new Error(`HTTP ${r.status}`);
			const body = (await r.json()) as T[];
			await contentPut(env, ctx, [{ key, value: JSON.stringify(body), ttlSec: body.length ? 30 * 86_400 : 6 * 3600 }]);
			return body;
		} catch (e) {
			emitDiag(env, ctx, "asaFetchFail", `${key}: ${String((e as Error)?.message ?? e).slice(0, 60)}`);
			return undefined;
		}
	};
	const id = encodeURIComponent(gameId);
	return { shots: await one<AsaShot>(`asa:shots:${gameId}`, `${ASA_API}/games/shots?game_id=${id}`) };
}

/** `POST /internal/match-analytics/build?event=<id>` (SELF, admin key) — build/refresh ONE match's saved copy,
 *  fold it into both clubs' season rollups, update the index. Summary comes through the proxy's OWN /summary
 *  route (shared cache + last-good ladder → typically 0 ESPN calls). */
async function handleMatchAnalyticsBuild(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const adminKey = (env as unknown as { BRACKET_ADMIN_KEY?: string }).BRACKET_ADMIN_KEY;
	if (request.method !== "POST" || !adminAuthed(request, adminKey)) return new Response("forbidden", { status: 403 });
	const eventId = (url.searchParams.get("event") ?? "").replace(/[^0-9]/g, "");
	if (!eventId) return new Response("event required", { status: 400 });
	const e = env as unknown as { SELF?: Fetcher };
	const now = Date.now();
	const sres = e.SELF
		? await e.SELF.fetch(new Request(`${PROXY_PUBLIC_ORIGIN}/summary?event=${eventId}`))
		: await fetchBounded(`${PROXY_PUBLIC_ORIGIN}/summary?event=${eventId}`);
	if (!sres.ok) {
		emitDiag(env, ctx, "matchAnalyticsBuildFail", `${eventId}: summary HTTP ${sres.status}`);
		return new Response("summary unavailable", { status: 502 });
	}
	const summary = (await sres.json()) as Parameters<typeof buildMatchAnalytics>[0]["summary"];
	const kickoff = summary.header?.competitions?.[0]?.date ?? "";
	const year = Number(kickoff.slice(0, 4)) || new Date(now).getUTCFullYear();
	const homeId = String(summary.header?.competitions?.[0]?.competitors?.find((c) => c.homeAway === "home")?.team?.id ?? "");
	const awayId = String(summary.header?.competitions?.[0]?.competitors?.find((c) => c.homeAway === "away")?.team?.id ?? "");
	if (!kickoff || !homeId || !awayId) return new Response("not a match summary", { status: 422 });

	const got = await contentGet(env, ctx, [analyticsIndexKey(year), analyticsMatchKey(eventId), analyticsTeamKey(homeId, year), analyticsTeamKey(awayId, year)]);
	const parse = <T>(v: string | null | undefined): T | null => { try { return v ? (JSON.parse(v) as T) : null; } catch { return null; } };
	const index = parse<AnalyticsIndex>(got.get(analyticsIndexKey(year))) ?? {};
	const prev = parse<MatchAnalytics>(got.get(analyticsMatchKey(eventId)));
	const prevIx = index[eventId];

	// ASA: needed on a first build, a due retry, or the one-time v1 → v2 upgrade (keepers / g+ / per-shot xG); a
	// v2 copy that already has ASA's numbers reuses them (a heat-only rebuild).
	const prevComplete = prev?.xg.source === "asa" && (prev.v ?? 1) >= 2 && (prev.gplus?.length ?? 0) > 0;
	const asa = prevComplete ? null : await loadAsaForKickoff(env, ctx, kickoff);
	let asaDepth: AsaDepth | null = null;
	if (asa) {
		const mt = matchTeams(summary);
		const g = mt ? asaGameFor(mt, asa.games, asa.teams) : null;
		if (g) asaDepth = { ...asa.depth, ...(await loadAsaGameDepth(env, ctx, g.game_id)) };
	}

	// Heat: reuse a saved one; otherwise ask Core once (never while paused / breaker open / Core refusing us).
	let heat: Record<string, number[]> | null = prev?.heatStatus === "ok" ? prev.heat : null;
	let heatStatus: MatchAnalytics["heatStatus"] = heat ? "ok" : "unavailable";
	// Phase 2 Core extras ride the SAME pages as heat: defensive actions + ESPN's own per-shot xG / xGOT / height.
	let core: { shots?: { x: number; y: number; xg?: number; xgot?: number; goalZ?: number }[]; defense?: Record<string, DefAction[]> } | null =
		prev?.heatStatus === "ok" && prev.defense ? { defense: prev.defense } : null;
	// Ask Core when there's no heat yet, or when a v1 copy has heat but predates the Core extras (once; a refusal
	// keeps the saved heat — nothing is lost).
	if ((!heat || !core) && env.ESPN_FETCHER && !(await isEspnManuallyPaused(env)) && !(await isEspnBreakerOpen(env)) && now >= (await espnCoreBlockedUntil(env))) {
		try {
			const h = (await espnFetcherStub(env).matchHeat(eventId)) as { status: string; grids?: Record<string, number[]>; defense?: Record<string, DefAction[]>; shots?: { x: number; y: number; xg?: number; xgot?: number; goalZ?: number }[]; detail?: string; via?: string; relayFailure?: string };
			emitDiag(env, ctx, "espnCoreProbe", `heat ${eventId}: ${h.via ?? "?"} → ${h.status}${h.detail ? ` ${h.detail}` : ""}`);
			if (h.relayFailure) emitDiag(env, ctx, "espnCoreRelayFail", `heat ${eventId}: ${h.relayFailure}`);
			if (h.status === "ok" && h.grids) { heat = h.grids; heatStatus = "ok"; core = { defense: h.defense, shots: h.shots }; }
			else if (h.status === "blocked") await writeStats(env, [], [{ key: STATS_ESPN_BLOCK_KEY, value: String(now + STATS_ESPN_BLOCK_MS) }]);
			if (h.status !== "ok") emitDiag(env, ctx, "matchHeatUnavailable", `${eventId}: ${h.status} ${h.detail ?? ""}`.trim());
		} catch (err) {
			emitDiag(env, ctx, "matchHeatUnavailable", `${eventId}: ${String((err as Error)?.message ?? err).slice(0, 60)}`);
		}
	}

	let built = buildMatchAnalytics({ summary, asa, asaDepth, heat, heatStatus, core, now });
	if (!built) return new Response("could not build", { status: 422 });
	// Keep ASA's real numbers once we have them (a heat-only rebuild skips the ASA fetch).
	if (prevComplete && prev) {
		built = { ...built, xg: prev.xg, players: prev.players, asaRetryAfter: null,
			shots: core?.shots?.length ? joinCoreShots(prev.shots, core.shots) : prev.shots,
			keepers: prev.keepers, gplus: prev.gplus, xpass: prev.xpass };
	}
	const wasAsaRetry = !!prevIx && prevIx.asaRetryAfter !== null && now >= prevIx.asaRetryAfter;
	const asaRetries = (prevIx?.asaRetries ?? (prevIx?.asaRetried ? 1 : 0)) + (wasAsaRetry ? 1 : 0);
	const home = foldMatchIntoSeason(parse<TeamSeasonAnalytics>(got.get(analyticsTeamKey(homeId, year))) ?? emptySeason(homeId, year), built, now);
	const away = foldMatchIntoSeason(parse<TeamSeasonAnalytics>(got.get(analyticsTeamKey(awayId, year))) ?? emptySeason(awayId, year), built, now);
	index[eventId] = {
		source: built.xg.source,
		asaRetryAfter: built.asaRetryAfter,
		asaRetries: asaRetries || undefined,
		heat: built.heatStatus,
		heatRetryAfter: built.heatStatus === "ok" ? undefined : now + HEAT_RETRY_MS,
		builtAt: now,
		v: 2,
		depth: (built.gplus?.length ?? 0) > 0 || undefined,
	};
	const ok = await contentPut(env, ctx, [
		{ key: analyticsMatchKey(eventId), value: JSON.stringify(built) },
		{ key: analyticsTeamKey(homeId, year), value: JSON.stringify(home) },
		{ key: analyticsTeamKey(awayId, year), value: JSON.stringify(away) },
		{ key: analyticsIndexKey(year), value: JSON.stringify(index) },
	]);
	emitDiag(env, ctx, ok ? "matchAnalyticsBuilt" : "matchAnalyticsBuildFail", `${eventId}: ${built.shots.length} shots · xG ${built.xg.source} · g+ ${built.gplus?.length ?? 0} · keepers ${built.keepers?.length ?? 0} · heat ${built.heatStatus}${ok ? "" : " — STORE WRITE FAILED"}`);
	return jsonResponse({ event: eventId, shots: built.shots.length, xg: built.xg, heat: built.heatStatus, stored: ok }, ok ? 200 : 500);
}

/** `GET /match-analytics?event=<id>` — the saved copy (never fetches ESPN or ASA). Missing → 404 "pending". */
async function handleMatchAnalyticsGet(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const eventId = (url.searchParams.get("event") ?? "").replace(/[^0-9]/g, "");
	if (!eventId) return new Response("missing ?event", { status: 400 });
	const cache = caches.default;
	// Copy-format version in the cache key: a format upgrade (v1 → v2) must not hide behind a 7-day edge copy.
	const cacheKey = new Request(`${url.toString()}&_fmt=${ANALYTICS_FORMAT}`, { method: "GET" });
	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");
	const m = await contentGetJSON<MatchAnalytics>(env, ctx, analyticsMatchKey(eventId));
	// Does ANY match have a heat map yet? The app hides the heat section everywhere until one does (owner 2026-10-20).
	const year = Number((m?.kickoff ?? "").slice(0, 4)) || new Date().getUTCFullYear();
	const index = (await contentGetJSON<AnalyticsIndex>(env, ctx, analyticsIndexKey(year))) ?? {};
	const heatAnywhere = Object.values(index).some((r) => r.heat === "ok");
	const headers = new Headers({ "Content-Type": "application/json" });
	if (!m) {
		headers.set("Cache-Control", "public, max-age=600");
		const r = new Response(JSON.stringify({ event: eventId, status: "pending", heatAnywhere }), { status: 404, headers });
		ctx.waitUntil(cache.put(cacheKey, r.clone()));
		return r;
	}
	// Complete (ASA xG + heat) never changes again → long; otherwise it may still upgrade → 1h.
	headers.set("Cache-Control", `public, max-age=${m.xg.source === "asa" && m.heatStatus === "ok" ? 7 * 86_400 : 3600}`);
	const { rosterTeams: _rt, ...rest } = m;
	const r = new Response(JSON.stringify({ ...rest, heatAnywhere }), { status: 200, headers });
	ctx.waitUntil(cache.put(cacheKey, r.clone()));
	return withCacheStatus(r, "MISS");
}

/** `GET /team-analytics?team=<espnTeamId>[&year=]` — a club's season: shot maps for/against, xG, per-player
 *  totals, season heat. The per-match contributions stay server-side. */
async function handleTeamAnalyticsGet(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const teamId = (url.searchParams.get("team") ?? "").replace(/[^0-9]/g, "");
	if (!teamId) return new Response("missing ?team", { status: 400 });
	const year = Number(url.searchParams.get("year")) || new Date().getUTCFullYear();
	const cache = caches.default;
	// Copy-format version in the cache key: a format upgrade (v1 → v2) must not hide behind a 7-day edge copy.
	const cacheKey = new Request(`${url.toString()}&_fmt=${ANALYTICS_FORMAT}`, { method: "GET" });
	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");
	const s = await contentGetJSON<TeamSeasonAnalytics>(env, ctx, analyticsTeamKey(teamId, year));
	const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" });
	if (!s) return new Response(JSON.stringify({ team: teamId, year, status: "pending" }), { status: 404, headers });
	const out = {
		team: teamId, year, matches: s.matches, xgFor: s.xgFor, xgAgainst: s.xgAgainst, xgSources: s.xgSources,
		players: s.players, heat: s.heat, heatMatches: s.heatMatches,
		keepers: s.keepers ?? [], gplus: s.gplus ?? [], teamGplus: s.teamGplus ?? 0, gplusMatches: s.gplusMatches ?? 0,
		xpass: s.xpass ?? [], defense: s.defense ?? {}, defenseMatches: s.defenseMatches ?? 0,
		matchLog: playerMatchLog(s.contributions),
		shotsFor: s.contributions.flatMap((c) => c.shotsFor.map((sh) => ({ ...sh, eventId: c.eventId }))),
		shotsAgainst: s.contributions.flatMap((c) => c.shotsAgainst.map((sh) => ({ ...sh, eventId: c.eventId }))),
		updatedAt: new Date(s.updatedAt).toISOString(),
	};
	const r = new Response(JSON.stringify(out), { status: 200, headers });
	ctx.waitUntil(cache.put(cacheKey, r.clone()));
	return withCacheStatus(r, "MISS");
}

/** Status: what the analytics pipeline has built (no upstream calls). */
async function statusCheckAnalytics(env: Env): Promise<StatusSection> {
	const now = Date.now();
	const year = new Date(now).getUTCFullYear();
	const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
	const index = (await contentGetJSON<AnalyticsIndex>(env, ctx, analyticsIndexKey(year))) ?? {};
	const rows = Object.values(index);
	const checks: StatusCheck[] = [];
	if (!rows.length) checks.push({ label: "Matches built", status: "warn", detail: "none yet — builds start ~4h after kickoff of each settled match (2026 season; older matches backfill ≤2/hour)" });
	else {
		const newest = Math.max(...rows.map((r) => r.builtAt));
		checks.push({ label: "Matches built", status: "ok", detail: `${rows.length} matches · last build ${ageLabel(now - newest)}` });
		const asa = rows.filter((r) => r.source === "asa").length;
		checks.push({ label: "xG source", status: asa === rows.length ? "ok" : "info", detail: `American Soccer Analysis ${asa} · our estimate ${rows.length - asa}${rows.length - asa ? " (ASA re-asked up to twice, ~22h apart)" : ""}` });
		const depth = rows.filter((r) => r.depth).length;
		checks.push({ label: "Keepers · g+ · passing", status: depth === rows.length ? "ok" : "info", detail: `${depth}/${rows.length} matches have American Soccer Analysis depth${depth < rows.length ? " (the rest upgrade on their next build, ≤8/hour)" : ""}` });
		const heatOk = rows.filter((r) => r.heat === "ok").length;
		checks.push({ label: "Heat maps", status: heatOk ? "ok" : "info", detail: `${heatOk}/${rows.length} matches${heatOk < rows.length ? " — the rest wait for ESPN's event stream (Core) to accept us; retried daily" : ""}` });
	}
	return { title: "Match analytics (shot maps · xG · heat maps)", note: "Built once per settled match and saved permanently. Shots: ESPN match summary (already downloaded). xG: American Soccer Analysis, our location estimate as the backup. Heat: ESPN event stream.", checks };
}

/** Save the nightly NWSL stats BACKUP copies (roster-truth hands them over) in ONE store call. */
async function saveNwslStatsBackup(env: Env, ctx: ExecutionContext, copies: TeamStatsCopy[], unmatched: number): Promise<void> {
	const ok = await writeStats(env, copies);
	emitDiag(env, ctx, ok ? "statsBackup" : "statsBackupFail", `${copies.length} clubs saved, ${unmatched} rostered players unpaired with the league feed${ok ? "" : " — STORE WRITE FAILED"}`);
}

const CREST_TTL = 30 * 24 * 3600; // 30d edge cache — team crests effectively never change

/** Serve the asset version manifest: `GET /crest/manifest` →
 *  `{ generatedAt, crests: {ABBR: hash}, flags: {CODE: hash} }`. The app's AssetRefreshService
 *  diffs this against the hashes it bundled and re-downloads ONLY a crest/flag whose source
 *  master changed (a rebrand). Each hash is sha256(sourceMaster) truncated to 16 hex — the SAME
 *  masters the app hashed at build time — so a fresh install matches and nothing re-downloads.
 *  Built offline by `scripts/build_asset_manifest.mjs` and stored in KV `asset:manifest`. */
async function handleAssetManifest(env: Env): Promise<Response> {
	let json: string | null;
	try {
		json = await env.FEED_TAGS.get("asset:manifest");
	} catch {
		return new Response("manifest unavailable", { status: 502 });
	}
	// Not built yet → empty manifest (the app then keeps every bundled asset; never an error path).
	const body = json ?? JSON.stringify({ crests: {}, flags: {} });
	return new Response(body, {
		status: 200,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": `public, max-age=${CREST_TTL}`,
		},
	});
}

/** The data-driven women's national-team directory: `GET /national-teams` → a deduped, name-sorted
 *  `[{code, name, flag}]` built from the UNION of ESPN's `/teams` across the women's national-team
 *  feeds. Lets the app's "Browse all" list reflect real ESPN coverage and pick up future additions
 *  with no app release (and no hand-maintained list). `flag` is ESPN's own country-flag href, keyed
 *  by the same code that identifies the team (no FIFA→ISO translation that could mis-flag a team).
 *  Edge-cached 24h — rosters change rarely. Keep WOMENS_NT_FEEDS in sync with the app's
 *  NationalTeamFeed.all (the same feeds it pulls fixtures from). */
const WOMENS_NT_FEEDS = [
	"fifa.friendly.w", "fifa.shebelieves", "concacaf.w.gold", "concacaf.womens.championship",
	"uefa.weuro", "fifa.wwc", "fifa.w.olympics",
	// Confederation championships + WC/Olympic qualifying — close the blind spot so a followed NT's
	// COMPETITIVE fixtures (not just friendlies) surface in the schedule + fire alerts.
	"uefa.w.nations", "fifa.wworldq.uefa", "afc.w.asian.cup", "caf.w.nations",
	"conmebol.america.femenina", "fifa.wwcq.ply", "fifa.w.concacaf.olympicsq", "global.pinatar_cup",
	"global.w.finalissima",
];
const NATIONAL_TEAMS_TTL = 24 * 3600;

const NATIONAL_TEAMS_CV = "4"; // bump to drop the stale edge-cached directory after a feed change (4: +finalissima)
async function handleNationalTeams(ctx: ExecutionContext): Promise<Response> {
	const cacheKey = new Request(`https://nwslapp-proxy/national-teams?cv=${NATIONAL_TEAMS_CV}`, { method: "GET" });
	const cache = caches.default;
	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");

	const byCode = new Map<string, { code: string; name: string; flag: string }>();
	await Promise.all(
		WOMENS_NT_FEEDS.map(async (slug) => {
			try {
				const res = await fetch(
					`https://site.api.espn.com/apis/site/v2/sports/soccer/${slug}/teams`,
					{ headers: { "User-Agent": ESPN_UA } },
				);
				if (!res.ok) return;
				const data = (await res.json()) as {
					sports?: { leagues?: { teams?: { team?: { abbreviation?: string; displayName?: string; logos?: { href?: string }[] } }[] }[] }[];
				};
				const teams = data?.sports?.[0]?.leagues?.[0]?.teams ?? [];
				for (const entry of teams) {
					const team = entry.team ?? {};
					const code = (team.abbreviation ?? "").toUpperCase();
					if (!code || byCode.has(code)) continue;
					byCode.set(code, { code, name: team.displayName ?? code, flag: team.logos?.[0]?.href ?? "" });
				}
			} catch {
				/* a single feed failing just narrows coverage; never fail the whole list */
			}
		}),
	);

	const list = [...byCode.values()].sort((a, b) => a.name.localeCompare(b.name));
	const body = new Response(JSON.stringify(list), {
		status: 200,
		headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${NATIONAL_TEAMS_TTL}` },
	});
	ctx.waitUntil(cache.put(cacheKey, body.clone()));
	return withCacheStatus(body, "MISS");
}

/** Collect the app's NO-SILENT-FAILURE telemetry: `POST /telemetry` with a small JSON batch of
 *  NON-PII operational events (kind + a short operational detail like a team abbr/host, a relative
 *  timestamp, app + OS version). Stores each batch in KV under a reverse-time key (newest first)
 *  with a 30-day TTL and logs it (visible in `wrangler tail`), so a field miss reaches the owner
 *  without a user report. Deliberately stores NO identifiers and NO client IP — App Store
 *  "Diagnostics" data, not linked to identity. Best-effort: malformed input is dropped, never 5xx. */
/** Per-IP throttle for the two UNAUTHENTICATED ingest endpoints (/telemetry, /analytics) via the
 *  native rate-limit binding (free, no KV cost). Returns true when the caller is OVER the limit and
 *  should be 429'd. Keyed per bucket+IP so the two endpoints keep independent budgets. Fails OPEN if
 *  the binding is absent (e.g. not yet deployed) — a config gap must never drop legit telemetry. */
async function overIngestLimit(request: Request, env: Env, bucket: string): Promise<boolean> {
	const limiter = env.INGEST_LIMITER;
	if (!limiter) return false; // binding not configured → fail open (never block legit clients)
	const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
	const { success } = await limiter.limit({ key: `${bucket}:${ip}` });
	return !success;
}

async function handleTelemetryIngest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") return new Response("POST only", { status: 405 });
	// Anonymous endpoint + one KV write per POST → cap per-IP so a flood can't exhaust the
	// account-wide KV daily write budget (pre-launch security pass).
	if (await overIngestLimit(request, env, "telemetry")) return new Response(null, { status: 429 });
	let body: { app?: unknown; os?: unknown; events?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return new Response("bad json", { status: 400 });
	}
	const raw = Array.isArray(body.events) ? body.events.slice(0, 100) : [];
	// Whitelist + cap every field so nothing unexpected (or PII-shaped) is persisted.
	const events = raw
		.map((e) => {
			const ev = e as { kind?: unknown; detail?: unknown; ts?: unknown };
			return {
				kind: String(ev.kind ?? "").slice(0, 40),
				detail: String(ev.detail ?? "").slice(0, 80),
				ts: typeof ev.ts === "number" ? ev.ts : null,
			};
		})
		.filter((e) => e.kind);
	if (events.length === 0) return new Response(null, { status: 204 });

	const app = String(body.app ?? "").slice(0, 20);
	const os = String(body.os ?? "").slice(0, 20);
	console.log("telemetry", JSON.stringify({ app, os, events }));

	// Fold each anomaly into the DEDUPED Supabase rollup (client_diagnostics) instead of a per-POST KV
	// `diag:` write: that write scaled with SESSIONS and blew the 1k/day KV cap. Pre-sum by signature
	// (kind + truncated detail) so identical errors in this batch collapse to one counted row and the
	// RPC's ON CONFLICT never touches a row twice. Same rail + privacy posture as /analytics; 0 KV
	// writes. (2026-08-30 KV budget pass — app now flushes anomalies only; docs/stress-testing.md §7.)
	const bySig = new Map<string, { signature: string; kind: string; detail: string; app: string; os: string; n: number }>();
	for (const e of events) {
		const signature = `${e.kind}|${e.detail}`.slice(0, 100);
		const cur = bySig.get(signature);
		if (cur) cur.n += 1;
		else bySig.set(signature, { signature, kind: e.kind, detail: e.detail, app, os, n: 1 });
	}
	const sb = env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string };
	if (!sb.SUPABASE_URL || !sb.SUPABASE_SERVICE_ROLE_KEY) return new Response(null, { status: 204 }); // local dev, unconfigured → quiet no-op
	const base = sb.SUPABASE_URL.replace(/\/$/, ""), svcKey = sb.SUPABASE_SERVICE_ROLE_KEY;
	ctx.waitUntil(
		(async () => {
			try {
				const r = await fetch(`${base}/rest/v1/rpc/record_client_diagnostics`, {
					method: "POST",
					headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, "Content-Type": "application/json" },
					body: JSON.stringify({ p_events: [...bySig.values()] }),
				});
				if (!r.ok) emitDiag(env, ctx, "telemetryRpcFail", `record_client_diagnostics ${r.status}`);
			} catch (err) {
				emitDiag(env, ctx, "telemetryRpcFail", String(err).slice(0, 80));
			}
		})(),
	);
	return new Response(null, { status: 204 });
}

// The whitelisted anonymous counter names — anything else is dropped, so a buggy or hostile
// client can never grow the table with junk event names. Keep in sync with the app's
// Analytics.Event mapping (NWSLApp/Services/Analytics.swift).
const ANALYTICS_EVENTS = new Set([
	"session_start",
	"session_os",
	"tab_opened",
	"fanzone_game_opened",
	"feed_item_tapped",
	"feed_chip_tapped",
	// Phase 3 reporter discovery (2026-08-17): param "TEAM|handle" — which club FANBASE added
	// which Bluesky handle, never which fan (anonymous Level-3 law). The reporter-audit
	// endpoint aggregates these into addSignals; threshold judgment lives in the routine.
	"reporter_added",
	"reporter_add_session", // denominator: sessions that added ANY reporter
	// Podcasts (2026-10-01): directory Follow taps, Listen episode taps, Listen chip opens. No identity.
	"podcast_follow_tapped",
	"podcast_episode_tapped",
	"listen_opened",
	// Engagement counters (2026-08-22): all coarse buckets, self-deduped per window on-device, no identity.
	"active_week",       // param new/returning — once per ISO week per device → sum = WAU
	"active_month",      // param new/returning — once per calendar month per device → sum = MAU (2026-08-28)
	"days_active_week",  // param 1/2/3to4/5to7 — prior week's distinct-day count (the "days a week" cadence)
	// NOTE: session_length was retired 2026-08-28 (not useful for this app) — the app no longer emits it.
]);

/** Anonymous Level-3 usage counters: `POST /analytics` with a pre-summed per-session batch
 *  `{ events: [{ event, param?, n }] }` → one atomic Supabase RPC (`increment_counters`,
 *  SECURITY DEFINER, service_role-only) that ADDS each count into the daily rollup table
 *  `analytics_counters` (app repo: supabase/migration_analytics_counters.sql). Mirrors
 *  /telemetry's privacy posture exactly: NO identifiers, NO client IP, every field whitelisted +
 *  capped; what's stored is only (day, event, param, count) — App Store "Usage Data, not linked
 *  to identity". Best-effort: the app always gets a 204 (a dropped batch is a dropped count,
 *  never a user-facing failure); an RPC failure emits a proxy diag so a persistent gap surfaces
 *  in /telemetry/recent instead of silently zeroing the dashboard. */
async function handleAnalyticsIngest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (request.method !== "POST") return new Response("POST only", { status: 405 });
	if (await overIngestLimit(request, env, "analytics")) return new Response(null, { status: 429 });
	let body: { events?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return new Response("bad json", { status: 400 });
	}
	const raw = Array.isArray(body.events) ? body.events.slice(0, 64) : [];
	const events = raw
		.map((e) => {
			const ev = e as { event?: unknown; param?: unknown; n?: unknown };
			const n = typeof ev.n === "number" && Number.isFinite(ev.n) ? Math.floor(ev.n) : 0;
			const event = String(ev.event ?? "");
			// reporter_added carries "TEAM|handle" — bsky handles alone run past 32 ("GFC|" +
			// girlssoccernetwork.bsky.social = 34), so this event gets 64; everything else keeps 32.
			return {
				event,
				param: String(ev.param ?? "").slice(0, event === "reporter_added" ? 64 : 32),
				n: Math.min(Math.max(n, 0), 10_000),
			};
		})
		.filter((e) => ANALYTICS_EVENTS.has(e.event) && e.n > 0);
	if (events.length === 0) return new Response(null, { status: 204 });

	const sb = env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string };
	if (!sb.SUPABASE_URL || !sb.SUPABASE_SERVICE_ROLE_KEY) {
		// Unconfigured environment (e.g. local dev without .dev.vars) → quiet no-op, not a 5xx.
		return new Response(null, { status: 204 });
	}
	const base = sb.SUPABASE_URL.replace(/\/$/, "");
	const key = sb.SUPABASE_SERVICE_ROLE_KEY;
	ctx.waitUntil(
		(async () => {
			try {
				const r = await fetch(`${base}/rest/v1/rpc/increment_counters`, {
					method: "POST",
					headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
					body: JSON.stringify({ p_events: events }),
				});
				if (!r.ok) emitDiag(env, ctx, "analyticsRpcFail", `increment_counters ${r.status}`);
				// After the counts land, so this week's total already includes this device.
				else await maybeEmailNewDevice(env, ctx, events, base, key);
			} catch (err) {
				emitDiag(env, ctx, "analyticsRpcFail", String(err).slice(0, 80));
			}
		})(),
	);
	return new Response(null, { status: 204 });
}

/** New-device email (src/new-device-alert.ts): reads only the anonymous counters already received. Off unless
 *  the NEW_DEVICE_ALERT secret is on; capped per day in the ContentStore DO (no KV). */
async function maybeEmailNewDevice(env: Env, ctx: ExecutionContext, events: AnalyticsEvent[], base: string, key: string): Promise<void> {
	const cfg = env as unknown as NewDeviceAlertEnv;
	if (!newDeviceAlertEnabled(cfg) || !hasActivityCounter(events)) return;
	const now = new Date();
	let weekDevices: number | null = null;
	if (!isNewInstall(events)) {
		try {
			const r = await fetch(
				`${base}/rest/v1/analytics_counters?event=eq.active_week&day=gte.${isoWeekStartDay(now)}&select=count`,
				{ headers: { apikey: key, Authorization: `Bearer ${key}` } },
			);
			if (!r.ok) throw new Error(`HTTP ${r.status}`);
			weekDevices = ((await r.json()) as { count: number }[]).reduce((t, row) => t + Number(row.count), 0);
		} catch (e) {
			emitDiag(env, ctx, "newDeviceAlertFail", `week count: ${String((e as Error)?.message ?? e).slice(0, 80)}`);
			return;
		}
	}
	const alert = decideNewDeviceAlert(events, weekDevices, newDeviceBaseline(cfg));
	if (!alert) return;

	const capKey = `alert:newdevice:${now.toISOString().slice(0, 10)}`;
	const sent = Number((await contentGet(env, ctx, [capKey])).get(capKey) ?? 0);
	if (sent >= NEW_DEVICE_DAILY_CAP) {
		emitDiag(env, ctx, "newDeviceAlertCapped", `${alert.subject} (cap ${NEW_DEVICE_DAILY_CAP}/day reached)`);
		return;
	}
	const when = now.toLocaleString("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });
	const ok = await sendOwnerEmail(env, ctx, alert.subject, [
		alert.reason,
		"",
		`When: ${when} ET`,
		osLine(events),
		"",
		"From the anonymous usage counters only — no device id. Turn off before launch:",
		"  printf 0 | npx wrangler secret put NEW_DEVICE_ALERT",
	].join("\n"));
	if (ok) await contentPut(env, ctx, [{ key: capKey, value: String(sent + 1), ttlSec: 2 * 86400 }]);
	else emitDiag(env, ctx, "newDeviceAlertFail", `email not sent: ${alert.subject}`);
}

// ── Error-CLASS diagnostic kinds (2026-07-16; role changed 2026-09-18) ────────────────────────
// The set of diagnostic kinds that are ERRORS (vs traces / success breadcrumbs). Originally the filter for
// the 15-min error-spike EMAIL pager (checkErrorSpike). That pager was RETIRED 2026-09-18 when proxy
// diagnostics moved off KV into the Supabase `server_diagnostics` rollup — this set now drives the ONCE-A-DAY
// digest's "error-class total" line + the Status tab's severity, instead of a sub-hourly page (owner: "a
// single alert per day"). Genuine core OUTAGES still page immediately via runSyntheticChecks, so demoting
// this to a daily total loses no down-detection — only the routine error-breadcrumb chatter is deferred.
const ALERT_ERROR_KINDS = new Set([
	"apiFailure", "parseError", "unexpectedEmpty", "staleServe",
	"analyticsRpcFail", "metricKitDiagnostic", "tier2SignedOutDesync",
	// Roster integrity. `rosterContinuityRefused` = a plausibly-sized ESPN payload that shares
	// almost no players with the trusted copy (contamination-class). `knowherTodoEmpty` fired for
	// real at 2026-W31 when ESPN briefly returned an empty Orlando roster and the edition shipped
	// 15 teams — it was diagnosable only after the fact because nothing surfaced it.
	"rosterContinuityRefused", "knowherTodoEmpty",
	// Nightly verification. A gate failure is one event per failing club-gate — a single club blip is 1–2
	// events and small in the daily total, while a contamination or a deleted club fails many gates at once
	// and shows up loud. Severity scales with blast radius for free. Per-player diffs are informational.
	"rosterTruthGateFail", "rosterTruthRunFail",
	// Trivia content pipeline (roadmap #2). `triviaGroupInfeasible` = an ingest whose pool couldn't satisfy
	// the round constraints (a bad generation) → the prior season stays live. `triviaStaleServe` = the app
	// requested a round past the published season (a missed annual refresh); throttled 1/day, so it's really
	// report-only visibility — health_check_trivia.mjs is the true "wrong-season pool" gate.
	"triviaGroupInfeasible", "triviaStaleServe",
	// Social Club Beat / relevance gate (2026-09-30). `haikuFailure` = the relevance classifier failed
	// (posts unjudged → social/beat dropped, news kept league-wide); `beatListInvalid` = a malformed
	// source-list overlay (seed served instead).
	"haikuFailure", "beatListInvalid", "subrequestCapHit", "podcastFeedFail",
	// New-device email (2026-10-21): the week-count read or the send failed.
	"newDeviceAlertFail",
]);

/** The ONE owner-email primitive (Resend). Every alerting path — the scheduled synthetic checks, the
 *  client crash/feature aggregate, and the daily digest — sends through here, so
 *  there is a single sender, a single `NWSLApp:` subject prefix, and ONE config guard. Returns true iff
 *  Resend accepted the message. Unconfigured (no RESEND_API_KEY / ALERT_EMAIL) → false, silent no-op. A
 *  non-email ALERT_EMAIL (a common setup slip: pasting the API key into it) emits `alertEmailMisconfig`
 *  (NO SILENT FAILURES) and returns false, never leaking the value. Callers own their OWN throttle (a KV
 *  marker) — this primitive always attempts the send. Sender is the `onboarding@resend.dev` sandbox for
 *  now (delivers to the owner's own verified Resend address); a verified Crestside sender is a later item. */
async function sendOwnerEmail(env: Env, ctx: ExecutionContext, subject: string, text: string): Promise<boolean> {
	const cfg = env as unknown as { RESEND_API_KEY?: string; ALERT_EMAIL?: string };
	if (!cfg.RESEND_API_KEY || !cfg.ALERT_EMAIL) return false;
	if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cfg.ALERT_EMAIL.trim())) {
		emitDiag(env, ctx, "alertEmailMisconfig", "ALERT_EMAIL is not an email address — check the secret");
		return false;
	}
	const res = await fetch("https://api.resend.com/emails", {
		method: "POST",
		headers: { Authorization: `Bearer ${cfg.RESEND_API_KEY}`, "Content-Type": "application/json" },
		body: JSON.stringify({
			from: "NWSL App Alerts <onboarding@resend.dev>",
			to: [cfg.ALERT_EMAIL.trim()],
			subject: `NWSLApp: ${subject}`,
			text,
		}),
	});
	if (res.ok) { console.log(`[alert] email sent: ${subject}`); return true; }
	// Capture Resend's reason, not just the code — a bare status is useless mid-incident.
	console.log(`[alert] resend send failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
	return false;
}

/** Once-per-interval gate on the shared 5-min cron: returns true (and stamps `key`) at most once per
 *  `intervalMs`. Lets several slow passes (synthetic checks, the client-aggregate scan, the weekly
 *  digest) ride the one every-5-min tick without each needing its own cron trigger — the free plan caps
 *  cron triggers per account (we're already at 5). Not perfectly atomic across concurrent ticks, but the
 *  cron fires single-threaded per schedule, so a double-run is not a real risk. */
async function dueByMarker(env: Env, key: string, intervalMs: number): Promise<boolean> {
	const last = await env.FEED_TAGS.get(key);
	if (last && Date.now() - Number(last) < intervalMs) return false;
	await env.FEED_TAGS.put(key, String(Date.now()), { expirationTtl: 60 * 60 * 24 * 40 });
	return true;
}

/** Cadence gate that reuses a pass's OWN result key (`…:last`, which it already rewrites every run
 *  with a fresh `at`) as the throttle — so the pass costs ONE KV write/cycle instead of two (the
 *  separate `dueByMarker` `:due` marker + the `:last` payload). Returns true when the pass is due
 *  (never run, or `at` older than intervalMs). Read-only, so a due pass still writes exactly its one
 *  `:last`. Nothing reads the old `:due` markers, so dropping them is invisible. (2026-08-30 KV
 *  write-budget pass, docs/stress-testing.md §7 — cuts the alerting bookkeeping floor 192→96/day.) */
/** `dueBySnapshot` for a ContentStore snapshot: due when never written or older than intervalMs. */
async function dueByContent(env: Env, ctx: ExecutionContext, key: string, intervalMs: number): Promise<boolean> {
	const at = await contentWrittenAt(env, ctx, key);
	if (at !== null) return Date.now() - at >= intervalMs;
	return true;
}

async function dueBySnapshot(env: Env, lastKey: string, intervalMs: number): Promise<boolean> {
	const snap = (await env.FEED_TAGS.get(lastKey, "json").catch(() => null)) as { at?: number } | null;
	return !snap?.at || Date.now() - snap.at >= intervalMs;
}

// ── Scheduled synthetic health checks (A4, 2026-08-23) ────────────────────────────────────────
// The deploy-time health_check_*.mjs scripts assert real data, but ONLY at deploy. A source that breaks
// mid-week (an ESPN outage, an emptied KV pool, a dead IG snapshot) would otherwise be invisible until the
// daily digest. This runs the CRITICAL-availability assertions on the */5 cron (gated to ~30 min) and pages
// IMMEDIATELY on any hard failure — the definitive "the app's core data is actually down" signal, and (since
// the 15-min error-spike pager was retired 2026-09-18) the ONLY self-hosted immediate page. Kept LIGHT (2
// ESPN fetches + a few KV reads) so it never approaches the per-invocation subrequest budget. Editorial
// drift (a dormant reporter, a club on press fallback) is deliberately NOT checked here — that stays in the
// pull Status tab + the daily digest; only genuine outages page.
const SYNTHETIC_LAST_KEY = "synthetic:last";
const SYNTHETIC_ESPN_INTERVAL_MS = 24 * 60 * 60 * 1000; // ESPN probes at most once a day (owner 2026-10-08)
const SYNTHETIC_PAGE_KEY = "synthetic:last-page";
const SYNTHETIC_PAGE_THROTTLE_MS = 60 * 60 * 1000; // at most one synthetic-fail email/hour

/**
 * Retry wrapper for the synthetic PAGER's ESPN HTTP checks ONLY. A transient upstream blip (e.g. a
 * Cloudflare 525 SSL-handshake hiccup on ESPN's edge) self-heals in seconds; without this a single
 * momentary fetch failure pages the owner even though the app is fine (proven 2026-08-26: a 525 on
 * standings emailed a HARD-failure page while the endpoint returned 200 seconds later and the app's
 * Standings served normally). We re-fetch a FAILED check once, ~2.5s later, before it counts toward
 * `fails`. A recovery emits a `syntheticCheckFlaky` breadcrumb (no silent swallow, per the loud-to-
 * engineer rule) but does NOT page. Deliberately NOT used by the live /admin ESPN-core board
 * (`statusCheckESPN` keeps calling `statusFetch` single-shot, so that board still shows real-time
 * truth incl. blips), and NOT applied to the KV pool checks or the "200-but-empty" warn case — those
 * failures are real, not transient network, so a retry must not paper over them.
 */
async function statusFetchPaging(env: Env, ctx: ExecutionContext, label: string, url: string, ua: string, ok: (d: unknown) => boolean, detail: (d: unknown) => string): Promise<StatusCheck> {
	const first = await statusFetch(label, url, ua, ok, detail);
	if (first.status !== "fail") return first;
	await new Promise((r) => setTimeout(r, 2500));
	const retry = await statusFetch(label, url, ua, ok, detail);
	if (retry.status !== "fail") emitDiag(env, ctx, "syntheticCheckFlaky", `${label}: transient "${first.detail}" recovered on retry`);
	return retry;
}

async function runSyntheticChecks(env: Env, ctx: ExecutionContext): Promise<void> {
	const checks: StatusCheck[] = [];
	// Checks carried forward from an earlier run (not re-probed now) — shown on the board, never re-paged.
	const carried = new Set<string>();
	// ESPN core (the Aug-4 outage path). Probed at most ONCE A DAY (owner 2026-10-08): ESPN is an
	// unofficial source (hourly ceiling, docs/decisions.md), and a failure here is no longer an outage —
	// the schedule falls back to the durable last-good, so users never see it; this is a to-do signal for
	// the owner. The probe time rides the SYNTHETIC_LAST_KEY record this pass already rewrites (no extra
	// KV write). Between probes the last result carries forward, labelled with its age. The ESPN circuit
	// breaker + schedule-freshness checks below read KV (+ one ContentStore read for freshness) and still run every pass.
	const prev = (await env.FEED_TAGS.get(SYNTHETIC_LAST_KEY, "json").catch(() => null)) as
		| { espnAt?: number; checks?: StatusCheck[] }
		| null;
	const espnLabels = ["ESPN scoreboard", "ESPN standings"];
	const prevEspn = (prev?.checks ?? []).filter((c) => espnLabels.includes(c.label));
	let espnAt = prev?.espnAt ?? 0;
	if (prevEspn.length === espnLabels.length && Date.now() - espnAt < SYNTHETIC_ESPN_INTERVAL_MS) {
		const ageH = Math.floor((Date.now() - espnAt) / 3_600_000);
		for (const c of prevEspn) {
			checks.push({ ...c, detail: `${c.detail.replace(/ \(checked \d+h ago\)$/, "")} (checked ${ageH}h ago)` });
			carried.add(c.label);
		}
	} else {
		espnAt = Date.now();
		checks.push(await statusFetchPaging(env, ctx, "ESPN scoreboard", ESPN_SCOREBOARD, ESPN_UA,
			(d) => Array.isArray((d as { events?: unknown[] }).events) && ((d as { events?: unknown[] }).events?.length ?? 0) > 0,
			(d) => `${(d as { events?: unknown[] }).events?.length ?? 0} events`));
		checks.push(await statusFetchPaging(env, ctx, "ESPN standings", "https://site.api.espn.com/apis/v2/sports/soccer/usa.nwsl/standings", ESPN_UA,
			(d) => JSON.stringify(d).length > 200, () => "reachable"));
	}
	// Fan Zone content pools live in KV — an emptied/expired pool = the game opens to nothing.
	const khg = (await env.FEED_TAGS.get(KNOWHER_POOL_KEY, "json").catch(() => null)) as { players?: unknown[] } | null;
	checks.push({ label: "Know Her Game pool", status: (khg?.players?.length ?? 0) > 0 ? "ok" : "fail",
		detail: khg?.players?.length ? `${khg.players.length} players` : "MISSING/empty in KV" });
	const triviaV2 = await env.FEED_TAGS.get(TRIVIA_POOL_V2_KEY, "json").catch(() => null);
	const triviaFlat = triviaV2 ? null : ((await env.FEED_TAGS.get(TRIVIA_POOL_KEY, "json").catch(() => null)) as unknown[] | null);
	checks.push({ label: "Trivia pool", status: triviaV2 || (Array.isArray(triviaFlat) && triviaFlat.length > 0) ? "ok" : "fail",
		detail: triviaV2 ? "grouped pool present" : Array.isArray(triviaFlat) && triviaFlat.length ? `${triviaFlat.length} (legacy flat)` : "MISSING/empty in KV" });
	// IG snapshots (the fragile scrape path).
	for (const [label, k] of [["IG players A", poolKey("A")], ["IG players B", poolKey("B")], ["IG clubs", SOCIAL_CLUB_KEY]] as [string, string][]) {
		const raw = await env.FEED_TAGS.get(k).catch(() => null);
		checks.push({ label, status: raw ? "ok" : "fail", detail: raw ? `${Math.round(raw.length / 1024)}KB` : "snapshot MISSING (cron failed or KV expired)" });
	}

	// ESPN circuit breaker (2026-09-15) — closes the alert gap that let a full scoreboard outage go
	// un-paged: the base-URL check above passes because ESPN still answers the bare query, but the app
	// uses a DATED range query ESPN rejects. The AUTO breaker opening IS the direct signal ESPN is
	// failing our real traffic → page. A deliberate owner PAUSE uses a separate key (not read here), so
	// intentional maintenance never cries wolf.
	let breakerOpenUntil = 0;
	try {
		const raw = await env.FEED_TAGS.get(ESPN_BREAKER_KEY);
		if (raw) breakerOpenUntil = (JSON.parse(raw) as { openUntil?: number }).openUntil ?? 0;
	} catch {
		/* treat as closed */
	}
	checks.push({
		label: "ESPN upstream (circuit breaker)",
		status: breakerOpenUntil > Date.now() ? "fail" : "ok",
		detail: breakerOpenUntil > Date.now()
			? `breaker OPEN — ESPN is failing our dated scoreboard queries (backed off until ${new Date(breakerOpenUntil).toISOString()})`
			: "closed",
	});

	// Schedule freshness (2026-09-16) — the durable KV full-season last-good must keep getting refreshed.
	// If ESPN quietly stops serving our full-season query, the app lives on a stale copy and users are
	// UNAFFECTED (the redundancy contract working), so this alert is the ONLY way we'd find out. Missing =
	// not yet warmed → not a fail; a hard ESPN outage is already covered by the two checks above.
	// DEMAND-GATED since 2026-12-05 (owner): stale alone no longer pages, because the copy only refreshes
	// when an app asks; it pages when an app ASKED and the refresh failed (judgeScheduleFreshness).
	{
		const yr = new Date().getUTCFullYear();
		const schedRec = (await env.FEED_TAGS.get(schedSnapKey("usa.nwsl", yr), "json").catch(() => null)) as SchedSnapRecord | null;
		const lastFail = await contentGetJSON<SchedRefreshFail>(env, ctx, SCHED_REFRESH_FAIL_KEY);
		const judged = judgeScheduleFreshness(schedRec?.fetchedAt, lastFail, Date.now());
		checks.push({ label: "Schedule freshness (durable last-good)", ...judged });
	}

	const allFails = checks.filter((c) => c.status === "fail");
	await env.FEED_TAGS.put(SYNTHETIC_LAST_KEY,
		JSON.stringify({ at: Date.now(), espnAt, fails: allFails.length, checks: checks.map((c) => ({ label: c.label, status: c.status, detail: c.detail })) }),
		{ expirationTtl: 60 * 60 * 24 * 7 });
	// Page only on FRESH results — a carried-forward ESPN failure was already paged when it was probed.
	const fails = allFails.filter((c) => !carried.has(c.label));
	if (fails.length === 0) return;

	// A hard failure is definitive (not editorial drift): record it + page immediately (own throttle).
	emitDiag(env, ctx, "syntheticCheckFail", fails.map((c) => c.label).join(", "));
	if (await dueByMarker(env, SYNTHETIC_PAGE_KEY, SYNTHETIC_PAGE_THROTTLE_MS)) {
		await sendOwnerEmail(env, ctx, `${fails.length} core check(s) FAILING`,
			`Scheduled synthetic health check found a HARD failure — the app's core data may be down:\n\n` +
			fails.map((c) => `  ✗ ${c.label}: ${c.detail}`).join("\n") +
			`\n\nAll checks:\n` + checks.map((c) => `  ${c.status === "ok" ? "✓" : "✗"} ${c.label}: ${c.detail}`).join("\n") +
			`\n\nWhere to look: the /admin Status tab · GET /telemetry/recent (x-admin-key).\nThrottled to at most one email/hour.`);
	}
}

// ── Client crash + broken-feature aggregate paging (A5, 2026-08-23) ────────────────────────────
// Client /telemetry lands in the un-paged, spoofable `diag:` sink. This scan (gated ~30 min on the */5
// cron) reads a BOUNDED sample of recent client records and pages when a signal crosses a threshold:
// (1) a CRASH wave — metricKitDiagnostic crumbs (rare + serious → low bar); (2) a BROADLY-FAILING FEATURE
// — many clients reporting the SAME error kind (the "everyone assumes it's broken and I never knew" case).
// Spoof note: /telemetry is per-IP rate-limited (20/60s) but anonymous, so a determined spoofer could fake
// a burst — the worst outcome is a spurious EMAIL (noise, never a mutation), so thresholds sit above
// organic small-scale noise and each category is throttled. (MetricKit delivers on next app launch, so a
// crash wave reflects roughly the past day, not real-time — an accepted limit of the platform.)
const CLIENTAGG_LAST_KEY = "clientagg:last";
const CLIENTAGG_CRASH_PAGE_KEY = "clientagg:crash-page";
const CLIENTAGG_FEAT_PAGE_KEY = "clientagg:feat-page";
// The feature-failure kinds counted by the rollup now live in the client_diagnostics_rollup SQL
// (migration_client_diagnostics.sql): apiFailure, parseError, unexpectedEmpty, staleServe.
const CRASH_WINDOW_MS = 24 * 60 * 60 * 1000, CRASH_THRESHOLD = 5;   // ≥5 crash reports / 24h → page
const FEATURE_WINDOW_MS = 60 * 60 * 1000, FEATURE_THRESHOLD = 25;   // ≥25 reports of ONE kind / 60min → page
const CLIENTAGG_PAGE_THROTTLE_MS = 3 * 60 * 60 * 1000;             // per category, at most one / 3h

async function scanClientAggregate(env: Env, ctx: ExecutionContext): Promise<void> {
	const now = Date.now();
	const crashCut = now - CRASH_WINDOW_MS, featCut = now - FEATURE_WINDOW_MS;
	// Read the DEDUPED Supabase rollup (client_diagnostics) instead of KV-listing the old `diag:` stream
	// — telemetry now lands in Supabase (docs/stress-testing.md §7). One RPC returns the crash count
	// (24h) + per-kind feature-failure counts (60m), with the image-CDN exclusion applied in SQL. The
	// windows are hour-bucketed there (an accepted heuristic; thresholds already sit above noise).
	let crashes = 0;
	let featCounts: Record<string, number> = {};
	const sb = env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string };
	if (sb.SUPABASE_URL && sb.SUPABASE_SERVICE_ROLE_KEY) {
		try {
			const base = sb.SUPABASE_URL.replace(/\/$/, ""), svcKey = sb.SUPABASE_SERVICE_ROLE_KEY;
			const r = await fetch(`${base}/rest/v1/rpc/client_diagnostics_rollup`, {
				method: "POST",
				headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}`, "Content-Type": "application/json" },
				body: JSON.stringify({ p_crash_since: new Date(crashCut).toISOString(), p_feat_since: new Date(featCut).toISOString() }),
			});
			if (r.ok) {
				const roll = (await r.json()) as { crashes?: number; features?: Record<string, number> };
				crashes = Number(roll?.crashes ?? 0);
				featCounts = roll?.features ?? {};
			} else {
				emitDiag(env, ctx, "clientAggRpcFail", `client_diagnostics_rollup ${r.status}`);
			}
		} catch (err) {
			emitDiag(env, ctx, "clientAggRpcFail", String(err).slice(0, 80));
		}
	}
	const worstFeat = Object.entries(featCounts).sort((a, b) => b[1] - a[1])[0];
	await env.FEED_TAGS.put(CLIENTAGG_LAST_KEY, JSON.stringify({ at: now, crashes24h: crashes, features60m: featCounts }), { expirationTtl: 60 * 60 * 24 * 7 });

	if (crashes >= CRASH_THRESHOLD) {
		emitDiag(env, ctx, "clientCrashWave", `${crashes} crash reports in 24h`);
		if (await dueByMarker(env, CLIENTAGG_CRASH_PAGE_KEY, CLIENTAGG_PAGE_THROTTLE_MS)) {
			await sendOwnerEmail(env, ctx, `crash wave — ${crashes} reports in 24h`,
				`${crashes} MetricKit crash/hang reports arrived from devices in the last 24h (threshold ${CRASH_THRESHOLD}).\n` +
				`MetricKit delivers on the app's next launch, so this reflects crashes over roughly the past day.\n\n` +
				`Where to look: GET /telemetry/recent (x-admin-key) · App Store Connect → Crashes.\nThrottled to at most one / 3h.`);
		}
	}
	if (worstFeat && worstFeat[1] >= FEATURE_THRESHOLD) {
		emitDiag(env, ctx, "clientFeatureFailing", `${worstFeat[0]} x${worstFeat[1]} in 60m`);
		if (await dueByMarker(env, CLIENTAGG_FEAT_PAGE_KEY, CLIENTAGG_PAGE_THROTTLE_MS)) {
			await sendOwnerEmail(env, ctx, `a feature is failing across the fleet — ${worstFeat[0]}`,
				`${worstFeat[1]} client reports of "${worstFeat[0]}" in the last 60 min (threshold ${FEATURE_THRESHOLD}) — a feature may be broadly broken in the app.\n\n` +
				`All client error kinds (60m): ${Object.entries(featCounts).map(([k, n]) => `${k} x${n}`).join(", ") || "none"}\n\n` +
				`Where to look: the in-app Diagnostics screen · GET /telemetry/recent (x-admin-key).\nThrottled to at most one / 3h.`);
		}
	}
}

// ── Daily digest (A6, 2026-08-23; weekly → DAILY 2026-09-18) ────────────────────────────────────
// The chronic-failure catch + the product pulse + today's proxy-diagnostics total, in ONE email a day
// (owner: "a single alert per day"). Self-gated to fire once/day (~09:xx UTC) via a KV marker on the */5
// cron — no new cron trigger (free-plan cap). The definitive real-time signals are the synthetic checks +
// the aggregate scan (which page as they happen); this digest is the PULSE — a BOUNDED health rollup (the
// last synthetic + aggregate results, plus today's server_diagnostics rows) alongside the analytics numbers
// the owner values. It absorbed the retired 15-min error-spike pager: the error-class total lives here now.
const DIGEST_MARKER_KEY = "digest:last-day";

async function maybeSendDailyDigest(env: Env, ctx: ExecutionContext): Promise<void> {
	const cfg = env as unknown as { RESEND_API_KEY?: string; ALERT_EMAIL?: string };
	if (!cfg.RESEND_API_KEY || !cfg.ALERT_EMAIL) return;
	if (new Date().getUTCHours() !== 9) return; // the 09:xx UTC window only
	if (!(await dueByMarker(env, DIGEST_MARKER_KEY, 20 * 60 * 60 * 1000))) return; // once/day (20h guard)
	await sendDigest(env, ctx);
}

/** Build + send the daily digest UNCONDITIONALLY (the once/day gating lives in maybeSendDailyDigest;
 *  the /admin/selftest hook calls this directly to preview the digest on demand). */
async function sendDigest(env: Env, ctx: ExecutionContext): Promise<void> {
	const synth = (await env.FEED_TAGS.get(SYNTHETIC_LAST_KEY, "json").catch(() => null)) as { at?: number; fails?: number } | null;
	const agg = (await env.FEED_TAGS.get(CLIENTAGG_LAST_KEY, "json").catch(() => null)) as { crashes24h?: number } | null;
	// Today's proxy diagnostics from the Supabase rollup (server_diagnostics) → kind histogram + error-class
	// total (the signal the retired 15-min pager used to email). One row per kind per day, so no KV scan.
	const diagRows = await fetchServerDiagnostics(env, utcDayStr(0));
	let errClassToday = 0;
	const kinds: Record<string, number> = {};
	for (const r of diagRows) {
		kinds[r.kind] = (kinds[r.kind] ?? 0) + r.count;
		if (ALERT_ERROR_KINDS.has(r.kind)) errClassToday += r.count;
	}
	const kindLines = Object.entries(kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `  ${k}: ${n}`).join("\n") || "  (none today)";

	// Analytics pulse (reuse the dashboard's computeMetrics).
	let pulse = "  (analytics unavailable)";
	try {
		const m = (await computeMetrics(env)) as { weeks?: { week: string; wau: number; new: number; returning: number }[]; sessions30d?: number; gameOpens?: Record<string, number>; engagement?: Record<string, number> };
		const wk = m.weeks?.[0];
		const games = Object.values(m.gameOpens ?? {}).reduce((a, b) => a + b, 0);
		pulse = [
			wk ? `  WAU (${wk.week}): ${wk.wau}  (new ${wk.new}, returning ${wk.returning})` : "  WAU: n/a",
			`  Sessions (30d): ${m.sessions30d ?? 0}`,
			`  Fan Zone opens (30d): ${games}`,
			`  Game plays (7d): ${Object.entries(m.engagement ?? {}).map(([k, n]) => `${k}=${n}`).join(", ") || "n/a"}`,
		].join("\n");
	} catch { /* keep the fallback line */ }

	// Roster cross-check chronic staleness (v2, 2026-09-15) — clubs whose feeds have DISAGREED (Gate C
	// failing) long enough that the last-known-good is >14d old (fetchedAt = the last time the feeds
	// agreed, since v2 only archives verified copies). A chronic condition an override can't clear (the
	// feeds still disagree), so it belongs in the daily digest, not an immediate page. The KC case.
	let rosterLine = "Roster cross-check: all clubs verified recently";
	try {
		const verdicts = await readVerdicts(env);
		const stale: string[] = [];
		for (const [espnId, v] of Object.entries(verdicts?.clubs ?? {})) {
			if (v.gateCOk ?? v.ok) continue; // membership agrees → healthy
			const rec = (await env.FEED_TAGS.get(`roster:${espnId}`, "json").catch(() => null)) as { fetchedAt?: string } | null;
			if (!rec?.fetchedAt) continue;
			const ageMs = Date.now() - Date.parse(rec.fetchedAt);
			if (ageMs > ROSTER_FALLBACK_STALE_MS) stale.push(`${v.abbr} (${Math.floor(ageMs / 86400000)}d)`);
		}
		if (stale.length) rosterLine = `⚠️ Roster cross-check: feeds disagreeing >14d — ${stale.join(", ")}. Investigate the source / pin an owner override in /admin.`;
	} catch { /* keep the clear line */ }

	const synthLine = synth ? `${synth.fails ? `⚠️ ${synth.fails} FAILING` : "all clear"} (checked ${ageLabel(Date.now() - (synth.at ?? 0))})` : "no run yet";
	await sendOwnerEmail(env, ctx, "daily digest",
		`NWSLApp daily digest.\n\n` +
		`— HEALTH —\n` +
		`Synthetic checks: ${synthLine}\n` +
		`Client crashes (24h): ${agg?.crashes24h ?? 0} reports\n` +
		`${rosterLine}\n` +
		`Proxy diagnostics today — error-class total: ${errClassToday}${errClassToday >= 50 ? " ⚠️ ELEVATED" : ""}\n` +
		`Proxy diagnostics today (by kind):\n${kindLines}\n\n` +
		`— ANALYTICS —\n${pulse}\n\n` +
		`Full detail: the /admin Status + Analytics tabs.`);
}

/** `/admin/selftest?do=classifier-compare` — a one-off SIDE-BY-SIDE of two classifier models on the SAME
 *  live sample with the SAME production prompts (SOCIAL_POLICY / NEWS_POLICY + the featured-player map).
 *  Read-only: nothing is cached or served — verdicts are only returned for review. Sample = recent
 *  original posts from up to 10 feed handles + news items already in the sources snapshot (zero news
 *  fetches), capped so the run stays far under the 50-subrequest budget (~10 Bluesky + ~12 model calls).
 *  Built for the Haiku 4.5 → 5.5 switch (2026-10-08); reusable for any future model change. */
async function runClassifierCompare(env: Env, modelA: string, modelB: string, effortB?: string): Promise<unknown> {
	const apiKey = env.ANTHROPIC_API_KEY;
	if (!apiKey) return { error: "no ANTHROPIC_API_KEY" };
	const playerMap = featuredPlayerMapBlock(await loadPlayerSocial(env));

	// Social sample: recent ORIGINAL posts (reposts aren't classified in production either).
	const handles = (await loadFeedHandles(env)).slice(0, 10);
	const feeds = await Promise.all(handles.map((h) => bskyAuthorFeed(h.handle, 10).catch(() => [] as BskyItem[])));
	const social: FeedCard[] = [];
	feeds.forEach((items, i) => {
		for (const it of items) {
			const text = it.post?.record?.text;
			if (it.reason || !text || !it.post?.uri) continue;
			social.push({ id: `cmp-${hashId(it.post.uri)}`, handle: handles[i].handle, bodyText: text } as unknown as FeedCard);
		}
	});
	const socialSample = social.slice(0, 60);

	// News sample: the pre-Haiku outlet items already sitting in the sources snapshot.
	const snap = await readSourcesSnapshot(env);
	const news: NewsCard[] = [];
	for (const [key, slot] of Object.entries(snap?.sources ?? {})) {
		if (!key.startsWith("news:")) continue;
		for (const it of slot.items as NewsCard[]) if (it?.id) news.push(it);
	}
	const newsSample = news.slice(0, 60);

	const usage: Record<string, { input: number; output: number; calls: number; errors: string[] }> = {};
	const run = async <C, V>(label: string, cards: C[], batchFn: (b: C[], onU: (u: ClassifierUsage) => void) => Promise<V[]>) => {
		const u = (usage[label] ??= { input: 0, output: 0, calls: 0, errors: [] });
		const out: V[] = [];
		for (let i = 0; i < cards.length; i += HAIKU_BATCH) {
			try {
				out.push(...(await batchFn(cards.slice(i, i + HAIKU_BATCH), (x) => {
					u.calls++;
					u.input += x.input_tokens ?? 0;
					u.output += x.output_tokens ?? 0;
				})));
			} catch (e) {
				u.errors.push(String((e as Error)?.message ?? e).slice(0, 120));
			}
		}
		return out;
	};
	// A once; B at each effort level — all on the SAME sample, so the arms are directly comparable
	// (run-to-run sampling noise on borderline posts is real — compare B@low vs B@medium vs A here).
	const efforts = effortB ? [effortB] : ["low", "medium"];
	const arms = [{ label: modelA, model: modelA, effort: undefined as string | undefined }, ...efforts.map((e) => ({ label: `${modelB}@${e}`, model: modelB, effort: e }))];
	const results = await Promise.all(arms.map(async (arm) => ({
		label: arm.label,
		social: await run(`${arm.label}`, socialSample, (b, onU) => haikuClassifySocialBatch(b, apiKey, playerMap, arm.model, onU, arm.effort)),
		news: await run(`${arm.label}`, newsSample, (b, onU) => haikuTagNewsBatch(b, apiKey, playerMap, arm.model, onU, arm.effort)),
	})));

	const key = (v?: { isNWSL?: boolean; teams?: string[]; leagueNews?: boolean }) =>
		v ? `${v.isNWSL ? "NWSL" : "drop"} [${[...(v.teams ?? [])].sort().join(",")}]${v.leagueNews ? " leagueNews" : ""}` : "(no verdict)";
	const byId = <V extends { id: string }>(vs: V[]) => new Map(vs.map((v) => [v.id, key(v as never)]));
	const table = (kind: "social" | "news", cards: { id?: string }[], text: (i: number) => string) => {
		const maps = results.map((r) => byId(r[kind] as { id: string }[]));
		const agreeWithA = results.slice(1).map((r, n) => ({
			arm: r.label,
			agreePct: cards.length ? Math.round((cards.filter((c) => maps[0].get(c.id!) === maps[n + 1].get(c.id!)).length / cards.length) * 1000) / 10 : null,
		}));
		const disagreements = cards.flatMap((c, i) => {
			const verdicts = Object.fromEntries(results.map((r, n) => [r.label, maps[n].get(c.id!) ?? "(no verdict)"]));
			return new Set(Object.values(verdicts)).size > 1 ? [{ text: text(i), ...verdicts }] : [];
		});
		return { total: cards.length, agreeWithA, disagreements };
	};
	return {
		do: "classifier-compare",
		arms: arms.map((a) => a.label),
		social: table("social", socialSample, (i) => `@${socialSample[i].handle}: ${(socialSample[i].bodyText ?? "").replace(/\s+/g, " ").slice(0, 200)}`),
		news: table("news", newsSample, (i) => `(${newsSample[i].sourceName ?? ""}) ${newsSample[i].headline ?? ""}`.slice(0, 200)),
		usage,
		note: "read-only side-by-side on ONE live sample with the production prompts; nothing cached or served",
	};
}

/** GET /admin/selftest?do=… — force each PUSH alerting path on demand (admin-gated) so email delivery
 *  and each detector can be proven end-to-end without waiting for the gates. Returns a small JSON report.
 *  `email` sends a test email; `synthetic`/`aggregate` run the scans NOW (bypassing the ~30-min gate) and
 *  return what they stored; `digest` builds + sends the daily digest immediately; `heartbeat` pings the
 *  proxy healthchecks.io URL. */
async function handleAlertSelfTest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	// Portal surface (under /admin*) → the full gate. Once Access is armed, run selftests from the
	// browser (a raw curl won't carry the Access JWT) — or mint an Access service token for scripts.
	const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: true },
		(kind, detail) => emitDiag(env, ctx, kind, detail));
	if (gate) return gate;
	const doWhat = new URL(request.url).searchParams.get("do") ?? "email";
	const json = (b: unknown) => new Response(JSON.stringify(b, null, 2), { headers: { "Content-Type": "application/json" } });
	switch (doWhat) {
		case "email": {
			const sent = await sendOwnerEmail(env, ctx, "self-test", "This is a self-test alert from /admin/selftest?do=email. If you received it, owner-email delivery works.");
			return json({ do: "email", sent, note: sent ? "sent — check your inbox" : "NOT sent — RESEND_API_KEY / ALERT_EMAIL unset or ALERT_EMAIL not an email (see the alertEmailMisconfig diag)" });
		}
		case "synthetic": {
			await runSyntheticChecks(env, ctx);
			return json({ do: "synthetic", ran: true, last: await env.FEED_TAGS.get(SYNTHETIC_LAST_KEY, "json").catch(() => null), note: "ran now (bypassing the 30-min gate); emails ONLY on a hard failure (throttled 1/hr)" });
		}
		case "aggregate": {
			await scanClientAggregate(env, ctx);
			return json({ do: "aggregate", ran: true, last: await env.FEED_TAGS.get(CLIENTAGG_LAST_KEY, "json").catch(() => null), note: "ran now; emails ONLY above threshold (5 crashes/24h or 25 of one kind/60m)" });
		}
		case "digest": {
			await sendDigest(env, ctx);
			return json({ do: "digest", sent: true, note: "the daily digest was built + sent now (bypassing the once/day gate) — check your inbox" });
		}
		case "classifier-compare": {
			const q = new URL(request.url).searchParams;
			return json(await runClassifierCompare(env, q.get("a") ?? "claude-haiku-4-5", q.get("b") ?? "claude-haiku-5-5", q.get("effort") ?? undefined));
		}
		case "heartbeat": {
			const hc = (env as unknown as { HEALTHCHECK_URL_PROXY?: string }).HEALTHCHECK_URL_PROXY;
			if (!hc) return json({ do: "heartbeat", pinged: false, note: "HEALTHCHECK_URL_PROXY is unset — set it to a healthchecks.io check URL to arm the proxy dead-cron backstop" });
			let ok = false; try { ok = (await fetch(hc)).ok; } catch { /* ok stays false */ }
			return json({ do: "heartbeat", pinged: true, ok, note: "pinged the proxy healthchecks.io check" });
		}
		case "imgmod": {
			// Accept Meta's one-time license for the vision model AND (optionally) live-test the safety
			// pass on a specific image. `?do=imgmod` alone accepts the license (account-wide, idempotent);
			// add `&url=<image>` to classify that image through the real moderateSnapshotBatch path.
			if (!env.AI) return json({ do: "imgmod", ok: false, note: "AI binding unset — deploy with the `ai` binding first" });
			let license: string;
			try {
				const out = await env.AI.run(IMGMOD_MODEL, { prompt: "agree" });
				license = `accepted (model replied: ${String((out as { response?: unknown })?.response ?? "").slice(0, 80)})`;
			} catch (e) {
				return json({ do: "imgmod", ok: false, step: "license", error: String((e as Error)?.message ?? e).slice(0, 200) });
			}
			const testUrl = new URL(request.url).searchParams.get("url");
			if (!testUrl) return json({ do: "imgmod", ok: true, license, note: "license accepted (one-time, account-wide). Add &url=<image> to live-test the safety check." });
			const testCard: { id: string; url: string; thumbnailURL: string; handle: string; mod?: string } = { id: "selftest", url: testUrl, thumbnailURL: testUrl, handle: "@selftest" };
			const res = await moderateSnapshotBatch([testCard], new Set(), 1, {
				ai: env.AI,
				fetchImageBytes,
				diag: (kind, detail) => emitDiag(env, ctx, kind, detail),
			});
			const verdict = res.dropped ? "UNSAFE (dropped)"
				: (res.cards[0] as { mod?: string })?.mod === "ok" ? "SAFE (kept)"
				: "UNJUDGED — the fetch or AI call failed, so it fail-open KEEPS it (check the image URL is fresh)";
			return json({ do: "imgmod", ok: true, license, testUrl, verdict });
		}
		case "moderate": {
			// Kick a moderation pass RIGHT NOW (same work the 5-min tick does) — for clearing the backlog
			// immediately after a deploy without waiting for the next tick. Hit it repeatedly to blast
			// through faster; each pass does one pool's batch. Reports counts via the diag it emits.
			if (!env.AI) return json({ do: "moderate", ok: false, note: "AI binding unset" });
			await kickModeration(env, ctx); // in the ModerationRunner DO (30 s CPU) since 2026-10-20
			return json({ do: "moderate", ok: true, note: "kicked one moderation pass (ModerationRunner DO) — see imageModerationRun in /telemetry/recent; hit again to process the next batch, or just let the 5-min tick finish it" });
		}
		default:
			return json({ error: "unknown ?do=", allowed: ["email", "synthetic", "aggregate", "digest", "heartbeat", "imgmod", "moderate"] });
	}
}

/** GET/POST /admin/moderation-drops — review surface for the Social image-safety backstop's drops.
 *  `{op:"list"}` (default) → recent drops + counts (total / dropped / approved / by-reason). `{op:"approve",
 *  postId, postUrl}` → seed the verdict cache 'safe' (so the next scrape keeps it) + flip the row to
 *  'approved'. Portal surface → `adminGate {jwt:true}`. No-ops (503) when Supabase is unset. */
async function handleModerationDrops(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: true },
		(kind, detail) => emitDiag(env, ctx, kind, detail));
	if (gate) return gate;
	const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
	const sb = env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string };
	if (!sb.SUPABASE_URL || !sb.SUPABASE_SERVICE_ROLE_KEY) return json({ error: "supabase unset" }, 503);
	const base = sb.SUPABASE_URL.replace(/\/$/, ""), svcKey = sb.SUPABASE_SERVICE_ROLE_KEY;
	const headers = { apikey: svcKey, Authorization: `Bearer ${svcKey}`, "Content-Type": "application/json" };

	let body: { op?: string; postId?: string; postUrl?: string } = {};
	if (request.method === "POST") { try { body = await request.json(); } catch { /* empty/invalid → default list */ } }
	const op = body.op ?? "list";

	if (op === "approve") {
		if (!body.postId || !body.postUrl) return json({ error: "postId + postUrl required" }, 400);
		// Keep it going forward: add the post URL to the approve allowlist so future scrapes + the
		// moderation cron treat it as safe (never re-dropped). One small KV key, read-modify-write.
		try {
			const cur = (await env.FEED_TAGS.get(MOD_APPROVED_KEY, "json")) as string[] | null;
			const set = new Set(Array.isArray(cur) ? cur : []); set.add(body.postUrl);
			await env.FEED_TAGS.put(MOD_APPROVED_KEY, JSON.stringify([...set]));
		} catch { /* KV budget — the Supabase row flip below is the durable record */ }
		const r = await fetch(`${base}/rest/v1/rpc/approve_moderation_drop`, { method: "POST", headers, body: JSON.stringify({ p_post_id: body.postId }) });
		if (!r.ok) { emitDiag(env, ctx, "moderationApproveFail", `${r.status}`); return json({ error: `approve failed ${r.status}` }, 502); }
		return json({ ok: true, approved: body.postId });
	}

	// list (default): recent drops, newest first, + summary counts.
	const r = await fetch(`${base}/rest/v1/moderation_drops?select=*&order=dropped_at.desc&limit=200`, { headers });
	if (!r.ok) return json({ error: `list failed ${r.status}` }, 502);
	const drops = (await r.json()) as Array<{ status?: string; reason?: string }>;
	const counts = { total: drops.length, dropped: 0, approved: 0, byReason: {} as Record<string, number> };
	for (const d of drops) {
		if (d.status === "approved") counts.approved++; else counts.dropped++;
		const key = d.reason || "unspecified"; counts.byReason[key] = (counts.byReason[key] ?? 0) + 1;
	}
	return json({ drops, counts });
}

/** Owner view of recent telemetry: `GET /telemetry/recent` (newest first), gated by the same
 *  `x-admin-key`/`BRACKET_ADMIN_KEY` secret as the other admin routes. */
async function handleTelemetryRecent(request: Request, env: Env): Promise<Response> {
	// Curl-style key endpoint (never behind Access) → constant-time key + failure throttle only.
	const gate = await adminGate(request, env as unknown as AdminAuthEnv, { jwt: false });
	if (gate) return gate;
	// Both halves now live in Supabase rollups: server diagnostics in `server_diagnostics` (moved off the
	// `sdiag:` KV stream 2026-09-18), client telemetry in the DEDUPED `client_diagnostics`. Merge both for
	// the owner view — server rows carry a per-(day,kind) `count` + latest sample, client rows carry
	// `last_seen` + a `count`. Each half degrades to empty (never 5xx) if Supabase is unreachable.
	const serverRows = await fetchServerDiagnostics(env, utcDayStr(-3)); // last few days, newest-seen first
	const serverRecords = serverRows.map((r) => ({
		at: r.last_seen, day: r.day, app: "proxy", os: "worker", origin: "server",
		kind: r.kind, detail: r.last_detail, count: r.count,
	}));

	let clientRecords: unknown[] = [];
	const sb = env as unknown as { SUPABASE_URL?: string; SUPABASE_SERVICE_ROLE_KEY?: string };
	if (sb.SUPABASE_URL && sb.SUPABASE_SERVICE_ROLE_KEY) {
		try {
			const base = sb.SUPABASE_URL.replace(/\/$/, ""), svcKey = sb.SUPABASE_SERVICE_ROLE_KEY;
			const r = await fetch(`${base}/rest/v1/client_diagnostics?select=last_seen,hour,kind,detail,count,app,os&order=last_seen.desc&limit=100`, {
				headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}` },
			});
			if (r.ok) clientRecords = (await r.json()) as unknown[];
		} catch { /* owner view degrades to server-only, never 5xx */ }
	}
	return Response.json([...serverRecords, ...clientRecords]);
}

/** Serve a team's NWSL crest as a transparent PNG: `GET /crest?team=WAS`. The PNGs are
 *  rasterized offline from NWSL's vector/raster sources (named-transform-only CDN ⇒ no clean
 *  client-side transparent PNG) and stored per team in KV (`crest:{ABBR}`) by
 *  scripts/load_crests.mjs. A team not loaded yet → 404, and the app keeps its existing ESPN
 *  crest (TeamLogo's fallback). Read-only and keyed by the normalized abbreviation, so every
 *  request for a team maps to one edge-cache entry. */
async function handleCrest(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	// Team comes from the path (`/crest/{ABBR}`, the preferred form) or the legacy
	// `?team=` query. The path form exists because a consumer's managed fetch cache can
	// pin a 404 keyed on the `/crest` path ALONE (ignoring the query), which a query
	// cache-version bump then can't evict — a per-team path sidesteps that entirely.
	const pathTeam = url.pathname.startsWith("/crest/") ? url.pathname.slice("/crest/".length) : "";
	const team = (pathTeam || url.searchParams.get("team") || "").toUpperCase().replace(/[^A-Z]/g, "");
	if (!team) return new Response("missing team", { status: 400 });

	const cache = caches.default;
	const cacheUrl = new URL(url);
	cacheUrl.search = "";
	cacheUrl.searchParams.set("team", team);
	cacheUrl.searchParams.set("cv", "3"); // manual cache-version lever (bump to drop stale edge crests)
	const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

	const hit = await cache.match(cacheKey);
	if (hit) return withCacheStatus(hit, "HIT");

	let bytes: ArrayBuffer | null;
	try {
		bytes = await env.FEED_TAGS.get(`crest:${team}`, "arrayBuffer");
	} catch {
		return new Response("crest unavailable", { status: 502 });
	}
	// `no-store` on the 404 so a consumer NEVER pins this miss in its managed cache (the
	// bug that made the self-hosted crest "dead": an early 404 cached for a day). The app
	// falls back to ESPN/ring on a 404 anyway.
	if (!bytes) return new Response("no crest for team", { status: 404, headers: { "Cache-Control": "no-store" } });

	const headers = new Headers();
	headers.set("Content-Type", "image/png");
	headers.set("Cache-Control", `public, max-age=${CREST_TTL}`);
	const body = new Response(bytes, { status: 200, headers });
	ctx.waitUntil(cache.put(cacheKey, body.clone()));
	return withCacheStatus(body, "MISS");
}

// Roster resilience: ESPN occasionally serves an implausibly small roster for a
// team (e.g. 1 player) while every other team is full. We cache the last-known-good
// roster in KV and serve it (with an honest `proxyCachedAsOf` marker) when ESPN
// comes back short — so the app stops over-relying on data ESPN doesn't prioritize.
const ESPN_ROSTER = (id: string) => `https://site.api.espn.com/apis/site/v2/sports/soccer/usa.nwsl/teams/${id}/roster`;
// ROSTER_GOOD_MIN is imported from bracket-engine.ts — one definition, so this route and the
// engine's resilient fetch can never disagree about what counts as an implausible squad.
const ROSTER_CACHE_TTL = 60 * 60 * 24 * 90; // 90d last-known-good (long backstop; staleness alert fires first)
// v2 (2026-09-15): rosters change ~3×/year, so a 6h edge was obsessive. 24h = a healed roster / real
// transfer still surfaces next-day, at ≤1 ESPN fetch/club/day.
const ROSTER_EDGE_TTL = 60 * 60 * 24; // 24h upstream edge cache
// The last-known-good is re-archived at most this often per club: verified-good rosters barely change,
// so a weekly snapshot keeps the fallback fresh (≤1wk stale when a club breaks) at ~1 KV write/club/week.
const ROSTER_SNAPSHOT_MIN_AGE_MS = 60 * 60 * 24 * 7 * 1000; // 7d
// A club held on its fallback longer than this while the feeds still disagree gets a pageable alert —
// the last-known-good is real, but a weeks-old roster needs a human (an owner override) to heal it.
const ROSTER_FALLBACK_STALE_MS = 60 * 60 * 24 * 14 * 1000; // 14d

interface RosterCacheRecord {
	fetchedAt: string; // ISO timestamp of the good fetch (surfaced to the app as proxyCachedAsOf)
	body: unknown; // ESPN's roster payload, verbatim
}

export function athleteCount(body: unknown): number {
	const a = (body as { athletes?: unknown })?.athletes;
	return Array.isArray(a) ? a.length : -1;
}

/** Pure roster-serve decision (unit-tested; the route wires fetch/KV/diag around it):
 *  - "live": ESPN returned a plausible squad → serve it (and the caller caches it).
 *  - "cached": ESPN came back short but a fuller last-known-good exists → serve cached + marker.
 *  - "live-small": ESPN short and no better cache → serve the small live payload honestly.
 *  - "none": no live payload and no cache → caller 502s. */
export function chooseRosterServe(opts: {
	hasLive: boolean;
	liveCount: number;
	hasCached: boolean;
	cachedCount: number;
}): "live" | "cached" | "live-small" | "none" {
	const { hasLive, liveCount, hasCached, cachedCount } = opts;
	if (hasLive && liveCount >= ROSTER_GOOD_MIN) return "live";
	if (hasCached && cachedCount > liveCount) return "cached";
	if (hasLive) return "live-small";
	return "none";
}

/** Minimum share of the CACHED squad that must still appear in a new live payload before that
 *  payload is allowed to replace the last-known-good copy. Measured 2026-07-30 across all 16
 *  clubs: normal ESPN↔ESPN week-to-week churn keeps ≥90% of names, while a wholesale
 *  contamination (another league's/sport's players, the failure that hit a sibling provider's
 *  Bay FC entry) scores ~0%. 50% sits in the empty middle of that gap — far below real churn,
 *  far above any substitution event. */
export const ROSTER_CONTINUITY_MIN = 0.5;

/** Normalized athlete display names from an ESPN roster body. Uses the headshot module's
 *  `normalizeName` so accent/punctuation drift between two fetches ("Sveindís" vs "Sveindis")
 *  can never masquerade as squad churn. */
export function rosterNames(body: unknown): string[] {
	const athletes = (body as { athletes?: { displayName?: string }[] })?.athletes;
	if (!Array.isArray(athletes)) return [];
	return athletes
		.map((a) => normalizeName(a?.displayName ?? ""))
		.filter((n) => n.length > 0);
}

/** Pure decision: may a plausibly-sized live payload REPLACE the last-known-good cache?
 *
 *  This exists because the size floor alone can't tell a real squad from a well-formed wrong
 *  one. A contaminated roster of ~25 players passes `ROSTER_GOOD_MIN`, so before this guard the
 *  very first request would overwrite the good copy with garbage — the fallback destroying
 *  itself at exactly the moment it's needed. Continuity asks the question size can't: are these
 *  still broadly the same people?
 *
 *  Note this gates the WRITE only. The live payload is still served (honestly) either way —
 *  refusing to serve on a heuristic would risk hiding a real roster. */
export function rosterCacheRefreshDecision(
	liveBody: unknown,
	cachedBody: unknown | null,
): { refresh: boolean; overlap: number } {
	const cached = rosterNames(cachedBody);
	// Nothing to compare against (first fetch, expired cache) → accept and bootstrap.
	if (cached.length === 0) return { refresh: true, overlap: 1 };
	const live = new Set(rosterNames(liveBody));
	const kept = cached.filter((n) => live.has(n)).length;
	const overlap = kept / cached.length;
	return { refresh: overlap >= ROSTER_CONTINUITY_MIN, overlap };
}

/** Pure serve/refresh plan for the GOOD path (live payload ≥ ROSTER_GOOD_MIN) — v2, 2026-09-15.
 *
 *  v1 gated the cache on the blind >50%-vs-previous-snapshot continuity AND the nightly verdict,
 *  ANDed together. Two flaws: (a) a stale/bad previous snapshot could BLOCK a verified refresh
 *  (locked onto a bad baseline), and (b) the verdict folded Gate B, so a cosmetic duplicate jersey
 *  froze the whole club. v2 gates on **membership agreement (Gate C) alone** and adds a who-broke
 *  disambiguator so a broken *league* feed can't freeze a healthy ESPN club (the KC case).
 *
 *  Inputs:
 *  - `gateCOk`   — the nightly ESPN×NWSL MEMBERSHIP verdict for this club (fail-open true if none).
 *  - `hasCached` — a last-known-good exists.
 *  - `cacheAgeMs`— age of that last-known-good (null ⇒ none); throttles the weekly snapshot write.
 *  - `espnVsGoodOverlap` — share of the cached last-known-good still present in LIVE ESPN (1 if none).
 *
 *  Three cases, in precedence order:
 *   1. `espn-diverged` — live ESPN shares <50% with the TRUSTED last-known-good ⇒ ESPN is the broken
 *      side (contamination). Serve cached; never archive. (Independent of the verdict — real-time.)
 *   2. `verified` / `verified-recent` — Gate C agrees ⇒ serve live; archive it, but at most weekly.
 *   3. `disagree-league-suspect` — Gate C disagrees yet ESPN still matches the last-known-good ⇒ the
 *      LEAGUE feed is the suspect. Keep serving LIVE ESPN (don't freeze on a stale copy); never
 *      archive a payload the cross-check can't confirm. */
export function goodPathPlan(opts: {
	gateCOk: boolean;
	hasCached: boolean;
	cacheAgeMs: number | null;
	espnVsGoodOverlap: number;
}): {
	serve: "live" | "cached";
	refreshCache: boolean;
	reason: "espn-diverged" | "verified" | "verified-recent" | "disagree-league-suspect" | "no-cache-fail-open";
} {
	const { gateCOk, hasCached, cacheAgeMs, espnVsGoodOverlap } = opts;
	const espnStable = cacheAgeMs == null || espnVsGoodOverlap >= ROSTER_CONTINUITY_MIN;
	const weeklyDue = cacheAgeMs == null || cacheAgeMs >= ROSTER_SNAPSHOT_MIN_AGE_MS;

	// 1. Contamination shield (real-time, verdict-independent): ESPN wildly unlike the trusted copy.
	if (hasCached && !espnStable) return { serve: "cached", refreshCache: false, reason: "espn-diverged" };

	// 2. Membership verified by last night's cross-check (or no verdict → fail open).
	if (gateCOk) return { serve: "live", refreshCache: weeklyDue, reason: weeklyDue ? "verified" : "verified-recent" };

	// 3. Feeds disagree but ESPN is stable vs the last-known-good → the league feed is the suspect.
	if (hasCached) return { serve: "live", refreshCache: false, reason: "disagree-league-suspect" };
	return { serve: "live", refreshCache: false, reason: "no-cache-fail-open" };
}

/** Serialize a roster body. When served from the last-known-good cache, inject a top-level
 *  `proxyCachedAsOf` so the app can show an honest "Roster as of <date>" indicator. */
export function rosterResponse(body: unknown, cachedAsOf: string | null): Response {
	const out =
		cachedAsOf && body && typeof body === "object"
			? { ...(body as Record<string, unknown>), proxyCachedAsOf: cachedAsOf }
			: body;
	// Short max-age: a roster can change (and ESPN can heal), so fan-out briefly but don't pin.
	return Response.json(out, { headers: { "Cache-Control": "public, max-age=300" } });
}

/** Serve one club's roster: `GET /roster?team=<espnTeamId>`. Passes ESPN through when it
 *  returns a plausible squad (and caches it as last-known-good), but falls back to the cached
 *  roster when ESPN comes back implausibly small or fails — never silently (emits diag). */
async function handleRoster(url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
	const id = (url.searchParams.get("team") ?? "").replace(/[^0-9]/g, "");
	if (!id) return new Response("missing ?team", { status: 400 });
	const kvKey = `roster:${id}`;

	// 1. Fetch ESPN live (briefly edge-cached for fan-out) — UNLESS ESPN is deliberately paused (kill
	//    switch): leave `live` null so the last-known-good fallback (step 3) serves, without touching ESPN.
	let live: unknown = null;
	let liveCount = -1;
	if (await isEspnManuallyPaused(env)) {
		emitDiagCoalesced(env, ctx, "espnBreakerSkip", `/roster ${id} — ESPN paused, served last-known-good`, "/roster");
	} else {
		try {
			const r = await fetch(ESPN_ROSTER(id), {
				headers: { "User-Agent": ESPN_UA, Accept: "application/json" },
				cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": ROSTER_EDGE_TTL, "404": 0, "500-599": 0 } },
			});
			if (r.ok) {
				live = await r.json();
				liveCount = athleteCount(live);
			} else {
				emitDiag(env, ctx, "rosterUpstreamStatus", `${id} → ${r.status}`);
			}
		} catch (e) {
			emitDiag(env, ctx, "rosterUpstreamThrew", `${id}: ${(e as Error).message.slice(0, 40)}`);
		}
	}

	// Read the last-known-good once, up front: step 2 needs it to decide whether the live
	// payload may REPLACE it, and step 3 needs it as the fallback body.
	let cached: RosterCacheRecord | null = null;
	try {
		cached = (await env.FEED_TAGS.get(kvKey, "json")) as RosterCacheRecord | null;
	} catch {
		/* KV read failure → treat as no cache (fails open: step 2 bootstraps, step 3 serves live) */
	}

	// Owner rulings outrank both feeds. Applied to whatever we end up serving (live OR cached), and
	// applied AFTER the cache write below, so the stored last-known-good stays raw ESPN — an override
	// is a presentation-time correction, never something baked into the archive.
	let overrides: OverrideMap = {};
	try {
		overrides = await readOverrides(env);
	} catch {
		/* fail open: no overrides is exactly today's behaviour */
	}
	const serve = (body: unknown, asOf: string | null): Response => {
		const { body: patched, applied } = applyOverrides(body, overrides, Date.now());
		if (applied.length > 0) {
			emitDiag(env, ctx, "rosterOverrideApplied", `${id} n=${applied.length} ${applied.slice(0, 3).join(",")}`);
		}
		return rosterResponse(patched, asOf);
	};

	// 2. Plausible squad → decide what to SERVE and whether the payload may become the new
	//    last-known-good (goodPathPlan v2). The cache gates on MEMBERSHIP agreement (Gate C) alone —
	//    a cosmetic Gate B failure (duplicate jersey) no longer freezes a club — plus a real-time
	//    contamination shield and a who-broke disambiguator (a broken LEAGUE feed keeps serving live
	//    ESPN instead of freezing on a stale copy). Snapshot writes are throttled to ~weekly.
	if (liveCount >= ROSTER_GOOD_MIN) {
		const { overlap } = rosterCacheRefreshDecision(live, cached?.body ?? null);

		let gateCOk = true;
		try {
			const verdicts = await readVerdicts(env);
			const v = verdicts?.clubs?.[id];
			// Gate the cache on membership (gateC) only; fall back to `ok` for an old-shape verdict
			// still in KV (one cycle, until the next nightly run stamps gateCOk).
			if (v) gateCOk = v.gateCOk ?? v.ok;
		} catch {
			/* fail open — no verdict is not a verdict against */
		}

		const cacheAgeMs = cached ? Date.now() - Date.parse(cached.fetchedAt) : null;
		const plan = goodPathPlan({ gateCOk, hasCached: cached != null, cacheAgeMs, espnVsGoodOverlap: overlap });
		if (plan.reason === "espn-diverged") {
			// Loud: contamination-class. ESPN diverged from the trusted copy → users keep last-known-good.
			emitDiag(env, ctx, "rosterContinuityRefused", `${id} overlap=${Math.round(overlap * 100)}% live=${liveCount}`);
		} else if (plan.reason === "disagree-league-suspect") {
			// Gate C failed but ESPN matches the trusted copy → the LEAGUE feed is the suspect; serve
			// live ESPN rather than freeze. The staleness alert (synthetic check) pages if this persists.
			emitDiag(env, ctx, "rosterVerdictHold", `${id} gateC-fail, ESPN stable → serving live (league feed suspect)`);
		}
		if (plan.refreshCache) {
			const record: RosterCacheRecord = { fetchedAt: new Date().toISOString(), body: live };
			ctx.waitUntil(env.FEED_TAGS.put(kvKey, JSON.stringify(record), { expirationTtl: ROSTER_CACHE_TTL }));
		}
		if (plan.serve === "cached" && cached) return serve(cached.body, cached.fetchedAt);
		return serve(live, null);
	}

	// 3. Implausibly small (or upstream failed) → fall back to last-known-good if it's fuller.
	const cachedCount = cached ? athleteCount(cached.body) : -1;
	const decision = chooseRosterServe({
		hasLive: live != null,
		liveCount,
		hasCached: cached != null,
		cachedCount,
	});
	if (decision === "cached" && cached) {
		emitDiag(env, ctx, "rosterStaleServe", `${id} live=${liveCount} cached=${cachedCount}`);
		return serve(cached.body, cached.fetchedAt);
	}
	if (decision === "live-small") {
		// Nothing better than the live (small) payload — serve it honestly (diag flags it).
		emitDiag(env, ctx, "rosterImplausibleNoCache", `${id} live=${liveCount}`);
		return serve(live, null);
	}
	// No live payload AND no cache to fall back to → loud failure.
	emitDiag(env, ctx, "rosterUnavailable", `${id} live=${liveCount} cached=${cachedCount}`);
	return new Response("roster unavailable", { status: 502 });
}

