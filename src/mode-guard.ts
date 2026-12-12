import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Human-only live-mode gate.
 *
 * DRY_RUN=false is refused unless LIVE_MODE_CONFIRM_PHRASE in .env hashes to
 * LIVE_PHRASE_SHA256 below. The phrase itself is never stored in this repo,
 * in .env, in logs or in git history — only the hash lives here.
 *
 * To rotate the phrase, run:
 *   node -e "console.log(require('node:crypto').createHash('sha256').update('<new phrase>').digest('hex'))"
 * and replace the hash below, then put the new phrase in .env by hand.
 */
const LIVE_PHRASE_SHA256 = "5c6189bee910e214e3dacdebaabdb9f663694a4e3dd0eb5541e0a8d978504a64";

export const MODE_CHANGES_LOG = path.resolve(
  process.env.MODE_CHANGES_LOG_PATH?.trim() || "./data/mode-changes.log"
);

export function isLivePhraseValid(phrase: string | undefined): boolean {
  const raw = phrase?.trim();
  if (!raw) return false;
  const got = crypto.createHash("sha256").update(raw).digest();
  const want = Buffer.from(LIVE_PHRASE_SHA256, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/** Fingerprint of the .env file so every mode record says what changed it. */
function envFingerprint(): string {
  try {
    const envPath = path.resolve(".env");
    const st = fs.statSync(envPath);
    const text = fs.readFileSync(envPath, "utf-8");
    const dryRunLine = /^DRY_RUN=(.*)$/m.exec(text)?.[1]?.trim() ?? "unset";
    const sha = crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
    return `envMtime=${st.mtime.toISOString()} envSha256=${sha} dryRunEnv=${dryRunLine}`;
  } catch {
    return "envMtime=unknown envSha256=unknown dryRunEnv=unknown";
  }
}

export interface ModeRecord {
  mode: "LIVE" | "DRY_RUN";
  previous?: "LIVE" | "DRY_RUN";
  changed: boolean;
  line: string;
}

/**
 * Append one immutable line per boot to data/mode-changes.log. Never rotated,
 * never truncated — this is the permanent record of every DRY_RUN toggle.
 */
export function recordMode(dryRun: boolean, liveConfirmed: boolean): ModeRecord {
  const mode: ModeRecord["mode"] = dryRun ? "DRY_RUN" : "LIVE";
  let previous: ModeRecord["previous"];
  try {
    const prior = fs
      .readFileSync(MODE_CHANGES_LOG, "utf-8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .pop();
    const m = prior ? /\bmode=(LIVE|DRY_RUN)\b/.exec(prior) : null;
    if (m) previous = m[1] as ModeRecord["previous"];
  } catch {
    // first boot with no log file yet
  }
  const changed = previous !== undefined && previous !== mode;
  const line =
    `${new Date().toISOString()} mode=${mode} previous=${previous ?? "NONE"} ` +
    `changed=${changed ? "yes" : "no"} ` +
    `livePhrase=${dryRun ? "not_required" : liveConfirmed ? "ok" : "MISMATCH"} ` +
    `pid=${process.pid} ${envFingerprint()}`;
  fs.mkdirSync(path.dirname(MODE_CHANGES_LOG), { recursive: true });
  fs.appendFileSync(MODE_CHANGES_LOG, line + "\n", { mode: 0o600 });
  return { mode, previous, changed, line };
}
