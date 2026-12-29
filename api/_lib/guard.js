const TICKER_RE = /^[A-Z0-9.\-^=&]{1,20}$/;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 256;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_CALLS = 60;
const RATE_MAX_IPS = 2048;
const INFLIGHT_MAX = 256;

const cache = new Map();
const inflight = new Map();
const rate = new Map();

export const CACHE_OK = "public, s-maxage=900";
export const CACHE_NONE = "no-store";

export function sendJson(res, status, body, cacheControl = CACHE_NONE) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", cacheControl);
  res.end(JSON.stringify(body));
}

export function requireGet(req, res) {
  if (req.method === "GET") return true;
  res.setHeader("Allow", "GET");
  sendJson(res, 405, { error: { message: "Method not allowed" } });
  return false;
}

function requestUrl(req) {
  return new URL(req.url || "/", "http://localhost");
}

export function readTickerParam(req) {
  if (req.query?.ticker != null && String(req.query.ticker).trim()) {
    try {
      return decodeURIComponent(String(req.query.ticker)).trim();
    } catch {
      return String(req.query.ticker).trim();
    }
  }
  const parts = requestUrl(req).pathname.split("/").filter(Boolean);
  const last = parts[parts.length - 1] || "";
  try {
    return decodeURIComponent(last).trim();
  } catch {
    return last.trim();
  }
}

export function readQueryParam(req, name) {
  if (req.query && req.query[name] != null) {
    const value = req.query[name];
    return Array.isArray(value) ? String(value[0] ?? "") : String(value);
  }
  return requestUrl(req).searchParams.get(name) || "";
}

export function normalizeTicker(raw) {
  const ticker = String(raw || "").trim().toUpperCase();
  if (!TICKER_RE.test(ticker)) return null;
  return ticker;
}

function expandIpv6(ip) {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const full = halves.length === 2
    ? [...head, ...Array(missing).fill("0"), ...tail]
    : head;
  if (full.length !== 8) return null;
  return full.map((part) => part.padStart(4, "0").toLowerCase());
}

export function clientIpKey(req) {
  const header = req.headers?.["x-real-ip"];
  const rawHeader = Array.isArray(header) ? header[0] : header;
  let ip = String(rawHeader || req.socket?.remoteAddress || "unknown").trim();
  ip = ip.replace(/^\[|\]$/g, "").split("%")[0];

  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;

  if (ip.includes(":")) {
    if (ip.includes(".")) {
      const lastColon = ip.lastIndexOf(":");
      const tail = ip.slice(lastColon + 1);
      if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) {
        ip = `${ip.slice(0, lastColon)}:${tail.split(".").map((n, i, arr) => {
          if (i % 2 === 1) return null;
          const hi = Number(arr[i]);
          const lo = Number(arr[i + 1]);
          return ((hi << 8) | lo).toString(16);
        }).filter(Boolean).join(":")}`;
      }
    }
    const parts = expandIpv6(ip);
    if (parts) return `${parts.slice(0, 4).join(":")}::/64`;
  }

  return ip || "unknown";
}

function pruneRate(now) {
  const cutoff = now - RATE_WINDOW_MS;
  for (const [ip, times] of rate) {
    const next = times.filter((t) => t > cutoff);
    if (next.length === 0) rate.delete(ip);
    else rate.set(ip, next);
  }
}

export function hasAiBudget(ip) {
  const now = Date.now();
  pruneRate(now);
  const times = (rate.get(ip) || []).filter((t) => t > now - RATE_WINDOW_MS);
  return times.length < RATE_MAX_CALLS;
}

export function takeAiSlot(ip) {
  const now = Date.now();
  pruneRate(now);
  const times = (rate.get(ip) || []).filter((t) => t > now - RATE_WINDOW_MS);
  if (times.length >= RATE_MAX_CALLS) {
    rate.set(ip, times);
    return false;
  }
  times.push(now);
  rate.delete(ip);
  rate.set(ip, times);
  while (rate.size > RATE_MAX_IPS) {
    const oldest = rate.keys().next().value;
    rate.delete(oldest);
  }
  return true;
}

export function cacheGet(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expires <= Date.now()) {
    cache.delete(key);
    return null;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.payload;
}

export function cacheSet(key, payload) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, { expires: Date.now() + CACHE_TTL_MS, payload });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    cache.delete(oldest);
  }
}

export function inflightGet(key) {
  return inflight.get(key) || null;
}

export function inflightSet(key, promise) {
  inflight.set(key, promise);
  promise.finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  while (inflight.size > INFLIGHT_MAX) {
    const oldest = inflight.keys().next().value;
    if (oldest === key) break;
    inflight.delete(oldest);
  }
  return promise;
}
