# Project review — 2026-12-12 (burner wallet + live-mode gate)

Solana liquidation bot, live copy at `/opt/solana-liquidator` on VPS `62.171.159.136`
(pm2 name `solana-liquidator`). Status: **DRY_RUN=true**, no real money spent.

---

## 1. What is proven right now

| Part | State | Evidence |
|---|---|---|
| Burner wallet | Created, isolated | `ER6yVyu25h5sLbUBQ4ngPZGo6tCQ3HjMUJyra8Xt7Xgk`, not equal to main `8R4Anc7c…aafy` |
| Burner funding | 0.01 SOL from main | tx `4yHd4zf3hRNPAVP6HLkV4pAE2GKqJH3pse2ntrFDXUYUUM9UWmVi43LLo4xnX51G2fa1CuqjAdsU2gpeu1NnvCQL` |
| Burner USDC ATA | Present, 0 balance | `Bmdnb7EF4Xsbw3w1rnW9SpgKgsFZd6qh7q5vvkNUogrk`, tx `u21RndWFqHAdrNBQ5se8uBGZxsYpG12TsnNaxJqqqk8dvfKbJGWhVZ9s28joFypVTLZLwYooEfTRLAcjiraAeoF` |
| Live-mode gate | Working | `DRY_RUN=false` without phrase → `[Mode] FATAL` and `EXIT=1` |
| Mode change log | Working | `data/mode-changes.log`, one line per boot, never rotated |
| Jupiter swap quotes | Fixed | `api.jup.ag/swap/v1` with key returns HTTP 200, not 429 |
| Read RPC pool | 5 endpoints | Chainstack + publicnode: 40/40 OK under live scan load |
| Honest win split | Working | genuine 0 / $0, synthetic 39 / $42.5295 |
| Timestamped logs | Working | every line starts with an ISO timestamp |

## 2. What is still limited

- **Helius and Alchemy free tiers still return 429** under the scan load
  (Helius is hit hardest; it is also the dedicated send endpoint).
  A paid plan or a lower scan rate is needed for those two.
- **Jupiter Lend price cache** was retried on every scan after a failure, which turned
  one 429 into hundreds. Fixed with a 60 s failure throttle.
- **No genuine liquidation detected yet**: nearest positions are USDT/USDC loops at
  HF ~1.0008, `Ready(<1)=0`.
- **DRY_RUN must stay true** until a race-verified genuine win appears.

## 3. Live-mode gate (step 2 of the master prompt)

- `src/mode-guard.ts` holds only the **SHA-256** of the confirm phrase.
- `DRY_RUN=false` + missing/wrong `LIVE_MODE_CONFIRM_PHRASE` → log `FATAL`,
  Telegram `CRITICAL`, `process.exit(1)`. The bot does **not** fall back to dry run.
- Every boot appends to `data/mode-changes.log`:
  timestamp, mode, previous mode, changed flag, phrase result, pid, `.env` mtime,
  `.env` short hash and the `DRY_RUN` value found in `.env`.
- Boot log and Telegram startup message both print `** DRY_RUN **` / `** LIVE **`.

## 4. Wallet layout

| Role | Address | Notes |
|---|---|---|
| Signer (burner) | `ER6yVyu25h5sLbUBQ4ngPZGo6tCQ3HjMUJyra8Xt7Xgk` | `WALLET_KEYPAIR_PATH=./burner-keypair.json`, mode 600 |
| Sweep destination | `8R4Anc7cmX8PabHqu2fNBcS48xqB7xoUUHoVkdQBaafy` | `MAIN_PHANTOM_PUBKEY`, never the signer |

`WALLET_PRIVATE_KEY` is empty. `DRY_RUN_WALLET_ADDRESS` is the burner, so paper
simulations see a real, funded account with a real USDC ATA.

Burner balance: 0.009240525 SOL (ATA rent paid). Main balance: 0.011399879 SOL.

## 5. Next steps

1. Fund the burner with a little USDC only when a genuine win is proven in DRY_RUN.
2. Watch `[Stats]` for `truePaperWins` to move above 0 for 12–24 h.
3. Only the human with the confirm phrase flips `DRY_RUN=false`.
