// @ts-nocheck
// =====================================================================
// A-Precision — Prospect data feeds (Supabase Edge Function "prospect-feeds")
//
// Reads NSW Planning Portal open data for a lodgement-date range:
//   - construction certificates (Online PCC data API), which name the builder
//   - development applications (Online DA Data API)
// keeps the records near the office and above a minimum value, and returns
// them in a compact form for the Prospect tab.
//
// The Planning Portal needs no API key. This function exists only because the
// Portal doesn't let browsers read its data directly. No secrets are needed.
//
// Data: NSW Department of Planning, Housing and Infrastructure — NSW Planning
// Portal open data (Creative Commons Attribution).
// =====================================================================

const PORTAL = "https://api.apps1.nsw.gov.au/eplanning/data/v0";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://gcdkxapepawiixyusjnu.supabase.co";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "sb_publishable_tb77mPEA7LCKq4cQNT2W9Q_BKZtBi7P";
const PAGE_SIZE = 1000; // records per Portal request (the Portal accepts 1000)
const MAX_PAGES = 12;   // per feed per call — about 12,000 records
const MAX_DAYS = 120;   // longest date range one call accepts
const PARALLEL = 3;     // Portal requests at once

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
const fail = (message, status) => json({ ok: false, error: message }, status);

// The gateway's JWT check would also accept the project's anon key, so confirm
// the token belongs to a real signed-in user.
async function isSignedInUser(req) {
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { Authorization: auth, apikey: SUPABASE_ANON_KEY } });
  if (!res.ok) return false;
  const user = await res.json().catch(() => null);
  return !!user?.id;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const isoDay = (s) => (typeof s === "string" && DAY_RE.test(s) && !isNaN(Date.parse(s + "T00:00:00Z")) ? s : null);
const num = (v) => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const text = (v) => String(v ?? "").trim();
const day = (s) => (typeof s === "string" && s.length >= 10 ? s.slice(0, 10) : null);

function km(lat1, lng1, lat2, lng2) {
  const t = Math.PI / 180, dLat = (lat2 - lat1) * t, dLng = (lng2 - lng1) * t;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * t) * Math.cos(lat2 * t) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(a));
}

async function portalPage(feed, from, to, page) {
  const res = await fetch(`${PORTAL}/${feed}`, {
    headers: {
      PageSize: String(PAGE_SIZE),
      PageNumber: String(page),
      filters: JSON.stringify({ filters: { LodgementDateFrom: from, LodgementDateTo: to } }),
    },
    signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw new Error(`the Planning Portal answered ${res.status} (${feed}, page ${page})`);
  return await res.json();
}

async function portalAll(feed, from, to) {
  const first = await portalPage(feed, from, to, 1);
  const pages = Math.max(1, Number(first.TotalPages) || 1);
  const want = Math.min(pages, MAX_PAGES);
  const results = [first];
  for (let p = 2; p <= want; p += PARALLEL) {
    const batch = [];
    for (let q = p; q < p + PARALLEL && q <= want; q++) batch.push(portalPage(feed, from, to, q));
    results.push(...(await Promise.all(batch)));
  }
  const apps = results.flatMap((r) => (Array.isArray(r?.Application) ? r.Application : []));
  return { apps, total: Number(first.TotalCount) || apps.length, complete: pages <= MAX_PAGES };
}

function place(a) {
  const l = Array.isArray(a.Location) && a.Location.length ? a.Location[0] || {} : {};
  const lat = parseFloat(l.Y), lng = parseFloat(l.X);
  return {
    address: text(l.FullAddress).replace(/\s+/g, " "),
    suburb: text(l.Suburb),
    postcode: text(l.Postcode),
    lat: Number.isFinite(lat) ? lat : null,
    lng: Number.isFinite(lng) ? lng : null,
  };
}
const devTypes = (a) =>
  Array.isArray(a.DevelopmentType) ? a.DevelopmentType.map((t) => text(t?.DevelopmentType)).filter(Boolean) : [];
// Some records give only a lot and plan number ("1/48/4758207", "604/-/DP1299738") or a title reference
// ("CT VOL 5018 FOLIO 1"). The Portal's map point for those can be far from the real site, so they're
// left out rather than shown in the wrong place.
const hasStreet = (address) =>
  /[A-Za-z]{3,}/.test(address.replace(/\b(?:LOT|DP|SP|SEC|SECTION|PT|PART|CT|VOL|VOLUME|FOLIO)(?=\d|\b)/gi, ""));

// Construction certificate: the last approval before building starts. Names the builder.
function certificate(a) {
  return {
    id: text(a.PlanningPortalApplicationNumber),
    lodged: day(a.LodgementDate),
    determined: day(a.DeterminationDate),
    status: text(a.ApplicationStatus),
    cost: num(a.CostOfDevelopment) || 0,
    builder: text(a.BuilderLegalName),
    builder_trading: text(a.BuilderTradingName),
    use: text(a.ProposedBuildingUse),
    types: devTypes(a),
    storeys: num(a.StoreysProposed),
    units: num(a.UnitsProposed),
    council: text(a.Council?.CouncilName),
    ...place(a),
  };
}

// Development application: planning approval stage. No applicant or builder name in the open data.
function application(a) {
  return {
    id: text(a.PlanningPortalApplicationNumber),
    council_ref: text(a.CouncilApplicationNumber),
    type: text(a.ApplicationType),
    lodged: day(a.LodgementDate),
    status: text(a.ApplicationStatus),
    cost: num(a.CostOfDevelopment) || 0,
    types: devTypes(a),
    dwellings: num(a.NumberOfNewDwellings),
    storeys: num(a.NumberOfStoreys),
    lots: num(a.NumberOfProposedLots),
    council: text(a.Council?.CouncilName),
    ...place(a),
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return fail("Use POST.", 405);
  if (!(await isSignedInUser(req))) return fail("Please sign in again.", 401);

  let body;
  try {
    body = await req.json();
  } catch (_e) {
    return fail("Request body was not valid JSON.", 400);
  }
  const from = isoDay(body?.from), to = isoDay(body?.to);
  if (!from || !to || from > to) return fail("Send from and to as YYYY-MM-DD, with from on or before to.", 400);
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > MAX_DAYS) return fail(`Ask for ${MAX_DAYS} days or fewer at a time.`, 400);

  const lat = num(body.lat) ?? -33.7969, lng = num(body.lng) ?? 151.1213;
  const radius = Math.min(Math.max(num(body.radius_km) ?? 100, 1), 500);
  const wanted = Array.isArray(body.feeds) ? body.feeds : ["cc", "da"];
  const feeds = [
    { key: "cc", name: "OnlineCC", shape: certificate, min: Math.max(num(body.cc_min) ?? 1000000, 0), keep: () => true },
    { key: "da", name: "OnlineDA", shape: application, min: Math.max(num(body.da_min) ?? 5000000, 0), keep: (r) => r.type === "Development Application" },
  ].filter((f) => wanted.includes(f.key));
  if (!feeds.length) return fail("Ask for cc, da or both.", 400);

  const settled = await Promise.allSettled(feeds.map((f) => portalAll(f.name, from, to)));
  const out = { ok: true, from, to, radius_km: radius, cc: [], da: [], counts: {}, errors: [] };
  settled.forEach((s, i) => {
    const f = feeds[i];
    if (s.status === "rejected") {
      out.errors.push(`${f.key}: ${String(s.reason?.message ?? s.reason)}`);
      return;
    }
    const rows = [];
    for (const a of s.value.apps) {
      const r = f.shape(a || {});
      if (!r.id || r.lat === null || r.lng === null || !hasStreet(r.address) || !f.keep(r) || r.cost < f.min) continue;
      const d = km(lat, lng, r.lat, r.lng);
      if (d > radius) continue;
      r.km = Math.round(d * 10) / 10;
      rows.push(r);
    }
    out[f.key] = rows;
    out.counts[f.key] = { fetched: s.value.apps.length, total: s.value.total, kept: rows.length, complete: s.value.complete };
  });
  if (out.errors.length === feeds.length) {
    console.error("prospect-feeds:", out.errors.join("; "));
    return json({ ok: false, error: "The NSW Planning Portal didn't respond. Try again later.", detail: out.errors }, 502);
  }
  return json(out);
});
