import {
  CACHE_NONE,
  CACHE_OK,
  cacheGet,
  cacheSet,
  clientIpKey,
  hasAiBudget,
  inflightGet,
  inflightSet,
  normalizeTicker,
  readTickerParam,
  requireGet,
  sendJson,
  takeAiSlot,
} from "./guard.js";
import {
  fetchOutlookData,
  fetchStreetData,
  writeOutlookNarrative,
  writeSentimentSummary,
} from "./yahoo.js";

function sentimentPayload(data, summary, apiKey) {
  return {
    tldrSections: summary.tldrSections,
    tldrAvailable: Boolean(apiKey),
    news: data.news.slice(0, 5).map(({ title, publisher, link, time }, i) => ({
      title, publisher, link, time,
      sentiment: summary.headlineSentiments[i] || null,
    })),
    stocktwits: data.stocktwits
      ? { total: data.stocktwits.total, bullish: data.stocktwits.bullish, bearish: data.stocktwits.bearish }
      : null,
  };
}

async function computeSentiment(ticker, ip) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const data = await fetchStreetData(ticker);
  const empty = { tldrSections: null, headlineSentiments: [] };
  const wantsAi = Boolean(apiKey) && (data.news.length > 0 || data.stocktwits);

  if (!wantsAi) {
    return {
      status: 200,
      cacheControl: CACHE_OK,
      body: sentimentPayload(data, empty, apiKey),
      cacheable: true,
    };
  }

  if (!takeAiSlot(ip)) {
    return {
      status: 200,
      cacheControl: CACHE_NONE,
      body: sentimentPayload(data, empty, apiKey),
      cacheable: false,
    };
  }

  const summary = await writeSentimentSummary(apiKey, ticker, data)
    .catch(() => empty);
  const aiOk = Boolean(summary.tldrSections);
  return {
    status: 200,
    cacheControl: aiOk ? CACHE_OK : CACHE_NONE,
    body: sentimentPayload(data, summary, apiKey),
    cacheable: aiOk,
  };
}

async function computeOutlook(ticker, ip) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const { metrics, outlook, payload } = await fetchOutlookData(ticker);
  const emptyNarrative = { ticker: "", industry: "" };
  const base = {
    ...payload,
    outlookAvailable: Boolean(apiKey),
    narrative: emptyNarrative,
  };

  if (!apiKey) {
    return { status: 200, cacheControl: CACHE_OK, body: base, cacheable: true };
  }

  if (!takeAiSlot(ip)) {
    return {
      status: 200,
      cacheControl: CACHE_NONE,
      body: base,
      cacheable: false,
    };
  }

  const narrative = await writeOutlookNarrative(apiKey, ticker, metrics, outlook)
    .catch(() => emptyNarrative);
  const aiOk = Boolean(narrative.ticker || narrative.industry);
  return {
    status: 200,
    cacheControl: aiOk ? CACHE_OK : CACHE_NONE,
    body: { ...base, narrative },
    cacheable: aiOk,
  };
}

async function handleCachedStreet(req, res, cachePrefix, compute) {
  if (!requireGet(req, res)) return;

  const ticker = normalizeTicker(readTickerParam(req));
  if (!ticker) {
    sendJson(res, 400, { error: { message: "Invalid ticker" } });
    return;
  }

  const cacheKey = `${cachePrefix}:${ticker}`;
  const cached = cacheGet(cacheKey);
  if (cached) {
    sendJson(res, 200, cached, CACHE_OK);
    return;
  }

  const ip = clientIpKey(req);
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (apiKey && !hasAiBudget(ip)) {
    const limited = await compute(ticker, ip).catch((err) => ({
      status: 502,
      cacheControl: CACHE_NONE,
      body: { error: { message: err.message } },
      cacheable: false,
    }));
    sendJson(res, limited.status, limited.body, limited.cacheControl);
    return;
  }

  const pending = inflightGet(cacheKey);
  if (pending) {
    const shared = await pending;
    sendJson(res, shared.status, shared.body, shared.cacheControl);
    return;
  }

  const work = compute(ticker, ip)
    .catch((err) => ({
      status: 502,
      cacheControl: CACHE_NONE,
      body: { error: { message: err.message } },
      cacheable: false,
    }))
    .then((result) => {
      if (result.cacheable) cacheSet(cacheKey, result.body);
      return result;
    });

  inflightSet(cacheKey, work);
  const result = await work;
  sendJson(res, result.status, result.body, result.cacheControl);
}

export async function handleSentiment(req, res) {
  return handleCachedStreet(req, res, "sentiment", computeSentiment);
}

export async function handleOutlook(req, res) {
  return handleCachedStreet(req, res, "outlook", computeOutlook);
}
