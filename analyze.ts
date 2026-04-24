// Reverse-engineered Elfomo AMM pricing — validation and plots (pure TypeScript).
//
// Formula (WooFi v2 style, discovered in Elfomo):
//
//   quote -> base (user sells quote, gets base):
//     gamma       = quoteAmount * coeff / quoteDec
//     baseAmount  = (quoteAmount * baseDec * priceDec / price)
//                   * (1e18 - gamma - spread) / 1e18 / quoteDec
//
//   base  -> quote (user sells base, gets quote):
//     gamma       = baseAmount * price * coeff / priceDec / baseDec
//     quoteAmount = (baseAmount * price * quoteDec / priceDec)
//                   * (1e18 - gamma - spread) / 1e18 / baseDec
//
// State is read live from WooracleV2_2 (0x2A3755...), storage slot
//   keccak256(abi.encode(baseToken, uint256(1)))
// and packed as:
//   [  0..127] price   (uint128, 1e8 scale)
//   [128..191] coeff   (uint64,  1e18 scale)
//   [192..255] spread  (uint64,  1e18 scale)

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as vl from "vega-lite";
import * as vega from "vega";
import { Resvg } from "@resvg/resvg-js";

const ROOT = dirname(fileURLToPath(import.meta.url));

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913".toLowerCase();
const WETH = "0x4200000000000000000000000000000000000006".toLowerCase();

const BASE_DEC = 10n ** 18n;
const QUOTE_DEC = 10n ** 6n;
const PRICE_DEC = 10n ** 8n;
const SCALE18 = 10n ** 18n;

// ---------- Solidity-matching WooFi math (bigint) ----------

function woofiQuoteToBase(q: bigint, price: bigint, coeff: bigint, spread: bigint): bigint {
  const gamma = (q * coeff) / QUOTE_DEC;
  const factor = SCALE18 - gamma - spread;
  return (((q * BASE_DEC * PRICE_DEC) / price) * factor) / SCALE18 / QUOTE_DEC;
}

function woofiBaseToQuote(b: bigint, price: bigint, coeff: bigint, spread: bigint): bigint {
  const gamma = (b * price * coeff) / PRICE_DEC / BASE_DEC;
  const factor = SCALE18 - gamma - spread;
  return (((b * price * QUOTE_DEC) / PRICE_DEC) * factor) / SCALE18 / BASE_DEC;
}

// ---------- stats ----------

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return NaN;
  const pos = q * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function describe(label: string, xs: number[]): string {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const variance = s.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(n - 1, 1);
  const std = Math.sqrt(variance);
  const fmt = (x: number) => x.toFixed(4);
  return [
    `${label}`,
    `  count  ${n}`,
    `  mean   ${fmt(mean)}`,
    `  std    ${fmt(std)}`,
    `  min    ${fmt(s[0]!)}`,
    `  25%    ${fmt(quantile(s, 0.25))}`,
    `  50%    ${fmt(quantile(s, 0.5))}`,
    `  75%    ${fmt(quantile(s, 0.75))}`,
    `  max    ${fmt(s[n - 1]!)}`,
  ].join("\n");
}

// ---------- merge_asof nearest ----------

function mergeAsofNearest<L extends { ts: number }, R extends { ts: number }>(
  left: L[],
  right: R[],
  tolMs: number
): Array<L & { right: R | undefined }> {
  const ls = [...left].sort((a, b) => a.ts - b.ts);
  const rs = [...right].sort((a, b) => a.ts - b.ts);
  const out: Array<L & { right: R | undefined }> = [];
  let j = 0;
  for (const l of ls) {
    while (j + 1 < rs.length && Math.abs(rs[j + 1]!.ts - l.ts) <= Math.abs(rs[j]!.ts - l.ts)) j++;
    const cand = rs[j];
    out.push({ ...l, right: cand && Math.abs(cand.ts - l.ts) <= tolMs ? cand : undefined });
  }
  return out;
}

// ---------- CSV ----------

function toCSV(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return "";
  const cols = Object.keys(rows[0]!);
  const esc = (v: unknown): string => {
    if (v === null || v === undefined) return "";
    const s = typeof v === "bigint" ? v.toString() : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => esc(r[c])).join(","))].join("\n");
}

// ---------- Vega-Lite → PNG ----------

async function renderVegaLiteToPng(spec: any, outPath: string): Promise<void> {
  const vgSpec = vl.compile(spec as any).spec;
  const runtime = vega.parse(vgSpec);
  const view = new vega.View(runtime, { renderer: "none" }).initialize();
  const svg = await view.toSVG();
  const png = new Resvg(svg, { fitTo: { mode: "width", value: 1600 } }).render().asPng();
  writeFileSync(outPath, png);
  console.log(`wrote ${outPath}`);
}

// ---------- types for input JSON ----------

interface SwapRow {
  block: number;
  ts: number;
  txHash: string;
  fromToken: string;
  toToken: string;
  fromAmount: string;
  toAmount: string;
  partnerId: string;
  price: string;
  coeff: string;
  spread: string;
  oracleTs: string;
}

type Kline = [
  number, // open ms
  string, // open
  string, // high
  string, // low
  string, // close
  string, // vol
  number, // close ms
  ...unknown[],
];

// ---------- main ----------

async function main(): Promise<void> {
  const swaps: SwapRow[] = JSON.parse(readFileSync(resolve(ROOT, "swaps.json"), "utf8"));
  const klinesRaw: Kline[] = JSON.parse(readFileSync(resolve(ROOT, "binance_klines.json"), "utf8"));

  // Enrich swaps.
  type Enriched = {
    tsMs: number;
    block: number;
    txHash: string;
    direction: "USDC→WETH" | "WETH→USDC";
    sellQuote: boolean;
    fromAmount: bigint;
    toAmount: bigint;
    expected: bigint;
    deviation_bps: number;
    oracle_px: number;
    realized_px: number;
    spread_bps: number;
    coeff: number;
  };

  const rows: Enriched[] = [];
  for (const r of swaps) {
    const from = r.fromToken.toLowerCase();
    const to = r.toToken.toLowerCase();
    const isSellQuote = from === USDC && to === WETH;
    const isSellBase = from === WETH && to === USDC;
    if (!isSellQuote && !isSellBase) continue;

    const price = BigInt(r.price);
    if (price === 0n) continue;
    const coeff = BigInt(r.coeff);
    const spread = BigInt(r.spread);
    const fromAmount = BigInt(r.fromAmount);
    const toAmount = BigInt(r.toAmount);

    const expected = isSellQuote
      ? woofiQuoteToBase(fromAmount, price, coeff, spread)
      : woofiBaseToQuote(fromAmount, price, coeff, spread);
    if (expected === 0n) continue;

    // deviation in bps (actual - expected) / expected * 1e4, keep precision via bigint then scale
    const devScaled = ((toAmount - expected) * 1_000_000n) / expected; // bps * 100
    const deviation_bps = Number(devScaled) / 100;

    const oracle_px = Number(price) / 1e8;
    const realized_px = isSellQuote
      ? Number(fromAmount) / 1e6 / (Number(toAmount) / 1e18)
      : Number(toAmount) / 1e6 / (Number(fromAmount) / 1e18);
    const spread_bps = (Number(spread) / 1e18) * 10_000;
    const coeffFloat = Number(coeff) / 1e18;

    rows.push({
      tsMs: r.ts * 1000,
      block: r.block,
      txHash: r.txHash,
      direction: isSellQuote ? "USDC→WETH" : "WETH→USDC",
      sellQuote: isSellQuote,
      fromAmount,
      toAmount,
      expected,
      deviation_bps,
      oracle_px,
      realized_px,
      spread_bps,
      coeff: coeffFloat,
    });
  }

  // Binance: use close price with midpoint timestamp (open + 30s).
  const klines = klinesRaw.map((k) => ({
    ts: k[0] + 30_000,
    close: Number(k[4]),
  }));

  const merged = mergeAsofNearest(rows.map((r) => ({ ...r, ts: r.tsMs })), klines, 90_000);
  const withBasis = merged.map((m) => {
    const b = m.right?.close;
    return {
      ...m,
      binance_close: b,
      oracle_basis_bps: b === undefined ? NaN : (m.oracle_px / b - 1) * 10_000,
      realized_basis_bps: b === undefined ? NaN : (m.realized_px / b - 1) * 10_000,
    };
  });

  const nSellQuote = rows.filter((r) => r.sellQuote).length;
  const nSellBase = rows.length - nSellQuote;
  console.log(`samples: ${rows.length}`);
  console.log(`sellQuote (USDC→WETH): ${nSellQuote}  sellBase (WETH→USDC): ${nSellBase}`);
  console.log(describe("deviation (actual − WooFi formula), bps:", rows.map((r) => r.deviation_bps)));

  const basisOracle = withBasis.map((r) => r.oracle_basis_bps).filter((x) => Number.isFinite(x));
  const basisReal = withBasis.map((r) => r.realized_basis_bps).filter((x) => Number.isFinite(x));
  console.log("\n" + describe("oracle − Binance (bps):", basisOracle));
  console.log("\n" + describe("realized − Binance (bps):", basisReal));

  // CSV.
  const csvRows = withBasis.map((r) => ({
    ts: new Date(r.tsMs).toISOString(),
    block: r.block,
    txHash: r.txHash,
    direction: r.direction,
    fromAmount: r.fromAmount.toString(),
    toAmount: r.toAmount.toString(),
    expected: r.expected.toString(),
    deviation_bps: r.deviation_bps.toFixed(6),
    oracle_px: r.oracle_px.toFixed(6),
    realized_px: r.realized_px.toFixed(6),
    binance_close: r.binance_close ?? "",
    oracle_basis_bps: Number.isFinite(r.oracle_basis_bps) ? r.oracle_basis_bps.toFixed(6) : "",
    realized_basis_bps: Number.isFinite(r.realized_basis_bps) ? r.realized_basis_bps.toFixed(6) : "",
    spread_bps: r.spread_bps.toFixed(6),
    coeff: r.coeff.toExponential(6),
  }));
  writeFileSync(resolve(ROOT, "swaps_analysis.csv"), toCSV(csvRows));
  console.log("wrote swaps_analysis.csv");

  // ---------- plots ----------

  // Plot 1: price overlay.
  const binanceForPlot = klines.map((k) => ({ ts: k.ts, close: k.close, kind: "binance" }));
  const oracleSeries = rows
    .map((r) => ({ ts: r.tsMs, price: r.oracle_px }))
    .sort((a, b) => a.ts - b.ts);
  const realizedSeries = rows.map((r) => ({ ts: r.tsMs, price: r.realized_px, direction: r.direction }));

  const plotPricesSpec = {
    $schema: "https://vega.github.io/schema/vega-lite/v6.json",
    width: 1400,
    height: 500,
    title: "Elfomo AMM (WETH/USDC on Base) — realized vs posted vs Binance",
    layer: [
      {
        data: { values: binanceForPlot },
        mark: { type: "line", color: "#888888", strokeWidth: 1.2 },
        encoding: {
          x: {
            field: "ts",
            type: "temporal",
            title: "UTC time",
            scale: { type: "utc" },
            axis: { format: "%H:%M" },
          },
          y: { field: "close", type: "quantitative", scale: { zero: false }, title: "ETH/USD" },
          tooltip: [{ field: "close", type: "quantitative" }],
        },
      },
      {
        data: { values: oracleSeries },
        mark: { type: "line", color: "#1f77b4", strokeWidth: 0.8, opacity: 0.8, interpolate: "step-after" },
        encoding: {
          x: { field: "ts", type: "temporal", scale: { type: 'utc' }, axis: { format: '%H:%M' } },
          y: { field: "price", type: "quantitative" },
        },
      },
      {
        data: { values: realizedSeries },
        mark: { type: "point", filled: true, size: 22, opacity: 0.75 },
        encoding: {
          x: { field: "ts", type: "temporal", scale: { type: 'utc' }, axis: { format: '%H:%M' } },
          y: { field: "price", type: "quantitative" },
          color: {
            field: "direction",
            type: "nominal",
            scale: { domain: ["USDC→WETH", "WETH→USDC"], range: ["#2ca02c", "#d62728"] },
            legend: { title: "realized price (direction)" },
          },
          tooltip: [
            { field: "direction", type: "nominal" },
            { field: "price", type: "quantitative", format: ".4f" },
          ],
        },
      },
    ],
    resolve: { scale: { color: "independent" } },
  };
  await renderVegaLiteToPng(plotPricesSpec, resolve(ROOT, "plot_prices.png"));

  // Plot 2: basis stacked panels.
  const basisOracleSeries = withBasis
    .filter((r) => Number.isFinite(r.oracle_basis_bps))
    .map((r) => ({ ts: r.tsMs, bps: r.oracle_basis_bps }))
    .sort((a, b) => a.ts - b.ts);
  const basisRealizedSeries = withBasis
    .filter((r) => Number.isFinite(r.realized_basis_bps))
    .map((r) => ({ ts: r.tsMs, bps: r.realized_basis_bps, direction: r.direction }));

  const plotBasisSpec = {
    $schema: "https://vega.github.io/schema/vega-lite/v6.json",
    vconcat: [
      {
        width: 1400,
        height: 250,
        title: "oracle − Binance (bps)",
        data: { values: basisOracleSeries },
        mark: { type: "line", color: "#1f77b4", interpolate: "step-after" },
        encoding: {
          x: { field: "ts", type: "temporal", title: null, scale: { type: 'utc' }, axis: { format: '%H:%M' } },
          y: { field: "bps", type: "quantitative", title: "bps" },
        },
      },
      {
        width: 1400,
        height: 250,
        title: "realized − Binance (bps)",
        data: { values: basisRealizedSeries },
        mark: { type: "point", filled: true, size: 22, opacity: 0.8 },
        encoding: {
          x: { field: "ts", type: "temporal", title: "UTC time", scale: { type: 'utc' }, axis: { format: '%H:%M' } },
          y: { field: "bps", type: "quantitative", title: "bps" },
          color: {
            field: "direction",
            type: "nominal",
            scale: { domain: ["USDC→WETH", "WETH→USDC"], range: ["#2ca02c", "#d62728"] },
            legend: { title: "direction" },
          },
        },
      },
    ],
  };
  await renderVegaLiteToPng(plotBasisSpec, resolve(ROOT, "plot_basis.png"));

  // Plot 3: residual histogram.
  const devs = rows.map((r) => r.deviation_bps);
  const mean = devs.reduce((a, b) => a + b, 0) / devs.length;
  const std = Math.sqrt(devs.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(devs.length - 1, 1));
  const plotResSpec = {
    $schema: "https://vega.github.io/schema/vega-lite/v6.json",
    width: 1200,
    height: 360,
    title: `Pricing replication residual over ${rows.length} swaps  (mean ${mean.toFixed(2)} bp, std ${std.toFixed(2)} bp)`,
    data: { values: devs.map((d) => ({ d })) },
    mark: { type: "bar", color: "#8e44ad", opacity: 0.85 },
    encoding: {
      x: {
        field: "d",
        type: "quantitative",
        bin: { maxbins: 50 },
        title: "(actual − WooFi formula) / expected, bps",
      },
      y: { aggregate: "count", type: "quantitative", title: null },
    },
  };
  await renderVegaLiteToPng(plotResSpec, resolve(ROOT, "plot_residual.png"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
