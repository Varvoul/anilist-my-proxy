// GET /api/news                                          (added t257, v1.6.0)
//
// AGGREGATED NEWS FEED — the my-proxy leg of the Navi news chain (scraper ->
// my-proxy -> koto). Wraps the shared _lib/news-core.cjs collector; identical
// response schema to the scraper's /v4/news and koto's /api/news.
//
// AUTH: withAuth (X-Proxy-Key + /p/<URL_PATH_SECRET>/) — same gate as every
//       other route in this project.
// CACHE: EXACT-KEY local cache (path + full sorted query) with PER-TYPE TTL:
//        breaking/episode 30m, threads/discussion 1h, new/upcoming 1h,
//        airing 15m, reviews 2h, all 30m. Any single param/filter/pagination
//        change = different key = guaranteed fresh upstream fetch. ?refresh=1
//        bypasses. (This route keeps its OWN map instead of the shared
//        _lib/cache.js because that one pins a fixed 4h TTL — the owner asked
//        for per-type TTLs on news.)

const { withAuth } = require("./_lib/auth");
const newsCore = require("./_lib/news-core.cjs");

const MAX_ENTRIES = 300;
const store = new Map(); // key -> { body, at }

function lookup(key, ttlMs, fresh) {
  if (fresh) { store.delete(key); return null; }
  const e = store.get(key);
  if (!e) return null;
  if (Date.now() - e.at < ttlMs) return { body: e.body, state: "HIT" };
  return { body: e.body, state: "STALE" };
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Proxy-Key");
}

function sendJson(res, status, body, extra = {}) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  setCors(res);
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

const VALID = new Set(Object.keys(newsCore.TTL));

module.exports = withAuth(async (req, res) => {
  if (req.method === "OPTIONS") { res.statusCode = 204; setCors(res); res.end(); return; }
  if (req.method !== "GET" && req.method !== "HEAD") { return sendJson(res, 405, { status: 405, error: "GET only" }); }

  // parse raw query (req.query is fine on Vercel node runtime)
  const p = req.query || {};
  const fresh = p.refresh === "1" || p.refresh === "true";
  const type = String(p.type || "all").toLowerCase();
  if (!VALID.has(type)) {
    return sendJson(res, 400, { status: 400, error: `unknown type "${type}" — valid: ${[...VALID].join(", ")}` });
  }

  const params = {};
  for (const k of Object.keys(p).sort()) params[k] = p[k];
  const key = "news:" + JSON.stringify(params);
  const ttlMs = newsCore.TTL[type] || newsCore.TTL.all;
  const smax = newsCore.SMAX[type] || newsCore.SMAX.all;
  const cc = `public, max-age=60, s-maxage=${smax}, stale-while-revalidate=86400`;

  const hit = lookup(key, ttlMs, fresh);
  if (hit) {
    const body = { ...hit.body, request_cached: true, ...(hit.state === "STALE" ? { _stale: true } : {}) };
    return sendJson(res, 200, body, { "Cache-Control": cc, "X-News-Cache": hit.state });
  }

  try {
    const r = await newsCore.collectNews(type, { page: p.page, per: p.per, id: p.id });
    const body = {
      request_hash: `request:proxy:news:${type}:${Date.now()}`,
      request_cached: false,
      request_cache_expiry: Math.floor(ttlMs / 1000),
      _source: "news-core/anilist+rss",
      _leg: "anilist-my-proxy",
      pagination: {
        last_visible_page: r.has_next ? r.page + 1 : r.page,
        has_next_page: !!r.has_next,
        current_page: r.page,
        items: { count: (r.items || []).length, total: null },
        per_page: type === "all" ? null : r.per,
      },
      data: r.items !== undefined ? r.items : r.sections,
      meta: {
        type,
        generated_at: new Date().toISOString(),
        ttl_seconds: Math.floor(ttlMs / 1000),
        served: "FRESH",
        sources: r.sources || [],
        note: "exact-key cache: any param/filter/pagination change forces a fresh fetch",
      },
    };
    if (store.size >= MAX_ENTRIES) {
      const oldest = store.keys().next().value;
      store.delete(oldest);
    }
    store.set(key, { body, at: Date.now() });
    return sendJson(res, 200, body, { "Cache-Control": cc, "X-News-Cache": "MISS" });
  } catch (e) {
    const stale = lookup(key, 365 * 24 * 3600 * 1000, false);
    if (stale && stale.body) {
      return sendJson(res, 200, { ...stale.body, request_cached: true, _stale: true, _error: String(e.message || e) }, { "Cache-Control": "no-store", "X-News-Cache": "STALE-ERROR" });
    }
    return sendJson(res, 502, { status: 502, error: String(e.message || e), meta: { type, served: "ERROR" } });
  }
});
