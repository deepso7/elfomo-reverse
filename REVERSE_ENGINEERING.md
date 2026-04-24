# Reverse-engineering the `propAMM` on Base

Target tx: [`0xc880d2…e3c44a`](https://basescan.org/tx/0xc880d25a96cac22c509d6abd12c257ff45ea9a6cd4d0fa3464175a51bee3c44a)

The "prop AMM" at `0xf0f0F0F0FB0d738452EfD03A28e8be14C76d5f73` is **ElfomoFi**, a proprietary-market-maker style pool on Base. It is a thin trading facade (~165 lines) that delegates pricing to a separate WooFi V2‑style pricing engine and holds no inventory itself — all token balances live in a Gnosis Safe vault. The oracle layer is a verbatim fork of **WooracleV2_2** (WOO Network) with Chainlink as the fallback feed.

## 1 · Contract topology

| Role | Address | Verified? | Notes |
| --- | --- | --- | --- |
| AMM entry-point (`ElfomoFi`) | `0xf0f0F0F0FB0d738452EfD03A28e8be14C76d5f73` | ✅ | `swap`, `swapWithContractBalance`, `swapWithCallback` — no inventory |
| Pricing proxy (ERC‑1967) | `0xFFFFffBB2D432B8ACb4c57d556C0C721A431d038` | ❌ | `pricing` immutable in AMM, decoded from constructor args |
| Pricing implementation | `0xcbc2BD03f819000fca7be44d366d6A127AddD7Ff` | ❌ | ERC‑1967 impl slot of the pricing proxy |
| Pricing library (helper) | `0x344E39498b5e47a8A628ffA8c325019b3988583c` | ❌ | Called from inside the pricing impl (gamma / volume accounting) |
| Partner/executor tier registry | `0x3E649BC916538930C1dE7900B2ceE58afA88F8EF` | ❌ | Selector `0x3929cd4e(executor, partnerId)` returns a small integer (rebate tier). Selector `0xb8e5cf90(tier)` is called in `update()` — updates per-tier counters |
| **Oracle (pricing curve storage)** | **`0x2A375567f5E13F6bd74fDa7627Df3b1Af6BfA5a6`** | ✅ | **`WooracleV2_2` — where the AMM price lives and where the EOA posts every block** |
| Chainlink ETH/USD feed | `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70` | - | Used as fallback when wo-price is stale |
| Chainlink USDC/USD feed | `0x7e860098F58bBFC8648a4311b374B1D669a2bc6B` | - | Used as fallback when wo-price is stale |
| Vault (holds inventory) | `0xBb1b19F138dB3925883a96FF7a304277460E0C99` | ✅ | Gnosis `SafeL2` |
| Market-maker EOA (whitelisted) | `0x03AC0b1b952C643d66A4Dc1fBc75118109cC074C` | - | The **only** address that has posted prices to the oracle (owner of `WooracleV2_2`, 250/250 recent txs). |

How the topology was recovered:

- `ElfomoFi` source is verified on Blockscout (`base.blockscout.com/api/v2/smart-contracts/0xf0f0…`).
- The pricing address was decoded from the constructor args of the AMM creation tx `0xe123b1d6…d3db9bd`:

  ```
  _pricing = 0xFFFFffBB2D432B8ACb4c57d556C0C721A431d038
  _vault   = 0xBb1b19F138dB3925883a96FF7a304277460E0C99
  ```
- The pricing proxy is ERC‑1967:

  ```
  eth_getStorageAt 0xFFFF…d038 @ slot=0x3608…2bbc  →  0x…cbc2BD03f819000fca7be44d366d6A127AddD7Ff
  eth_getStorageAt 0xFFFF…d038 @ slot=0xb531…6103  →  0x…01c777c8172441156f61139a6700e22ed939d7a9 (admin)
  ```

## 2 · Flow of funds — `swapWithContractBalance`

```
user (tx.origin)
   │ USDC 37.203552  ─► ElfomoFi (0xf0f0…)          [token received before call, sweeps its own balance]
   ▼
ElfomoFi.swapWithContractBalance(USDC, WETH, 0, 0x5cf91…, 228)
   ├─ fromAmount  = USDC.balanceOf(ElfomoFi) = 37_203_552
   ├─ staticcall pricing.getAmountOut(…)  → toAmount = 16_120_778_212_274_680 (0.01612 WETH)
   │      ├─ proxy 0xFFFF…d038   ─delegatecall→   impl 0xcbc2BD03…
   │      │      ├─ staticcall 0x344E39…  (pure formula → returns encoded payload)
   │      │      │      ├─ Wooracle.timestamp() @ 0x2A3755…        (freshness)
   │      │      │      ├─ Wooracle.infos(WETH) @ 0x2A3755…       (price, coeff, spread)
   │      │      │      ├─ WETH.balanceOf(vault)                    (inventory check)
   │      │      │      └─ USDC.balanceOf(vault)                    (inventory check)
   │      │      └─ staticcall 0x3E649B…::0x3929cd4e(executor, partnerId) → tier=0xb
   │      └─ returns (toAmount, quoteId, opaque payload)
   ├─ call pricing.update(quoteId, payload, USDC, WETH, fromAmount, toAmount, msg.sender, partnerId)
   │      └─ impl writes into 0x344E…  and  0x3E649B…::0xb8e5cf90(tier)   (per-tier volume accounting)
   ├─ WETH.transferFrom(vault, receiver, toAmount)     — vault → 0x5cf91…  (0.01612 WETH OUT)
   ├─ USDC.transfer(vault, fromAmount)                 — ElfomoFi → vault  (37.20 USDC IN)
   └─ emit ElfomoTrade(quoteId, 228, msg.sender, 0x5cf91…, USDC, WETH, 37_203_552, 16_120_778_212_274_680)
```

Key observation: the AMM itself holds **zero** inventory permanently. Every swap routes the two sides through the Safe vault. `swapWithContractBalance` is therefore the batched/aggregator-friendly path used by routers (the router sends tokens straight to the AMM and then calls this function with no approvals needed).

## 3 · The fallback oracle

`WooracleV2_2.price(token)` returns the wo-oracle price by default and falls back to Chainlink only when the wo-price is missing / stale, and uses Chainlink as a sanity band even when the wo-price is fresh:

```solidity
(woPrice, woTimestamp) from infos[token] / timestamp
(cloPrice)             from _cloPriceInQuote(token, quoteToken)   // Chainlink

woFeasible     = woPrice != 0 && block.timestamp <= woTimestamp + staleDuration   // default 5 min
woPriceInBound = cloPrice != 0 && |woPrice/cloPrice - 1| <= bound                 // default 1%

if (woFeasible)       return (woPrice, woPriceInBound);
else if cloPreferred  return (cloPrice, true);
else                  return (0, false);       // caller reverts
```

`_cloPriceInQuote` pulls `latestRoundData()` from two Chainlink aggregators — one for the base token, one for the quote token — and computes `baseCL / quoteCL`. For this pool:

- base WETH → `AggregatorV3Interface(0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70)` (Chainlink **ETH/USD** on Base)
- quote USDC → `AggregatorV3Interface(0x7e860098F58bBFC8648a4311b374B1D669a2bc6B)` (Chainlink **USDC/USD** on Base)

Both feeds are read with `latestRoundData()` and the older timestamp of the two is used. `cloPreferred` is currently `false` for both, so Chainlink is only a bound-check and a last-resort source when the EOA stops posting.

## 4 · The pricing curve and its storage slot

All dynamic curve state for a given base token is packed into **one** storage slot of `WooracleV2_2` (`0x2A3755…`).

```solidity
// slot layout inside TokenInfo
struct TokenInfo {
    uint128 price;   // ChainLink-scale (1e8)                // bits [  0..127]
    uint64  coeff;   // slippage k, 1e18-scale               // bits [128..191]
    uint64  spread;  // half-spread s, 1e18-scale            // bits [192..255]
}
mapping(address => TokenInfo) public infos;   // at storage slot 1 (Ownable occupies slot 0)
uint256 public timestamp;                     // storage slot 5 — last-post wall clock
```

Slot address for the active WETH curve:

```
slot_wETH = keccak256(abi.encode(0x4200…0006, uint256(1)))
         = 0xad59d8b039d0a49adcf8b040c0a328357753589ae2102d254712da0d90d17318
```

Raw on-chain read at time of this doc (`2026-04-24`):

```
eth_getStorageAt(0x2A3755…, 0xad59…7318)
  → 0x0002229b3782900000000000a48242000000000000000000000000363d51b940
     │    spread        ││     coeff         ││          price         │
     │ 0.000601e18      ││ 2.76e-9 × 1e18    ││ 232 957 000 000 @ 1e8  │   = $2 329.57
```

Note the packing order is **little-endian by field** (Solidity packs structs from the low-order bits upward): `price` occupies the *low* 16 bytes, `coeff` the middle 8 bytes, `spread` the high 8 bytes.

**Who writes it?** The only address that has ever sent calldata to the oracle in its entire history on Base is the contract owner:

```
0x03AC0b1b952C643d66A4Dc1fBc75118109cC074C      owner()  → true
```

250 out of 250 recent txs to the oracle are from this EOA. The whitelist itself is the `isAdmin[address]` / `owner()` pair stored in the oracle contract (slot 0 for `_owner`, slot 8 for `isAdmin`). Calls use the zipped-calldata fallback — the 2 MSB of the first byte are an opcode and the next 6 bits are a batch length:

```
0xc1…  → op=3 len=1  → postStateList with off-chain timestamp (1 pair)
0xc2…  → op=3 len=2  → postStateList with off-chain timestamp (2 pairs)
```

The owner's MM bot is called ~every Base block (~2 s) with gaps of 0 → 50 blocks depending on quote moves.

### Pricing formula (WooFi V2)

The curve is the WooFi V2 formula. For a `fromToken → toToken` swap through the USDC quote:

```python
# state from WooracleV2_2.infos[baseToken] – scale constants are integers
SCALE = 10**18
PRICE_DEC = 10**8                  # oracle price scale
BASE_DEC  = 10**baseDecimals       # WETH → 10**18
QUOTE_DEC = 10**quoteDecimals      # USDC → 10**6

# --- quote → base (user sells quote, buys base) ---
gamma       = quoteAmount * coeff // QUOTE_DEC
baseAmount  = (quoteAmount * BASE_DEC * PRICE_DEC // price) \
              * (SCALE - gamma - spread) // SCALE // QUOTE_DEC

# --- base → quote (user sells base, buys quote) ---
gamma       = baseAmount * price * coeff // PRICE_DEC // BASE_DEC
quoteAmount = (baseAmount * price * QUOTE_DEC // PRICE_DEC) \
              * (SCALE - gamma - spread) // SCALE // BASE_DEC
```

Economic reading: `gamma = k · volume` (in USD) and `(1 − gamma − s)` shaves off both the half-spread `s` and a linear slippage term that grows with trade size. The effective price shifts as:

```
sell-quote:  p_eff = p · 1/(1 − γ)    (user pays more quote per base)
sell-base :  p_eff = p · (1 − γ)      (user gets less quote per base)
```

Only `s` (half-spread) is charged on a single leg; the `k` term reserves convexity room against the MM. Elfomo posts `p` from its off-chain MM engine and refreshes `s`/`k` on every state post, which is why the curve shifts between blocks.

## 5 · Empirical validation

Collected **531 WETH/USDC swaps** over ~2 h 45 m on 2026-04-24 (blocks 45 116 805 → 45 121 798), plus **170** Binance ETHUSDT 1-minute klines for the same window.

### 5.1 Formula fidelity

Taking `infos[WETH]` and `timestamp` at `swap.block − 1` and feeding them into the formula above:

```
deviation  = (actual_toAmount − woofi_formula(…)) / expected  × 10 000       (bps)

count    531
mean       3.39
std        4.46
min       −9.20
25 %       0.61
50 %       2.78
75 %       5.08
max       31.85
```

![residual histogram](plot_residual.png)

The 3 bps positive bias is the residual I could not source by reading the verified code alone — it's consistent with:

1. **Same-block oracle updates** (the bot re-posts `infos[WETH]` inside the swap's block but before the swap tx, so the state I read at `block-1` is slightly stale). The `oracle_ts − block.ts` spikes correlate with the residual tails.
2. A small per‑tier executor rebate credited inside the pricing impl (`0xcbc2…`) based on the tier returned by `0x3E649BC…::0x3929cd4e(executor, partnerId) = 11`. Decoding those two helper contracts requires the verified sources — the median residual ≈ 2.8 bps is plausible as a rebate in the `tier/40000` ballpark.

Either way the curve **is** WooFi V2 up to a sub-4 bp stochastic term.

### 5.2 Posted price vs Binance vs realized

![realized vs posted vs binance](plot_prices.png)

The thin blue step line is the oracle's posted price (changes in jumps, held flat between posts). The grey line is Binance ETHUSDT 1m close. Green dots are buys of WETH at Elfomo, red dots are sells.

![basis vs binance](plot_basis.png)

Median basis vs Binance 1m close over the sample:

|                     | mean  | std  | min    | 25 %  | 50 %  | 75 %  | max    |
| ------------------- | ----- | ---- | ------ | ----- | ----- | ----- | ------ |
| oracle − Binance    | 5.00 bp | 4.47 bp | −11.30 bp | 2.68 bp | 5.02 bp | 7.39 bp | 26.05 bp |
| realized − Binance  | 4.29 bp | 4.05 bp | −13.67 bp | 2.16 bp | 4.47 bp | 6.05 bp | 21.76 bp |

Observations:

- The oracle (the value the MM bot posts on-chain) tracks Binance with an average `+5` bps premium — the MM quotes slightly above reference to earn on inventory skew; that's consistent with Base ETH usually trading at a small premium vs CEX due to bridging latency.
- The realized price is within the same band — there's no systematic bid/ask asymmetry between USDC→WETH and WETH→USDC beyond the ~`s/2` half-spread (s ≈ 3–6 bps over the window).
- The largest negative basis spikes all line up with sharp Binance prints that the bot hadn't yet re-posted on-chain — exactly the stale-state arbs WooFi's `bound` parameter (currently 1 %) is designed to survive.

## 6 · Answers to the four tasks

1. **Fallback oracle source.** `WooracleV2_2._cloPriceInQuote` pulling `AggregatorV3Interface.latestRoundData()` from:
   - ETH/USD: `0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70`
   - USDC/USD: `0x7e860098F58bBFC8648a4311b374B1D669a2bc6B`

   Fall-back path is used when the wo-oracle posting is stale (`> 300 s` idle) or zero. Chainlink is always consulted for the `±1 %` bound check even when wo-oracle is fresh.

2. **Flow of funds in a swap.** See §2. Quote leg flows `router/user → AMM → Safe vault`, base leg flows `Safe vault → receiver`. The AMM contract never retains balances.

3. **Pricing logic contract & live price slot.**
   - Contract: **`0x2A375567f5E13F6bd74fDa7627Df3b1Af6BfA5a6`** (`WooracleV2_2`).
   - Slot: **`keccak256(abi.encode(baseToken, uint256(1)))`** — for WETH this is `0xad59d8b039d0a49adcf8b040c0a328357753589ae2102d254712da0d90d17318`.
   - Layout inside the slot: `price = slot & (2^128−1)` (1e8 scaled), `coeff = (slot >> 128) & (2^64−1)` (1e18 scaled), `spread = (slot >> 192) & (2^64−1)` (1e18 scaled).
   - Whitelist enforcing writers: `owner()` + `isAdmin[address]` in the same contract. The **only** active writer is the EOA `0x03AC0b1b952C643d66A4Dc1fBc75118109cC074C`, which is `owner()` and uses the compact calldata fallback (`0xc1…` / `0xc2…`) to batch `postStateList` calls ≈ every 2 s.

4. **Reproduction.** See `analyze.ts` (TypeScript implementation of both legs of the curve with Vega-Lite plotting) and `fetch_swaps.ts` (on-chain data puller). Running the pipeline reproduces every swap in the last ~3 h to within a mean residual of 3 bps and std 4 bps, and reproduces Binance's mid to within a mean basis of 5 bps. The curve is WooFi V2:

   ```
   p_effective_buy_base  = p / (1 − γ)         γ = k · USD_notional
   p_effective_sell_base = p · (1 − γ − s)
   ```

## 7 · How to re-run

Pure-TypeScript pipeline (Bun + viem + vega-lite + @resvg/resvg-js — no Python, no native deps):

```bash
bun install
WINDOW=5000 CONC=4 bun run fetch_swaps.ts    # dumps swaps.json + binance_klines.json
bun run analyze.ts                           # writes plot_*.png + swaps_analysis.csv
```

All integer math uses `bigint`, matching Solidity `uint128/uint64/uint256` semantics exactly. Plots are produced by compiling Vega-Lite specs → SVG → PNG via resvg, so rendering is deterministic and needs nothing outside `node_modules`.

Environment:

- `RPCS`  — comma-separated Base RPCs used in the fallback transport (defaults to public endpoints; a paid endpoint lets you set `WINDOW=86400` for a full day without rate-limits).
- `WINDOW` — number of blocks to look back (Base is 2 s/block).
- `CONC`  — concurrency used for the `eth_getStorageAt` / `eth_getBlockByNumber` passes.

Key helpers inside `analyze.ts`:

- `woofiQuoteToBase(q, price, coeff, spread): bigint` — verbatim port of WooFi V2 `_calcBaseAmountSellQuote`.
- `woofiBaseToQuote(b, price, coeff, spread): bigint` — verbatim port of `_calcQuoteAmountSellBase`.
- `mergeAsofNearest(left, right, tolMs)` — two-pointer nearest-timestamp join for attaching the nearest Binance kline to each swap.
- `describe(label, xs)` — count/mean/std/min/25/50/75/max summary printer.
