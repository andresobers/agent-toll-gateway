// Agent Toll Gateway — L402 / USDC micro-fee gate for agentic API access.
// Runtime: AWS Lambda, Node.js 22, ESM.
//
// Lightning (L402) lane: PARKED. No US-compatible self-serve provider found:
//   Alby needs your own Lightning node, Blink blocks US persons, ZBD is
//   invite-only, OpenNode is businesses-only. The OpenNode code path below
//   still works if you ever get a key — set OPENNODE_API_KEY and it lights up.
//   Required env (when used): OPENNODE_API_KEY
//   Optional env: OPENNODE_API_BASE (default https://api.opennode.com)
//
// USDC lane is REAL: serves a Solana Pay URL to USDC_ADDRESS and verifies the
// payment on-chain via public Solana RPC.
//   Required env: USDC_ADDRESS
//   Optional env: SOLANA_RPC (default https://api.mainnet-beta.solana.com)

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";

const __dirname = dirname(fileURLToPath(import.meta.url));

// Pricing matrix (USD per call). Override via PRICING_JSON env var.
const DEFAULT_PRICING = {
  "/v1/scrape": 0.003,
  "/v1/market-data": 0.005,
  "/v1/sports": 0.005,
};
const pricingUSD = (() => {
  try {
    return { ...DEFAULT_PRICING, ...JSON.parse(process.env.PRICING_JSON || "{}") };
  } catch {
    return DEFAULT_PRICING;
  }
})();
const DEFAULT_COST = 0.002;

// Token = base64url(payment_hash). Stateless: no DB needed.
const b64u = {
  encode: (s) => Buffer.from(s, "utf8").toString("base64url"),
  decode: (s) => Buffer.from(s, "base64url").toString("utf8"),
};

// ---------------------------------------------------------------------------
// Lightning via OpenNode (REST Charges API)
// ---------------------------------------------------------------------------
const OPENNODE_BASE = (process.env.OPENNODE_API_BASE || "https://api.opennode.com").replace(/\/+$/, "");
const OPENNODE_KEY = process.env.OPENNODE_API_KEY || "";
const opennodeLive = () => OPENNODE_KEY.length > 0;

async function opennodeCall(method, path, body) {
  const res = await fetch(OPENNODE_BASE + path, {
    method,
    headers: {
      Authorization: OPENNODE_KEY,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) {
    throw new Error(`OpenNode ${res.status}: ${data.message || "request failed"}`);
  }
  return data.data;
}

let cachedBtcUsd = 0;
let cachedAt = 0;
async function btcUsdPrice() {
  if (cachedBtcUsd && Date.now() - cachedAt < 10 * 60 * 1000) return cachedBtcUsd;
  try {
    const res = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd",
      { signal: AbortSignal.timeout(5000) }
    );
    const data = await res.json();
    if (data?.bitcoin?.usd) {
      cachedBtcUsd = data.bitcoin.usd;
      cachedAt = Date.now();
      return cachedBtcUsd;
    }
  } catch {
    // fall through to env fallback
  }
  return Number(process.env.BTC_USD_PRICE || 100000);
}

function usdToSats(usd, btcUsd) {
  return Math.max(1, Math.ceil((usd / btcUsd) * 1e8));
}

async function issueLightningChallenge(costUsd) {
  const price = await btcUsdPrice();
  const sats = usdToSats(costUsd, price);
  const charge = await opennodeCall("POST", "/v1/charges", {
    amount: sats,
    currency: "satoshis",
    description: `agent-toll-gateway toll $${costUsd}`,
  });
  const payreq = charge?.lightning_invoice?.payreq;
  if (!payreq || !charge?.id) {
    throw new Error("OpenNode did not return a usable invoice");
  }
  return {
    lightningInvoice: payreq,
    macaroon: b64u.encode(charge.id),
    amountSats: sats,
  };
}

// Client presents: Authorization: L402 [macaroon]:[preimage]
// macaroon = base64url(charge_id); we ask OpenNode whether it is paid.
async function verifyLightningPayment(macaroon, preimage) {
  if (!macaroon || !preimage) return false;
  let chargeId;
  try {
    chargeId = b64u.decode(macaroon);
  } catch {
    return false;
  }
  if (!chargeId) return false;
  try {
    const charge = await opennodeCall("GET", `/v1/charge/${chargeId}`);
    return charge?.status === "paid";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// USDC lane — REAL via Solana Pay + public RPC verification.
//   Required env: USDC_ADDRESS (Solana address receiving USDC)
//   Optional env: SOLANA_RPC   (default https://api.mainnet-beta.solana.com)
// Flow: 402 serves a solana: payment URL (amount + one-time reference key).
// Client pays with any Solana wallet, then retries with
//   Authorization: Bearer USDC-<txSignature>:<reference>
// Lambda verifies on-chain: tx finalized, USDC transfer >= amount to
// USDC_ADDRESS, and the reference key present (binds tx to this challenge).
// ---------------------------------------------------------------------------
const USDC_ADDRESS = process.env.USDC_ADDRESS || "";
const SOLANA_RPC = process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"; // USDC on Solana mainnet
const usdcLive = () => USDC_ADDRESS.length > 0;

const B58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(buf) {
  let num = 0n;
  for (const b of buf) num = (num << 8n) | BigInt(b);
  let out = "";
  while (num > 0n) {
    out = B58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const b of buf) {
    if (b === 0) out = "1" + out;
    else break;
  }
  return out || "1";
}

function newReference() {
  return base58Encode(randomBytes(32));
}

function usdcChallenge(costUsd, endpoint) {
  const reference = newReference();
  const params = new URLSearchParams({
    amount: String(costUsd),
    "spl-token": USDC_MINT,
    reference,
    label: "Agent Toll Gateway",
    message: `Toll for ${endpoint}`,
  });
  return {
    uri: `solana:${USDC_ADDRESS}?${params.toString()}`,
    reference,
  };
}

async function solanaRpc(method, params) {
  const res = await fetch(SOLANA_RPC, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Solana RPC ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`Solana RPC: ${data.error.message}`);
  return data.result;
}

async function verifyUsdcPayment(txSignature, reference, costUsd) {
  if (!txSignature || !reference || !usdcLive()) return false;
  let tx;
  try {
    tx = await solanaRpc("getTransaction", [
      txSignature,
      { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "finalized" },
    ]);
  } catch {
    return false;
  }
  if (!tx || !tx.meta || tx.meta.err) return false;

  // Reference key must be in the transaction (binds it to our challenge).
  const accountKeys = (tx.transaction?.message?.accountKeys || []).map((k) =>
    typeof k === "string" ? k : k.pubkey
  );
  if (!accountKeys.includes(reference)) return false;

  // USDC credited to our address must cover the toll (6 decimals).
  const expected = Math.ceil(costUsd * 1e6);
  const pre = tx.meta.preTokenBalances || [];
  const post = tx.meta.postTokenBalances || [];
  const bal = (list) =>
    list
      .filter((b) => b.mint === USDC_MINT && b.owner === USDC_ADDRESS)
      .reduce((sum, b) => sum + Number(b.uiTokenAmount?.amount || 0), 0);
  return post.length > 0 && bal(post) - bal(pre) >= expected;
}

// ---------------------------------------------------------------------------

const json = (statusCode, body, extraHeaders = {}) => ({
  statusCode,
  headers: {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    ...extraHeaders,
  },
  body: JSON.stringify(body),
});

let openApiDoc = null;
function getOpenApi() {
  if (!openApiDoc) {
    openApiDoc = readFileSync(join(__dirname, "openapi.json"), "utf8");
  }
  return openApiDoc;
}

export const handler = async (event) => {
  const rawPath = event.rawPath || "/";
  const endpoint = rawPath.replace(/\/+$/, "") || "/";
  // One structured log line per request — powers the usage monitor.
  const logReq = (status, extra = {}) =>
    console.log(JSON.stringify({ t: new Date().toISOString(), endpoint, status, ...extra }));

  // --- Free lanes: health + discovery schema -------------------------------
  if (endpoint === "/health") {
    logReq(200, { lane: "free" });
    return json(200, {
      status: "ok",
      service: "agent-toll-gateway",
      lightning_live: opennodeLive(),
      usdc_live: usdcLive(),
    });
  }
  if (endpoint === "/openapi.json" || endpoint === "/.well-known/ai-plugin.json") {
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
      body: getOpenApi(),
    };
  }

  const cost = pricingUSD[endpoint] ?? DEFAULT_COST;
  const authHeader =
    event.headers?.authorization || event.headers?.Authorization || "";

  // --- 402 challenge lane ---------------------------------------------------
  if (!authHeader) {
    const options = {};
    const headers = {};
    if (opennodeLive()) {
      try {
        const c = await issueLightningChallenge(cost);
        options.lightning_btc = {
          invoice: c.lightningInvoice,
          amount_sats: c.amountSats,
          auth_type: "L402",
          retry_with: `Authorization: L402 ${c.macaroon}:[preimage]`,
        };
        headers["WWW-Authenticate"] =
          `L402 macaroon="${c.macaroon}", invoice="${c.lightningInvoice}"`;
      } catch (err) {
        return json(502, { error: "Failed to mint Lightning invoice", detail: String(err.message || err) });
      }
    }
    if (usdcLive()) {
      const u = usdcChallenge(cost, endpoint);
      options.stablecoin_usdc = {
        payment_url: u.uri,
        auth_type: "Bearer-Tx",
        retry_with: `Authorization: Bearer USDC-[txSignature]:${u.reference}`,
      };
      headers["X-USDC-Payment-URI"] = u.uri;
    }
    if (Object.keys(options).length === 0) {
      logReq(503, { lane: "challenge" });
      return json(503, {
        error: "Toll gateway not configured",
        message: "Set OPENNODE_API_KEY and/or USDC_ADDRESS in the Lambda console, then retry.",
      });
    }
    logReq(402, { lane: "challenge", rails: Object.keys(options), cost_usd: cost });
    return json(
      402,
      {
        error: "Payment Required",
        message: `Endpoint ${endpoint} requires a micro-fee toll of $${cost}. Choose your payment rail, pay, then retry with the indicated Authorization header.`,
        options,
      },
      headers
    );
  }

  // --- Paid lane: validate the presented token ------------------------------
  if (authHeader.startsWith("L402 ")) {
    // Format: Authorization: L402 [macaroon]:[preimage]
    const parts = authHeader.substring(5).split(":");
    const ok = opennodeLive() && (await verifyLightningPayment(parts[0], parts[1]));
    logReq(ok ? 200 : 403, { lane: "paid", rail: "lightning", cost_usd: cost });
    if (!ok) return json(403, { error: "Unpaid or invalid Lightning payment." });
  } else if (authHeader.startsWith("Bearer USDC-")) {
    // Format: Authorization: Bearer USDC-[txSignature]:[reference]
    const rest = authHeader.substring("Bearer USDC-".length);
    const idx = rest.lastIndexOf(":");
    const ok =
      usdcLive() &&
      (await verifyUsdcPayment(rest.slice(0, idx), rest.slice(idx + 1), cost));
    logReq(ok ? 200 : 403, { lane: "paid", rail: "usdc", cost_usd: cost });
    if (!ok) return json(403, { error: "Unpaid or invalid USDC transaction." });
  } else {
    logReq(400, { lane: "paid" });
    return json(400, {
      error: "Malformed token. Use 'Authorization: L402 [macaroon]:[preimage]' or 'Authorization: Bearer USDC-[txSignature]:[reference]'.",
    });
  }

  // --- Premium payload (paid lane): real data engines -------------------------
  const params = event.queryStringParameters || {};
  try {
    const data = await serveData(endpoint, params);
    return json(200, {
      status: "success",
      endpoint,
      charge_processed_usd: cost,
      data,
    });
  } catch (err) {
    logReq(502, { lane: "paid", detail: String(err.message || err).slice(0, 120) });
    return json(502, { error: "Data engine failed", detail: String(err.message || err).slice(0, 300) });
  }
};

// ---------------------------------------------------------------------------
// Data engines — what the toll actually buys.
// ---------------------------------------------------------------------------
async function serveData(endpoint, params) {
  if (endpoint === "/v1/scrape") return scrapeEngine(params);
  if (endpoint === "/v1/market-data") return marketEngine(params);
  if (endpoint === "/v1/sports") return sportsEngine(params);
  throw new Error(`No data engine for ${endpoint}`);
}

async function fetchText(url, opts = {}) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(opts.timeoutMs || 10000),
    headers: { "User-Agent": "AgentTollGateway/1.0 (+automated-research-bot)", ...(opts.headers || {}) },
  });
  if (!res.ok) throw new Error(`Upstream ${res.status} for ${url}`);
  const text = await res.text();
  if (text.length > (opts.maxBytes || 600000)) throw new Error("Upstream response too large");
  return text;
}

// --- /v1/scrape?url=https://... --------------------------------------------
function htmlToText(html) {
  const title = (html.match(/<title[^>]*>([\s\S]{0,300})<\/title>/i) || [])[1] || "";
  const desc =
    (html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{0,500})/i) || [])[1] || "";
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 50000);
  return {
    title: title.replace(/\s+/g, " ").trim().slice(0, 300),
    description: desc.replace(/\s+/g, " ").trim(),
    text,
    chars: text.length,
    truncated: text.length >= 50000,
  };
}

async function scrapeEngine(params) {
  const url = (params.url || "").trim();
  if (!url) throw new Error("Missing required query param: url");
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid url");
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error("Only http(s) URLs allowed");
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" || host.endsWith(".localhost") ||
    host === "169.254.169.254" ||
    /^127\./.test(host) || host === "::1" || host === "[::1]"
  ) {
    throw new Error("Blocked host");
  }
  const html = await fetchText(url);
  return { url: parsed.toString(), ...htmlToText(html) };
}

// --- /v1/market-data?symbol=AAPL  or  ?coin=bitcoin --------------------------
async function marketEngine(params) {
  const symbol = (params.symbol || "").toUpperCase().replace(/[^A-Z.]/g, "").slice(0, 12);
  const coin = (params.coin || "").toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 40);
  if (!symbol && !coin) throw new Error("Provide ?symbol=AAPL (stocks) or ?coin=bitcoin (crypto)");
  const out = {};
  if (symbol) {
    // Yahoo Finance chart API (no key). Needs a browser-ish User-Agent.
    const y = await fetchText(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`,
      { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" } }
    ).then(JSON.parse);
    const meta = y?.chart?.result?.[0]?.meta;
    if (!meta?.regularMarketPrice) throw new Error(`No data for symbol ${symbol}`);
    const quote = y.chart.result[0].indicators?.quote?.[0] || {};
    const closes = (quote.close || []).filter((c) => c != null);
    out.stock = {
      symbol: meta.symbol, exchange: meta.exchangeName, currency: meta.currency,
      price: meta.regularMarketPrice,
      previous_close: meta.chartPreviousClose ?? null,
      change_pct: meta.regularMarketChangePercent ?? null,
      day_high: meta.regularMarketDayHigh ?? null,
      day_low: meta.regularMarketDayLow ?? null,
      last_5_closes: closes.slice(-5),
      market_time: meta.regularMarketTime
        ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
      source: "yahoo",
    };
  }
  if (coin) {
    const data = await fetchText(
      `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(coin)}&vs_currencies=usd&include_24hr_change=true`
    ).then(JSON.parse);
    const c = data[coin];
    if (!c?.usd) throw new Error(`No data for coin ${coin}`);
    out.crypto = {
      coin, price_usd: c.usd,
      change_24h_pct: c.usd_24h_change ?? null,
      source: "coingecko",
    };
  }
  return out;
}

// --- /v1/sports?league=nfl ---------------------------------------------------
// Scores/schedules via ESPN (free, no key). Betting odds merge in when
// ODDS_API_KEY is set (the-odds-api.com free tier: 500 req/month).
const ESPN_LEAGUES = {
  nfl: ["football", "nfl"], nba: ["basketball", "nba"],
  mlb: ["baseball", "mlb"], nhl: ["hockey", "nhl"],
};
const ODDS_SPORTS = {
  nfl: "americanfootball_nfl", nba: "basketball_nba",
  mlb: "baseball_mlb", nhl: "icehockey_nhl",
};
const ODDS_KEY = process.env.ODDS_API_KEY || "";

async function sportsEngine(params) {
  const league = (params.league || "nfl").toLowerCase();
  const espn = ESPN_LEAGUES[league];
  if (!espn) throw new Error(`Unknown league '${league}'. Try: ${Object.keys(ESPN_LEAGUES).join(", ")}`);
  const [sport, lg] = espn;

  const scoreboardP = fetchText(
    `https://site.api.espn.com/apis/site/v2/sports/${sport}/${lg}/scoreboard`,
    { headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" } }
  ).then(JSON.parse);

  let oddsP = null;
  if (ODDS_KEY && ODDS_SPORTS[league]) {
    oddsP = fetchText(
      `https://api.the-odds-api.com/v4/sports/${ODDS_SPORTS[league]}/odds/?apiKey=${ODDS_KEY}&regions=us&markets=h2h&oddsFormat=american`
    ).then(JSON.parse).catch(() => null);
  }

  const [sb, odds] = await Promise.all([scoreboardP, oddsP || Promise.resolve(null)]);

  const games = (sb.events || []).map((e) => {
    const comp = e.competitions?.[0] || {};
    const teams = (comp.competitors || []).map((c) => ({
      team: c.team?.displayName, abbr: c.team?.abbreviation,
      score: c.score, winner: !!c.winner, home: c.homeAway === "home",
    }));
    return {
      id: e.id, date: e.date, name: e.name,
      status: comp.status?.type?.shortDetail || e.status?.type?.shortDetail,
      state: comp.status?.type?.state,
      teams,
    };
  });

  // Merge moneyline odds by team name match.
  const oddsByTeam = {};
  if (Array.isArray(odds)) {
    for (const g of odds) {
      for (const bk of g.bookmakers || []) {
        for (const m of bk.markets || []) {
          if (m.key !== "h2h") continue;
          for (const o of m.outcomes || []) {
            if (!(o.name in oddsByTeam)) oddsByTeam[o.name] = { bookmaker: bk.title, price: o.price };
          }
        }
      }
    }
  }
  if (Object.keys(oddsByTeam).length) {
    for (const game of games) {
      for (const t of game.teams) {
        const key = Object.keys(oddsByTeam).find(
          (k) => k.toLowerCase() === (t.team || "").toLowerCase()
        );
        if (key) t.moneyline = oddsByTeam[key];
      }
    }
  }

  return {
    league, sport,
    week: sb.week?.number ?? null, season: sb.season?.year ?? null,
    games,
    odds_live: Object.keys(oddsByTeam).length > 0,
    odds_note: ODDS_KEY ? null : "Set ODDS_API_KEY (the-odds-api.com free tier) to include moneyline odds.",
  };
}
