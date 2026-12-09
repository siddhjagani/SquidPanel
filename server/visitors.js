// Visitor log: one JSON line per request with the real client IP (via Cloudflare),
// browser details, Cloudflare's edge/location headers and a cached IP lookup
// (ISP, ASN, city, mobile/proxy/hosting flags). Admins read it at /api/system/visitors.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { DATA_DIR } = require('./store');
const { clientIp } = require('./auth');

const LOG_FILE = path.join(DATA_DIR, 'visitors.log');
const MAX_BYTES = 20 * 1024 * 1024; // rotate to visitors.log.1 past this size
const GEO_ENABLED = process.env.SQUIDPANEL_GEO !== 'off';
const GEO_TTL = 24 * 3600000;
const GEO_FIELDS = 'status,message,continent,country,countryCode,regionName,city,district,zip,lat,lon,timezone,isp,org,as,asname,reverse,mobile,proxy,hosting';
const SKIP = /^\/(assets\/|favicon|robots\.txt|manifest)|\.(js|css|map|png|jpe?g|svg|ico|woff2?|webp)$/i;

const geoCache = new Map(); // ip -> {at, data}
const pending = new Map();  // ip -> Promise
let geoBlockedUntil = 0;

function isPublicIp(ip) {
  if (!net.isIP(ip)) return false;
  if (net.isIPv4(ip)) return !/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);
  return !/^(::1?$|f[cd]|fe[89ab])/i.test(ip);
}

// ip-api.com free tier: 45 lookups/min. Results are cached for a day per IP.
async function lookup(ip) {
  if (!GEO_ENABLED || !isPublicIp(ip)) return null;
  const hit = geoCache.get(ip);
  if (hit && Date.now() - hit.at < GEO_TTL) return hit.data;
  if (pending.has(ip)) return pending.get(ip);
  if (Date.now() < geoBlockedUntil) return null;
  const p = (async () => {
    try {
      const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=${GEO_FIELDS}`, { signal: AbortSignal.timeout(5000) });
      if (res.headers.get('x-rl') === '0') geoBlockedUntil = Date.now() + (parseInt(res.headers.get('x-ttl'), 10) || 60) * 1000;
      if (!res.ok) return null;
      const j = await res.json();
      if (j.status !== 'success') return null;
      delete j.status;
      delete j.message;
      geoCache.set(ip, { at: Date.now(), data: j });
      if (geoCache.size > 5000) geoCache.delete(geoCache.keys().next().value);
      return j;
    } catch {
      return null;
    } finally {
      pending.delete(ip);
    }
  })();
  pending.set(ip, p);
  return p;
}

// Location/edge data Cloudflare attaches. City/region/lat/lon need the
// "Add visitor location headers" managed transform enabled on the zone.
function cloudflare(req) {
  const h = req.headers;
  const ray = h['cf-ray'] ? String(h['cf-ray']) : '';
  const out = {
    ray: ray || undefined,
    colo: ray.includes('-') ? ray.split('-').pop() : undefined,
    country: h['cf-ipcountry'],
    continent: h['cf-ipcontinent'],
    city: h['cf-ipcity'],
    region: h['cf-region'],
    regionCode: h['cf-region-code'],
    postal: h['cf-postal-code'],
    lat: h['cf-iplatitude'],
    lon: h['cf-iplongitude'],
    timezone: h['cf-timezone'],
    metro: h['cf-metro-code'],
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return Object.keys(out).length ? out : undefined;
}

function client(req) {
  const h = req.headers;
  const out = {
    agent: String(h['user-agent'] || '').slice(0, 300) || undefined,
    platform: h['sec-ch-ua-platform'],
    mobile: h['sec-ch-ua-mobile'] === '?1' ? true : h['sec-ch-ua-mobile'] === '?0' ? false : undefined,
    brands: h['sec-ch-ua'] ? String(h['sec-ch-ua']).slice(0, 200) : undefined,
    language: h['accept-language'] ? String(h['accept-language']).slice(0, 100) : undefined,
    referer: h.referer ? String(h.referer).slice(0, 300) : undefined,
    dnt: h.dnt === '1' || undefined,
  };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

function append(entry) {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > MAX_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + '.1');
  } catch {}
  fs.appendFile(LOG_FILE, JSON.stringify(entry) + '\n', () => {});
}

async function record(req, extra) {
  const ip = clientIp(req);
  const entry = {
    ts: Date.now(),
    ip,
    tunneled: !!req.headers['cf-connecting-ip'],
    ...extra,
    ...client(req),
    cf: cloudflare(req),
  };
  const first = GEO_ENABLED && isPublicIp(ip) && !geoCache.has(ip);
  entry.geo = (await lookup(ip)) || undefined;
  append(entry);
  if (first && entry.geo) {
    const g = entry.geo;
    console.log(`[visitor] new ${ip} — ${[g.city, g.regionName, g.countryCode].filter(Boolean).join(', ')} · ${g.isp} (${g.as})${g.mobile ? ' · mobile' : ''}${g.proxy ? ' · PROXY/VPN' : ''}${g.hosting ? ' · HOSTING' : ''}`);
  }
}

// Express middleware: logs once the response finishes so status, timing and the
// signed-in user (set later by auth.authenticate) are known.
function middleware(req, res, next) {
  if (SKIP.test(req.path)) return next();
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    record(req, {
      method: req.method,
      path: req.originalUrl.slice(0, 300),
      status: res.statusCode,
      ms: Number(process.hrtime.bigint() - start) / 1e6 | 0,
      user: req.user ? req.user.username : undefined,
    }).catch(() => {});
  });
  next();
}

// For WebSocket upgrades, which bypass Express.
function upgrade(req, outcome, user) {
  record(req, { method: 'WS', path: String(req.url || '').slice(0, 300), status: outcome, user }).catch(() => {});
}

// Most recent entries (newest first) plus a per-IP summary.
function read({ limit = 500, ip, user } = {}) {
  const lines = [];
  for (const f of [LOG_FILE + '.1', LOG_FILE]) {
    try { lines.push(...fs.readFileSync(f, 'utf8').split('\n')); } catch {}
  }
  const entries = [];
  const byIp = new Map();
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (ip && e.ip !== ip) continue;
    if (user && e.user !== user) continue;
    if (entries.length < limit) entries.push(e);
    let s = byIp.get(e.ip);
    if (!s) byIp.set(e.ip, s = { ip: e.ip, hits: 0, firstSeen: e.ts, lastSeen: e.ts, users: new Set(), agents: new Set(), geo: e.geo, cf: e.cf });
    s.hits++;
    s.firstSeen = e.ts;
    if (e.user) s.users.add(e.user);
    if (e.agent && s.agents.size < 10) s.agents.add(e.agent);
    if (!s.geo && e.geo) s.geo = e.geo;
  }
  const ips = [...byIp.values()].map(s => ({ ...s, users: [...s.users], agents: [...s.agents] }));
  return { entries, ips };
}

module.exports = { middleware, upgrade, read, lookup, LOG_FILE };
