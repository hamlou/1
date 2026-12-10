# Project review — 2026-12-10

Solana liquidation bot, live copy at `/opt/solana-liquidator` on VPS `62.171.159.136`
(pm2 name `solana-liquidator`). Status: **DRY_RUN only, no real money spent yet.**
This document lists what works, what is missing, and what must happen before live mode.

---

## 1. What works now

| Part | State | Evidence |
|---|---|---|
| Kamino scan | Working | `KaminoWatch=102`, `minHF=1.0035`, scan 0.6–4.3 s |
| Kamino obligation fetch | Working (with retries) | Chainstack answers; publicnode returns 403 on some calls |
| Jupiter Swap quote | Working | `lite-api.jup.ag` answers without a key |
| Pyth prices (Hermes) | Working | Boot and notifier OK |
| Telegram alerts | Working | `getMe` OK, watchdog notifications sent |
| Jito `getTipAccounts` | Working | 6 tip accounts returned |
| Boot stability | Fixed | No boot crash after the read-endpoint fallback patch |
| Small-bankroll guard | Compiled, not yet exercised | Holds send when SOL < fees + 1 ATA rent (~0.0022 SOL) |
| Kill switch | Raised for refundable rent | `MAX_EQUITY_LOSS_USD=0.70` |

## 2. What is missing (blockers for live mode)

1. **A working Helius key.** The current key is out of quota.
   - `mainnet.helius-rpc.com` -> `429 max usage reached`
   - `beta.helius-rpc.com/fast` (Sender) -> `429 max usage reached`
   - Result: the only usable send path is the Jito bundle. There is **no send fallback**.
2. **A read RPC pool that holds the scan volume.** Free tiers fail:
   - Chainstack free: `429 Too Many Requests: max usage reached`
   - publicnode: `403 Indexed requests require a personal token`, burst `429`
   - Result: **Jupiter Lend is blind** — `JupVaults=0`, health file `healthy:false`.
     Jupiter Lend needs about 89 vault reads per pass; this is the main quota sink.
3. **No signer and no money.** `DRY_RUN=true`, `WALLET_PRIVATE_KEY` empty.
   `MAIN_PHANTOM_PUBKEY=8R4Anc7cmX8PabHqu2fNBcS48xqB7xoUUHoVkdQBaafy` has 0 SOL.
   `DRY_RUN_WALLET_ADDRESS=GCRJD52p...ty6r` is a public whale account, **not** the user's wallet.
4. **No live proof.** 6,618 restarts, but zero real bundles sent. There is no landed
   transaction in the record, so fee, tip and ATA behaviour are only estimated.
5. **No timestamps in pm2 logs.** Events cannot be lined up with market moves.
6. **Filter is tight.** Live log shows both drop reasons:
   - `debt_1734_outside_50-1500`
   - `stable_loop_USDT_USDC_net_0.56_under_2.5`
   The stable-loop filter needs net > 2.5 USD, but `MIN_PROFIT_USD` is 0.75.
   Small real edges are dropped before the executor sees them.
7. **Jupiter Lend flash-loan path is untested live.** `getFlashloanIx` works in code,
   but no build has run it against live vault data because the scanner is blind.

## 3. Cost model with a 1.3 USD bankroll

| Event | Cost |
|---|---|
| Idle scan | 0 |
| Jito bundle that does not land | 0 |
| Landed transaction | ~0.00008 SOL fees |
| ATA rent (refundable) | 0.00204 SOL |
| Landed but reverted | ~0.01 USD |

The guard stops sends below base fee + priority fee + one ATA rent, so the wallet
cannot be drained to zero. The limit is opportunity, not loss.

## 4. Order of work

1. Put a fresh Helius key in `.env` as `HELIUS_API_KEY`, then restart:
   `pm2 restart solana-liquidator --update-env`
2. Re-run the API test: `node scripts/vps_api_test.mjs`
   Expect: Helius OK, Sender OK, Jupiter Lend vaults > 0, health `healthy:true`.
3. Export the Phantom secret key into `.env` as `WALLET_PRIVATE_KEY` (base58 or JSON array).
   Fund that wallet with ~0.009 SOL (1.3 USD).
4. Check: `node scripts/vps_wallet_check.mjs`
5. Set `DRY_RUN=false`, restart, and watch for `[Guard]` lines and `landedRevertedCount`.

## 5. Repository layout

```
src/            deployed TypeScript source (copied from the VPS)
scripts/        VPS helper scripts (API test, wallet check, patch appliers, watchdog)
vps-logs/       sanitized log snapshots from the VPS (see vps-logs/README.md)
.env.example    configuration template, no secrets
REVIEW.md       this file
```

API keys, the private key and the Telegram token are **not** in this repository.
