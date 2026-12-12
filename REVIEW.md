# Project review — 2026-12-12

Solana liquidation bot, live copy at `/opt/solana-liquidator` on VPS `62.171.159.136`
(pm2 name `solana-liquidator`). Status: **DRY_RUN=true**, no real money spent.

---

## 1. What works now

| Part | State | Evidence |
|---|---|---|
| Kamino scan | Working | `KaminoWatch=3749`, `minHF=1.0008`, scan 3.9–9.8 s |
| Jupiter Lend scan | Working (on-chain reads) | `JupVaults=51` every scan; `api.jup.ag/lend/v1/borrow/vaults` returns 89 items |
| Helius RPC + Sender | Working | `getHealth` OK, `getSlot` OK, Sender `getHealth` OK |
| Jupiter Swap quote API | **Degraded** | `lite-api.jup.ag` returns 429; use `api.jup.ag` with the API key |
| Pyth prices (Hermes) | Working | `price_feeds` OK |
| Telegram alerts | Working | `getMe` OK |
| Jito `getTipAccounts` | Working | 6 tip accounts returned |
| Read RPC pool | Partial | Chainstack, Helius, Alchemy, `api.mainnet-beta.solana.com` answer; Tatum free is 5 req/min and was removed |
| Timestamped logs | Working | every line starts with an ISO timestamp |
| Honest win split | Working | genuine (`truePaperWins`) vs synthetic (`broughtMarketPaperWins`) are separate |

## 2. Fixes in this revision

1. **Honest stats.** `recordBroughtPaperWin()` now writes only to
   `broughtMarketPaperWins` / `broughtMarketPaperProfitUsd`. It no longer touches
   `truePaperWins` / `honestPaperProfitUsd`, which belong to the race-verified path.
   Both numbers are printed every 20 scans and in every Telegram paper block.
2. **PaperMarketBringer deleted.** It used `Math.random()` to fake wins and added no
   signal about real detection. Removed from `src/` and from `index.ts`.
3. **Stable-loop filter** already matched `MIN_PROFIT_USD` (`STABLE_LOOP_MIN_PROFIT_USD=0.05`,
   `MIN_PROFIT_USD=0.05`). The old `$2.5` in this file was out of date.
4. **Timestamps** added to every console line (global prefix in `index.ts`).
5. **Unrelated copy-trade code removed** from `src/`: `cli.mjs`, `engine.mjs`, `fill.mjs`,
   `jupiter.mjs`, `ledger.mjs`, `report.mjs`, `solana.mjs`, `telegram.mjs`, `util.mjs`.
6. **Extra read RPC** added: `https://api.mainnet-beta.solana.com`.

## 3. Current numbers

- Wallet `8R4Anc7cmX8PabHqu2fNBcS48xqB7xoUUHoVkdQBaafy`: **0.021404879 SOL** (~$3.21 at $150).
- `MAIN_PHANTOM_PUBKEY` is the same address, so it does have nonzero SOL.
- **No separate burner wallet.** `WALLET_PRIVATE_KEY` is the main Phantom key.
  `DRY_RUN_WALLET_ADDRESS` is unset (the old whale placeholder is gone).
- **No USDC ATA** on the wallet. One token account holds 100 `F6Yv3WAG…pump`.
- Genuine detected wins: **0** ($0.00).
- Synthetic market-bringer wins: **39** ($42.53) — historical, now excluded from genuine stats.
- Ready positions (HF < 1.0): **0** at the time of this review.

## 4. Remaining blockers

1. **No genuine liquidation has been detected or executed.** Closest positions are
   USDT/USDC stable loops at HF ~1.0008; they need a stablecoin depeg.
2. **Jupiter Swap quote API is rate-limited (429).** The scanner uses on-chain data,
   so detection works, but live swap routing will fail until quota is available.
3. **No burner wallet and no USDC ATA.** Live mode should not start from the main
   Phantom wallet. Create a burner, fund it with ≤$5, and create its USDC ATA first.
4. **One extra free RPC only.** A second healthy free endpoint (for example QuickNode)
   still needs a signup.
5. **No live proof.** Zero bundles sent. Fee, tip and ATA behaviour are unproven.

## 5. Cost model with a ~$3 bankroll

| Event | Cost |
|---|---|
| Idle scan | 0 |
| Jito bundle that does not land | 0 |
| Landed transaction | ~0.00008 SOL fees |
| ATA rent (refundable) | 0.00204 SOL |
| Landed but reverted | ~0.01 USD |

## 6. Order of work

1. Create the burner wallet and its USDC ATA. Fund with ≤$5 of SOL.
2. Get a second free RPC endpoint (QuickNode or similar) and add it to `RPC_ENDPOINTS`.
3. Fix the Jupiter quote quota (use `api.jup.ag` with `JUPITER_API_KEY`).
4. Keep `DRY_RUN=true` until `truePaperWins` shows a real race-verified win.
5. Then set `DRY_RUN=false`, restart, and watch `[Guard]`, `landedRevertedCount`,
   `droppedBundlesCount`, and the wallet balance.

## 7. Repository layout

```
src/            deployed TypeScript source
scripts/        VPS helper scripts (API test, wallet check, patch appliers, watchdog)
vps-logs/       sanitized log snapshots from the VPS
.env.example    configuration template, no secrets
REVIEW.md       this file
```

API keys, the private key and the Telegram token are **not** in this repository.
