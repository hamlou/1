import fs from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "..");

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function readJson(p, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, p);
}

export function loadEnv() {
  const p = path.join(ROOT, ".env");
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const v = m[2].replace(/^["']|["']$/g, "");
    if (!(m[1] in process.env) || process.env[m[1]] === "") process.env[m[1]] = v;
  }
}

export const usd = (n) =>
  (n < 0 ? "-$" : "$") +
  Math.abs(Number(n) || 0).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

export const pct = (n) => (n >= 0 ? "+" : "") + (Number(n) || 0).toFixed(1) + "%";

export const lamportsToSol = (l) => Number(l) / 1e9;
export const solToLamports = (s) => Math.floor(Number(s) * 1e9);

export function short(addr) {
  if (!addr) return "?";
  return addr.slice(0, 6) + "…" + addr.slice(-4);
}

let logStream = null;
export function log(...args) {
  const line = new Date().toISOString() + "  " + args.map(String).join(" ");
  console.log(line);
  if (!logStream) {
    fs.mkdirSync(path.join(ROOT, "out"), { recursive: true });
    logStream = fs.createWriteStream(path.join(ROOT, "out", "engine.log"), { flags: "a" });
  }
  logStream.write(line + "\n");
}

export function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}
