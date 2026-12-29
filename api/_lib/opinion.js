import { evaluateStrategies } from "../../lib/analyze.js";
import { KIND_META } from "../../lib/scoring.js";
import { STRATEGIES } from "../../lib/strategies.js";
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
  readQueryParam,
  readTickerParam,
  requireGet,
  sendJson,
  takeAiSlot,
} from "./guard.js";
import { fetchYahooMetrics } from "./yahoo.js";

const VALID_IDS = new Set(STRATEGIES.map((s) => s.id));

function parseOpinionResponse(text) {
  const empty = { price_context: "", strategy_read: "", key_caveat: "" };
  const trimmed = text.trim();
  if (!trimmed) return empty;

  try {
    const parsed = JSON.parse(trimmed.replace(/^```(?:json)?\s*|\s*```$/g, ""));
    const pick = (key) => (typeof parsed[key] === "string" ? parsed[key].trim() : "");
    const sections = {
      price_context: pick("price_context"),
      strategy_read: pick("strategy_read"),
      key_caveat: pick("key_caveat"),
    };
    if (sections.price_context || sections.strategy_read || sections.key_caveat) {
      return sections;
    }
  } catch {
    // fall through to plain-text fallback
  }

  const paragraphs = trimmed.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (paragraphs.length >= 3) {
    return {
      price_context: paragraphs[0],
      strategy_read: paragraphs[1],
      key_caveat: paragraphs.slice(2).join(" "),
    };
  }
  if (paragraphs.length === 2) {
    return { price_context: paragraphs[0], strategy_read: paragraphs[1], key_caveat: "" };
  }

  return { price_context: "", strategy_read: trimmed, key_caveat: "" };
}

function hasOpinionText(opinion) {
  return Boolean(opinion?.price_context || opinion?.strategy_read || opinion?.key_caveat);
}

function buildOpinionPrompt(ticker, d, results) {
  const lines = results
    .filter((r) => r.result.kind !== "na")
    .map((r) => `- ${r.strat.name}: ${KIND_META[r.result.kind].label} (${r.result.detail})`)
    .join("\n");
  return `You are a neutral, careful equity analysis writer. Below are current metrics and rule-of-thumb valuation verdicts for ${d.company_name || ticker} (${ticker}), price ${d.currency || "USD"} ${d.price}${d.as_of ? ` as of ${d.as_of}` : ""}, market cap ${d.market_cap || "n/a"}, sector ${d.sector || "n/a"}.

Verdicts from the screening strategies:
${lines}

Respond with ONLY a JSON object (no markdown fences, no prose outside the JSON) with three keys:
- "price_context": 1-2 sentences on where the price stands relative to the 52-week range (${d.week52_low}-${d.week52_high}) and the analyst target (${d.analyst_target}).
- "strategy_read": 1-2 sentences on the overall balance of strategy verdicts and the strongest signals for and against undervaluation.
- "key_caveat": 1 sentence on the most important value-trap risk or caveat given these specific numbers.

Be balanced and factual. Do NOT tell the reader to buy or sell and do not use phrases like "you should". Plain text inside each JSON value only.`;
}

async function writeOpinion(apiKey, prompt) {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 350,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!response.ok) return null;
  const data = await response.json();
  const text = (data.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
  const opinion = parseOpinionResponse(text);
  return hasOpinionText(opinion) ? opinion : null;
}

function resolveStrategyIds(raw) {
  const requested = String(raw || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  return STRATEGIES.filter((s) => requested.includes(s.id) && VALID_IDS.has(s.id)).map((s) => s.id);
}

async function computeOpinion(ticker, strategyIds) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const data = await fetchYahooMetrics(ticker);
  const { results } = evaluateStrategies(data, strategyIds);
  const prompt = buildOpinionPrompt(ticker, data, results);
  const opinion = await writeOpinion(apiKey, prompt);
  if (!opinion) {
    return {
      status: 502,
      cacheControl: CACHE_NONE,
      body: { error: { message: "Opinion request failed" } },
      cacheable: false,
    };
  }
  return { status: 200, cacheControl: CACHE_OK, body: opinion, cacheable: true };
}

export async function handleOpinion(req, res) {
  if (!requireGet(req, res)) return;

  const ticker = normalizeTicker(readTickerParam(req));
  if (!ticker) {
    sendJson(res, 400, { error: { message: "Invalid ticker" } });
    return;
  }

  const strategyIds = resolveStrategyIds(readQueryParam(req, "s"));
  if (strategyIds.length === 0) {
    sendJson(res, 400, { error: { message: "No valid strategies" } });
    return;
  }

  const cacheKey = `opinion:${ticker}:${strategyIds.join(",")}`;
  const cached = cacheGet(cacheKey);
  if (cached) {
    sendJson(res, 200, cached, CACHE_OK);
    return;
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    sendJson(res, 503, { error: { message: "ANTHROPIC_API_KEY is not configured." } });
    return;
  }

  const ip = clientIpKey(req);
  if (!hasAiBudget(ip)) {
    sendJson(res, 429, { error: { message: "Too many AI requests" } });
    return;
  }

  const pending = inflightGet(cacheKey);
  if (pending) {
    const shared = await pending;
    sendJson(res, shared.status, shared.body, shared.cacheControl);
    return;
  }

  if (!takeAiSlot(ip)) {
    sendJson(res, 429, { error: { message: "Too many AI requests" } });
    return;
  }

  const work = computeOpinion(ticker, strategyIds)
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
