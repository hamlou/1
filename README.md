# Solana Long-Tail Flash Loan Liquidation Bot

Modular, production-grade Solana liquidation bot targeting small-to-medium underwater positions (**\$50 to \$1,500 debt**) on **Jupiter Lend** (`@jup-ag/lend`) and **Kamino** (`@kamino-finance/klend-sdk`) using zero-capital atomic flash loans and Jupiter Swap API v1.

---

## Architecture & Capital Safety Guards

1. **Zero-Capital Atomic Execution (`src/executor.ts`)**  
   Builds a single Solana **Versioned Transaction (`v0` with Address Lookup Tables)** ordered strictly as:
   `[ComputeBudget + PriorityFee] -> [Flash Borrow] -> [Liquidate Underwater Position] -> [Jupiter Swap Received Collateral -> Debt Asset] -> [Repay Flash Loan + Fee]`
2. **Mandatory Pre-Flight Simulation (`simulateTransaction`)**  
   Every candidate transaction must pass `simulateTransaction` on the dedicated Helius RPC **and** prove net profit (liquidation bonus minus DEX swap slippage, flash loan fee, and SOL priority gas) is at least **`$0.75 USD`** (`MIN_PROFIT_USD`).
3. **Total Equity Kill-Switch (`MAX_EQUITY_LOSS_USD`)**  
   Records starting total equity (`SOL_USD + USDC_BALANCE`) on boot and verifies the burner wallet's USDC ATA already exists in live mode (so creating one mid-trade never burns ~0.00204 SOL rent). If net equity ever drops by **`$0.15 USD`** (`MAX_EQUITY_LOSS_USD`), the bot halts immediately and sends a critical Telegram alert.
4. **ATA Rent Protection (`src/config.ts`)**  
   Restricts scanning and liquidation exclusively to `ALLOWED_TOKENS` (defaults to `SOL,USDC` for $1-budget safety, with optional `JitoSOL,mSOL,JLP,USDT,WBTC,WETH` expansion) and caps non-profit-funded fallback Jito tips at `100,000` lamports (`MAX_JITO_TIP_LAMPORTS=100000`, while profit-funded single-tx tips stay uncapped up to 25% of simulated net profit).
5. **Multi-RPC Load Balancer (`src/rpc-manager.ts`)**  
   Rotates read-heavy vault and obligation scans across `RPC_ENDPOINTS` with weighted round-robin scheduling and exponential backoff on HTTP 429 rate limits, while reserving your **Helius** endpoint exclusively for `simulateTransaction` and `sendTransaction`.
6. **Two-Tier Kamino & Jupiter Lend Scanner (`src/scanner.ts`)**  
   Polls every 3 seconds (`SCAN_INTERVAL_MS=3000`) for positions with **Health Factor `< 1.02`** (pre-staging Address Lookup Tables) and **`< 1.00`** (ready to liquidate), using a periodic discovery sweep + hot watchlist so free-tier RPC credits stay healthy.

---

## Project Structure

```text
src/
├── config.ts       # Environment validation, 1.5% slippage cap, profit floor, token allowlist
├── rpc-manager.ts  # Weighted round-robin read RPC pool + 429 backoff + Helius tx sender
├── scanner.ts      # 3s Jupiter Lend & Kamino scanner (HF < 1.02 pre-stage, < 1.00 ready)
├── executor.ts     # Atomic v0 flash-loan + liquidate + Jupiter swap builder & kill-switch
├── notifier.ts     # Telegram Bot logger for simulations, live wins, and kill-switch alerts
├── types.ts        # Shared candidate & scan summary types
└── index.ts        # Main runtime loop & graceful shutdown
```

---

## Step-by-Step Setup & Safe `DRY_RUN=true` Testing

### 1. Install Dependencies & Build

```bash
npm install
npm run typecheck
npm run build
```

### 2. Configure `.env` (Start in `DRY_RUN=true` on Mainnet)

Copy `.env.example` to `.env` (already pre-created if you provided your Helius key):

- Set `DRY_RUN=true` (default).
- Add `HELIUS_API_KEY` (reserved for `simulateTransaction` and `sendTransaction`).
- Stack 2–3 free RPC endpoints in `RPC_ENDPOINTS` (e.g., QuickNode + Alchemy + Chainstack + Helius) separated by commas so `scanner.ts` never hits 429 limits.
- *(Optional)* Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` from `@BotFather` to receive live alerts on your phone.
- Leave `WALLET_PRIVATE_KEY` empty during initial `DRY_RUN=true` testing — the bot safely generates an ephemeral read-only simulation signer.

### 3. Run in Simulation-Only Mode for 24 Hours ($0.00 Gas)

```bash
npm run dev
# or compiled:
npm run build && npm start
```

In `DRY_RUN=true` mode:
- The scanner polls **Mainnet** Jupiter Lend vaults and Kamino obligations every 3 seconds.
- Any liquidatable position (`$50 - $1,500` debt, allowlisted collateral/debt) triggers a live Jupiter Swap quote + `simulateTransaction` on Helius.
- Terminal and Telegram report exact simulated net profit (after slippage, flash fee, and compute units) **without signing or broadcasting any transaction**.

### 4. Switching to Live Execution (Use a Dedicated Burner Wallet)

Before setting `DRY_RUN=false`:

1. Create a brand-new burner keypair with Solana CLI:
   ```bash
   solana-keygen new --outfile ./burner-keypair.json
   ```
2. Fund the burner wallet with only **\$5 worth of SOL** from your main wallet (keep the other \$5 as backup).
3. In `.env`, set:
   ```env
   DRY_RUN=false
   WALLET_KEYPAIR_PATH=./burner-keypair.json
   ```
4. Verify `MIN_PROFIT_USD=0.75`, `MAX_SLIPPAGE_BPS=150`, `MAX_EQUITY_LOSS_USD=0.15`, `MAX_JITO_TIP_LAMPORTS=100000`, and `ALLOWED_TOKENS=SOL,USDC` (plus an existing USDC ATA on the burner wallet), then run:
   ```bash
   npm run build && npm start
   ```
