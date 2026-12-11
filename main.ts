// BTC Ledger bot: diversified 24-hour trend following with a drawdown brake and an eligibility fallback.
//
// Strategy (see STRATEGY.md): for each asset, compare the latest close with the close 96 steps (24 h) earlier.
// Buy 33% of total holdings when that 24 h momentum is above +0.1%, sell the whole position when it falls
// below -0.5% or when the asset falls 6% from its highest close while held. No new entries after step 270.
// If no trade has filled by step 250, buy 20% of one asset and close it on its next candle, retrying on
// later candles whenever an order does not fill, so the entry carries at least one filled trade of its
// own (a rules requirement for prizes) even when individual candles are missing.
//
// The bot mirrors the replay's accounting in floating point to size orders and to know what it holds;
// every decision uses only that mirrored state and the candle just received, with no randomness and no
// clock, so the two deterministic runs the grader performs always agree.
//
// Protocol (btc-ledger/v1): one JSON candle per stdin line, exactly one JSON decision per line on stdout.

const STEP_MS = 15 * 60_000;
const LOOKBACK = 96;
const ENTRY = 0.001;
const EXIT = -0.005;
const TRAIL = 0.06;
const BUY_PCT = 33;
const LAST_ENTRY_STEP = 270;
const FALLBACK_STEP = 250;

interface AssetState {
  closes: number[];
  qty: number;
  peak: number;
  pending: { side: "buy" | "sell"; t: number; spend: number; qty: number } | null;
}

const states = new Map<string, AssetState>();
let btc = 1;
let filledTrades = 0;
let stepIndex = -1;
let lastT = -1;
// Eligibility fallback state machine, tied to one specific asset: idle -> buyPending -> held ->
// sellPending -> done. A stage whose order did not fill (the asset had no candle at the next step)
// falls back to the previous stage and retries on a later candle, instead of giving up.
let fbStage: "idle" | "buyPending" | "held" | "sellPending" | "done" = "idle";
let fbAsset = "";

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = { closes: [], qty: 0, peak: 0, pending: null };
    states.set(asset, s);
  }
  return s;
}

function equity(): number {
  let e = btc;
  for (const s of states.values()) {
    if (s.qty > 0 && s.closes.length > 0) e += s.qty * s.closes[s.closes.length - 1];
  }
  return e;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return { action: "hold" };
  }
  if (c === null || typeof c !== "object") return { action: "hold" };
  const { asset, t, open, close } = c;
  if (
    typeof asset !== "string" ||
    !Number.isSafeInteger(t) ||
    typeof open !== "string" ||
    typeof close !== "string" ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return { action: "hold" };
  }
  const tt = t as number;
  if (tt !== lastT) {
    lastT = tt;
    stepIndex += 1;
  }
  const s = stateFor(asset);
  const openF = Number(open) / 1e12;
  const closeF = Number(close) / 1e12;
  if (!(openF > 0) || !(closeF > 0)) return { action: "hold" };

  // A pending order fills at this candle's open only when this candle is the very next step.
  let filledSide: "buy" | "sell" | null = null;
  if (s.pending !== null) {
    if (tt === s.pending.t + STEP_MS) {
      if (s.pending.side === "buy") {
        const q = (s.pending.spend * 0.997) / openF;
        if (q > 0) {
          btc -= s.pending.spend;
          s.qty += q;
          s.peak = closeF;
          filledTrades += 1;
          filledSide = "buy";
        }
      } else {
        const q = Math.min(s.pending.qty, s.qty);
        if (q > 0) {
          btc += q * openF * 0.997;
          s.qty -= q;
          filledTrades += 1;
          filledSide = "sell";
        }
      }
    }
    s.pending = null;
  }

  s.closes.push(closeF);
  if (s.qty > 0) s.peak = Math.max(s.peak, closeF);

  // Eligibility fallback: one small round trip, on one specific asset, if nothing has filled late in
  // the window. It never touches any other asset's position, and it retries after a rejected order.
  if (fbAsset === asset) {
    if (fbStage === "buyPending") fbStage = filledSide === "buy" ? "held" : "idle";
    else if (fbStage === "sellPending") fbStage = filledSide === "sell" ? "done" : "held";
  }
  if (fbStage === "held" && fbAsset === asset && s.qty > 0) {
    fbStage = "sellPending";
    s.pending = { side: "sell", t: tt, spend: 0, qty: s.qty };
    return { action: "sell", pct: 100 };
  }
  if (
    fbStage === "idle" &&
    stepIndex >= FALLBACK_STEP &&
    stepIndex <= 285 &&
    filledTrades === 0 &&
    s.qty === 0
  ) {
    let anyPendingBuy = false;
    for (const o of states.values()) if (o.pending?.side === "buy") anyPendingBuy = true;
    if (!anyPendingBuy) {
      fbStage = "buyPending";
      fbAsset = asset;
      const spend = equity() * 0.2;
      s.pending = { side: "buy", t: tt, spend, qty: 0 };
      return { action: "buy", pct: 20 };
    }
  }

  if (s.closes.length <= LOOKBACK) return { action: "hold" };
  const ref = s.closes[s.closes.length - 1 - LOOKBACK];
  const mom = closeF / ref - 1;

  if (s.qty === 0) {
    if (stepIndex > LAST_ENTRY_STEP) return { action: "hold" };
    if (mom > ENTRY) {
      const spend = equity() * (BUY_PCT / 100);
      let waiting = 0;
      for (const o of states.values()) if (o.pending?.side === "buy") waiting += o.pending.spend;
      if (spend > btc - waiting) return { action: "hold" };
      s.pending = { side: "buy", t: tt, spend, qty: 0 };
      return { action: "buy", pct: BUY_PCT };
    }
    return { action: "hold" };
  }

  if (mom < EXIT || closeF < s.peak * (1 - TRAIL)) {
    s.pending = { side: "sell", t: tt, spend: 0, qty: s.qty };
    return { action: "sell", pct: 100 };
  }
  return { action: "hold" };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
  }
}
