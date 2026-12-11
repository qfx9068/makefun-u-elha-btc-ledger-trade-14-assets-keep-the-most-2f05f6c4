# Strategy

Diversified 24-hour trend following over the three traded assets (ETH, SOL, RAY, each quoted in BTC),
with a per-position drawdown brake and a late-window eligibility fallback.

## Decision rule (per asset, per 15-minute candle)

- Keep the asset's closes. Momentum is the latest close divided by the close 96 of that asset's candles
  earlier (24 hours when no candle is missing), minus 1.
- **Entry:** if the asset is not held, the step index is at most 270, and momentum is above +0.3%, buy 33% of
  total holdings. With three assets this can invest up to about 99% of holdings, spread across whichever
  assets are trending up, and stays in cash when none are.
- **Exit:** if the asset is held and momentum falls below -0.5%, or the close falls 6% below the highest
  close seen while the position was held, sell 100% of the position. (The exit band is wider than the entry
  band on purpose: on the practice window, tightening it to -0.3% exits on noise and costs more in fees
  and missed continuation than it saves.)
- **Eligibility fallback:** an entry needs at least one filled trade of its own to be prize-eligible. If no
  trade has filled by step 250, the bot buys 20% of one asset and sells the whole position on that asset's
  next candle. The fallback is a small state machine tied to that one asset only (it never sells another
  asset's trend position), and if an order does not fill — for example the asset has no candle at the next
  step — it retries on later candles instead of giving up.

## Why this shape

- A 24-hour lookback with a small entry threshold keeps turnover low: on the practice window the bot makes
  9 filled trades, versus hundreds for one-candle momentum, so the 0.3% fee stays a minor cost.
- The score is final BTC times one minus the worst drawdown, so the trailing 6% brake and the cash default
  (no trend, no position) are there to keep the drawdown term shallow while the trend rule is exposed to
  sustained moves, which is where the practice window's gains were concentrated.
- Orders are sized from a mirrored copy of the replay's accounting (BTC balance, quantities, pending fills
  confirmed only on the very next step), so the bot never knowingly orders a buy the replay would reject
  for insufficient BTC, and both grading runs decide identically: the bot is fully deterministic.

## Local measurement (practice window, kit data)

- This strategy: score 1.0425 (final BTC 1.0634, worst drawdown 1.96%, 9 trades), measured by the kit's
  grade-local and matched by an independent re-implementation of the ledger.
- References on the same window: hold (no trades) 1.0000 but prize-ineligible; split buy-and-hold 1.0544
  with a deeper drawdown; one-candle momentum about 0.62.
