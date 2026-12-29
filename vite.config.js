import path from "node:path";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import {
  fetchYahooMetrics,
  fetchYahooChart,
  fetchPeerCompare,
  searchYahooSymbols,
} from "./api/_lib/yahoo.js";
import { loadLatestRun, parseScreenerParams, queryScreener } from "./api/_lib/screener.js";
import { handleOpinion } from "./api/_lib/opinion.js";
import { handleOutlook, handleSentiment } from "./api/_lib/street.js";

function mountShared(server, route, handler) {
  server.middlewares.use(route, (req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 502;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "no-store");
        res.end(JSON.stringify({ error: { message: err.message } }));
      }
    });
  });
}

function apiRoutes() {
  return {
    name: "api-routes",
    configureServer(server) {
      // GET /api/sentiment/:ticker — news + social chatter with AI TL;DR
      mountShared(server, "/api/sentiment", handleSentiment);

      // GET /api/chart/:ticker?range=1d — price history from Yahoo Finance
      server.middlewares.use("/api/chart", async (req, res) => {
        const [pathPart, queryPart] = (req.url || "/").split("?");
        const ticker = decodeURIComponent(pathPart.replace(/^\//, "")).trim();
        const range = new URLSearchParams(queryPart).get("range") || "1d";
        res.setHeader("Content-Type", "application/json");
        if (!ticker) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: "Missing ticker" } }));
          return;
        }
        try {
          const chart = await fetchYahooChart(ticker, range);
          res.end(JSON.stringify(chart));
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: { message: err.message } }));
        }
      });

      // GET /api/peers/:ticker?range=1mo — normalized performance vs industry peers + S&P 500
      server.middlewares.use("/api/peers", async (req, res) => {
        const [pathPart, queryPart] = (req.url || "/").split("?");
        const ticker = decodeURIComponent(pathPart.replace(/^\//, "")).trim();
        const range = new URLSearchParams(queryPart).get("range") || "1mo";
        res.setHeader("Content-Type", "application/json");
        if (!ticker) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: "Missing ticker" } }));
          return;
        }
        try {
          const data = await fetchPeerCompare(ticker, range);
          res.end(JSON.stringify(data));
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: { message: err.message } }));
        }
      });

      // GET /api/search/:query — resolve a company name or partial ticker to symbols
      server.middlewares.use("/api/search", async (req, res) => {
        const query = decodeURIComponent(
          (req.url || "/").split("?")[0].replace(/^\//, "")
        ).trim();
        res.setHeader("Content-Type", "application/json");
        if (!query) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: "Missing query" } }));
          return;
        }
        try {
          const results = await searchYahooSymbols(query);
          res.end(JSON.stringify(results));
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: { message: err.message } }));
        }
      });

      // GET /api/screener/meta — latest batch run metadata
      server.middlewares.use("/api/screener/meta", async (req, res) => {
        res.setHeader("Content-Type", "application/json");
        try {
          const snapshot = loadLatestRun();
          res.end(JSON.stringify({
            runId: snapshot.runId,
            asOf: snapshot.asOf,
            startedAt: snapshot.startedAt,
            finishedAt: snapshot.finishedAt,
            strategySet: snapshot.strategySet,
            tickersOk: snapshot.tickersOk,
            tickersFailed: snapshot.tickersFailed,
            rowCount: snapshot.rows?.length ?? 0,
          }));
        } catch (err) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: { message: err.message } }));
        }
      });

      // GET /api/screener — filtered screener rows from latest-run.json
      server.middlewares.use("/api/screener", async (req, res) => {
        if ((req.url || "").startsWith("/meta")) return;
        res.setHeader("Content-Type", "application/json");
        try {
          const params = parseScreenerParams(new URLSearchParams((req.url || "").split("?")[1] || ""));
          const snapshot = loadLatestRun();
          const result = queryScreener(snapshot, params);
          res.end(JSON.stringify(result));
        } catch (err) {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: { message: err.message } }));
        }
      });

      // GET /api/metrics/:ticker — live metrics from Yahoo Finance
      server.middlewares.use("/api/metrics", async (req, res) => {
        const ticker = decodeURIComponent(
          (req.url || "/").split("?")[0].replace(/^\//, "")
        ).trim();
        res.setHeader("Content-Type", "application/json");
        if (!ticker) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: "Missing ticker" } }));
          return;
        }
        try {
          const metrics = await fetchYahooMetrics(ticker);
          res.end(JSON.stringify(metrics));
        } catch (err) {
          res.statusCode = 502;
          res.end(JSON.stringify({ error: { message: err.message } }));
        }
      });

      // GET /api/outlook/:ticker — data-driven forward outlook for stock + sector
      mountShared(server, "/api/outlook", handleOutlook);

      // GET /api/opinion/:ticker?s=id1,id2 — AI opinion from server-built prompt
      mountShared(server, "/api/opinion", handleOpinion);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  if (env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    process.env.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY;
  }
  const siteUrl = (
    env.VITE_SITE_URL ||
    (env.VERCEL_URL ? `https://${env.VERCEL_URL}` : "http://localhost:5173")
  ).replace(/\/$/, "");

  return {
    plugins: [
      {
        name: "html-site-url",
        transformIndexHtml(html) {
          return html.replaceAll("%SITE_URL%", siteUrl);
        },
      },
      react(),
      tailwindcss(),
      apiRoutes(),
    ],
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
  };
});
