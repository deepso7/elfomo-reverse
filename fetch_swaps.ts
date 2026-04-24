// Fetch ElfomoFi swaps + oracle state for the WETH/USDC pair, save as JSON.
import { createPublicClient, fallback, http, parseAbiItem, keccak256, encodeAbiParameters } from "viem";
import { base } from "viem/chains";

const RPCS = (process.env.RPCS ?? [
  "https://base.llamarpc.com",
  "https://mainnet.base.org",
  "https://base.meowrpc.com",
  "https://base.drpc.org",
  "https://base-rpc.publicnode.com",
  "https://1rpc.io/base",
].join(",")).split(",");
const c = createPublicClient({
  chain: base,
  transport: fallback(
    RPCS.map((u) => http(u, { retryCount: 3, retryDelay: 500, timeout: 15000 })),
    { rank: false, retryCount: 3 }
  ),
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function withRetry<T>(fn: () => Promise<T>, tries = 6, baseDelay = 400): Promise<T> {
  let err: any;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      err = e;
      await sleep(baseDelay * 2 ** i + Math.random() * 200);
    }
  }
  throw err;
}

const AMM = "0xf0f0F0F0FB0d738452EfD03A28e8be14C76d5f73";
const ORACLE = "0x2A375567f5E13F6bd74fDa7627Df3b1Af6BfA5a6";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const WETH = "0x4200000000000000000000000000000000000006";

const event = parseAbiItem(
  "event ElfomoTrade(uint256 indexed quoteId, uint256 indexed partnerId, address executor, address receiver, address fromToken, address toToken, uint256 fromAmount, uint256 toAmount)"
);

const infosSlotWETH = keccak256(
  encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [WETH, 1n])
);
// timestamp is slot 5 in WooracleV2_2
const TS_SLOT = "0x" + "0".repeat(63) + "5";

const WINDOW_BLOCKS = BigInt(process.env.WINDOW ?? 86400); // ~48h of Base blocks @ 2s/blk
const CHUNK = 2000n;
const CONC = Number(process.env.CONC ?? 4);

async function main() {
  const latest = await c.getBlockNumber();
  const start = latest - WINDOW_BLOCKS;
  console.log("Scanning blocks", start.toString(), "→", latest.toString());

  const all: any[] = [];
  for (let from = start; from <= latest; from += CHUNK + 1n) {
    const to = from + CHUNK > latest ? latest : from + CHUNK;
    const logs = await withRetry(() => c.getLogs({ address: AMM, event, fromBlock: from, toBlock: to }));
    all.push(...logs);
    console.log(`  ${from}-${to}: +${logs.length} (total ${all.length})`);
  }

  // Filter to WETH/USDC
  const pair = all.filter(
    (l) =>
      (l.args.fromToken.toLowerCase() === USDC.toLowerCase() &&
        l.args.toToken.toLowerCase() === WETH.toLowerCase()) ||
      (l.args.fromToken.toLowerCase() === WETH.toLowerCase() &&
        l.args.toToken.toLowerCase() === USDC.toLowerCase())
  );
  console.log(`WETH/USDC trades: ${pair.length}`);

  // Dedupe block numbers for storage reads
  const uniqueBlocks = Array.from(new Set(pair.map((l) => l.blockNumber)));
  const stateByBlock = new Map<bigint, { price: bigint; coeff: bigint; spread: bigint; ts: bigint }>();

  for (let i = 0; i < uniqueBlocks.length; i += CONC) {
    const batch = uniqueBlocks.slice(i, i + CONC);
    await Promise.all(
      batch.map(async (blk) => {
        const [rawInfo, rawTs] = await Promise.all([
          withRetry(() =>
            c.getStorageAt({ address: ORACLE, slot: infosSlotWETH, blockNumber: blk - 1n })
          ),
          withRetry(() =>
            c.getStorageAt({ address: ORACLE, slot: TS_SLOT as `0x${string}`, blockNumber: blk - 1n })
          ),
        ]);
        const v = BigInt(rawInfo!);
        stateByBlock.set(blk, {
          price: v & ((1n << 128n) - 1n),
          coeff: (v >> 128n) & ((1n << 64n) - 1n),
          spread: (v >> 192n) & ((1n << 64n) - 1n),
          ts: BigInt(rawTs!),
        });
      })
    );
    if (i % 100 === 0) console.log(`  state read ${Math.min(i + CONC, uniqueBlocks.length)}/${uniqueBlocks.length}`);
    await sleep(50);
  }

  const blockTs = new Map<bigint, bigint>();
  for (let i = 0; i < uniqueBlocks.length; i += CONC) {
    const batch = uniqueBlocks.slice(i, i + CONC);
    await Promise.all(
      batch.map(async (blk) => {
        const b = await withRetry(() => c.getBlock({ blockNumber: blk }));
        blockTs.set(blk, b.timestamp);
      })
    );
    if (i % 100 === 0) console.log(`  block-ts ${Math.min(i + CONC, uniqueBlocks.length)}/${uniqueBlocks.length}`);
    await sleep(50);
  }

  const rows = pair.map((l) => {
    const s = stateByBlock.get(l.blockNumber)!;
    return {
      block: Number(l.blockNumber),
      ts: Number(blockTs.get(l.blockNumber)!),
      txHash: l.transactionHash,
      fromToken: l.args.fromToken,
      toToken: l.args.toToken,
      fromAmount: l.args.fromAmount.toString(),
      toAmount: l.args.toAmount.toString(),
      partnerId: l.args.partnerId.toString(),
      // oracle pre-state
      price: s.price.toString(),
      coeff: s.coeff.toString(),
      spread: s.spread.toString(),
      oracleTs: s.ts.toString(),
    };
  });

  await Bun.write(new URL("./swaps.json", import.meta.url).pathname, JSON.stringify(rows));
  console.log("wrote", rows.length, "rows to swaps.json");

  // Fetch Binance ETHUSDT 1m klines covering the same window (+/- 2 min).
  if (rows.length > 0) {
    const tsMin = Math.min(...rows.map((r) => r.ts));
    const tsMax = Math.max(...rows.map((r) => r.ts));
    const startMs = (tsMin - 120) * 1000;
    const endMs = (tsMax + 120) * 1000;
    const url = `https://api.binance.com/api/v3/klines?symbol=ETHUSDT&interval=1m&startTime=${startMs}&endTime=${endMs}&limit=1000`;
    const klines = await (await fetch(url)).json();
    await Bun.write(new URL("./binance_klines.json", import.meta.url).pathname, JSON.stringify(klines));
    console.log(`wrote ${Array.isArray(klines) ? klines.length : 0} klines to binance_klines.json`);
  }
}

main();
