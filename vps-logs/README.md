# VPS log snapshot

Taken from `root@62.171.159.136:/root/.pm2/logs` on 2026-12-10.
All API keys, the Telegram token and long tokens are replaced with `<REDACTED>` markers.

| File | Content |
|---|---|
| `solana-liquidator-out.tail.log` | Last 400 lines of the bot output (scans, filters) |
| `solana-liquidator-error.tail.log` | Last 500 lines of the bot error log |
| `error-summary.txt` | Counted unique error lines (whole current error log) |
| `pm2-status.txt` | pm2 process list, state and restart counts |
| `health-status.json` | Watchdog health file at snapshot time |
| `longtail-and-watchdog.tail.log` | Long-tail arb bot and watchdog output |

## Facts from this snapshot

- `solana-liquidator`: online, **6,618 restarts**, uptime 2026-12-10 19:42 UTC.
- Scans run every 3 s, `KaminoWatch=102`, `JupVaults=0`, `Ready=0`.
- Top errors: 25,097 x `429 max usage reached` (Helius / Chainstack),
  23,425 x `HTTP error (429) Too Many Requests` (Jupiter Lend scan).
- `health-status.json`: `healthy:false`, problem `JupVaults=0 (Jupiter Lend blind)`.
- No landed transaction. The bot has never sent a real bundle.
- pm2 logs have **no timestamps**; the log lines are in file order only.

## What the logs show about the money path

Every send attempt needs a blockhash and a tip account. Jito tip accounts answer,
but the blockhash call falls back to the read endpoint, and the read pool is
rate-limited. Until a working RPC key is in `.env`, a real liquidation cannot be built.
