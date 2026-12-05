# Bybit scanner reference

Current implementation reference, updated 2026-12-05. This document describes the Bybit scanner at `dist/index.html`. Update it when calculations or behavior change.

## Start and use

For a published website, open its HTTPS link in a browser with internet access;
Node.js is not needed on the visitor's device. See [GitHub Pages deployment](DEPLOYMENT.md).

Local use requires Node.js 20 or newer and a browser with internet access. No npm runtime dependencies are required.

```sh
npm start
```

Open `http://127.0.0.1:8080`. For another port:

```sh
node server.mjs --port 8081 --open
```

The default page opens **Liquidity & market cap**. Set the four required thresholds and click **Scan market**. The defaults are $250M circulating market cap, 10M USDT daily turnover, 0.15% maximum spread, and 100K USDT depth on each side within 0.5% of midpoint. Indicator filters have been removed; indicators remain display context. Choose **Scalping signals** for the separate existing signal strategy and history. Its discovery, activity, setup and execution rules remain separate from these snapshot thresholds. Startup never scans automatically.

The scanner issues rule-based scalping signals and shortlists charts for review. It uses public Bybit data and CoinGecko circulating market caps, needs no API keys, and does not place orders or manage positions. Signals are screening results, not a guarantee of a successful trade.

## Scalping workflow

This mode uses public data only and never submits orders. Its rules are editable starter heuristics, not a validated strategy. Spot supports long setups; USDT perpetuals support long and short setups. Each market keeps separate fee and rule settings.

### Discovery and live activity

Discovery refreshes instruments and rolling 24h turnover every 60 seconds. The default minimum turnover is 10,000,000 USDT. Up to Top N liquid markets are monitored, capped at 50. A signal is withdrawn if its pair leaves this universe. If discovery data becomes more than 120 seconds old, new signals are blocked and active signals are withdrawn.

The public socket subscribes to tickers, level-1 order-book snapshots and trades. Best quotes and prices have exchange timestamps and update independently of historical scans. Server time calibrates browser clock offset. Invalid data, disconnections, large clock corrections and delayed trade packets invalidate coverage. Subscription changes preserve coverage for unchanged pairs; new pairs need 60 seconds after acknowledgements. Missing acknowledgements time out and reconnect.

The live-pair table refreshes its displayed values every 2 seconds. Existing rows keep their positions as activity scores change; **Rank by activity** explicitly reorders them with shortlisted pairs first, without restarting coverage. A new scan resets the display order, departed pairs disappear and new pairs append. Connection and membership changes appear immediately. Internal activity ranking, quote checks, signal expiry and withdrawal keep their original live cadence independently of this display limit.

Activity is the sum of observed trade price × base quantity over the rolling 60-second window. Observed movement is last/first observed trade price minus one, not an exact minute-candle return. Both require a complete window to qualify. Default thresholds are 25,000 USDT activity and 0.05% absolute observed movement. Rank is absolute movement × log10(1 + activity USDT), with a symbol tie-break. The top 10 qualifying pairs (configurable up to 20) receive setup-history checks approximately every 5 seconds after the preceding check finishes. Only those pairs load 1m and 5m histories for new setups; repeated same-cutoff checks reuse cached candles. Existing signals keep their original setup levels and continue receiving depth checks even when they drop out of the top activity rank, provided they still meet activity and universe rules.

### Explicit setup profile

Profile: **closed1m-breakout10-trend5m-signals-v1**.

- Use completed candles only: at least 21 consecutive 1m bars and 100 consecutive 5m bars ending at the current completed cutoff.
- Latest completed 1m volume divided by mean volume of the prior 20 bars must reach the configured RVOL (default 1.5).
- Long: 5m close > EMA9 > EMA21, and latest 1m close exceeds the maximum high of the previous 10 completed 1m bars. Trigger is that prior high.
- Short (perpetuals only): reverse those inequalities; trigger is the prior 10-bar low.
- Stop: minimum low of the latest three completed 1m bars for long, maximum high for short. Target: trigger ± twice trigger-to-stop risk. Actual entry can change the net reward/risk, which is checked separately.
- A setup expires 120 seconds after its evaluated minute candle closes (configurable 10–300 seconds). Entry cannot exceed the trigger by more than 0.5 of the 1m ATR in the setup direction (configurable), lose the breakout, or already pass the target.

These are breakout rules, not an integration of the older standalone 5m pullback profile. Historical gap handling uses the available contiguous recent suffix; full-session VWAP rules remain separate in snapshot mode.

### Signal checks and optional fees

The reference size defaults to 100 USDT for a depth estimate, not a sizing recommendation or a simulated position. Fee is blank by default and optional. Enter an actual per-side taker percentage under **Optional cost settings** to include fees in the checks; explicit zero means a zero-fee assumption. No account keys are requested.

Before a signal is issued or revalidated, both live best quotes and a fresh 200-level REST book must be no more than 5 seconds old. The controller checks activity again after the book request, and rejects expired setups, lost connections or stale universes. Limits default to 0.10% spread, 0.10% slippage per side, 0.35% estimated round-trip cost and 1.2 minimum reward/risk.

The entry estimate walks the asks for a long or bids for a short using the reference USDT amount. The opposite-side depth check uses **the same resulting base quantity**. Insufficient size on either side rejects the signal. Slippage is measured against the book midpoint and already includes spread; spread is not charged twice. With a fee supplied, round-trip cost includes both fee legs. Projected target/stop prices apply the observed exit-side discount/premium to the setup levels for an estimated net reward/risk check. These estimates do not predict future liquidity or guarantee fills.

With no fee supplied, the spread/depth cost alone must fit the cost limit and reward/risk before fees must meet the configured minimum. Signals explicitly say **Fees unverified**. Fee-dependent cost, reward, risk and net reward/risk fields stay null in exported data, rather than claiming zero fees. Supplying fees can therefore reject a signal that passed the before-fee checks.

### Expiring signals and signal history

A signal is issued only after setup and fresh-market checks pass. Failed checks remain visible as waiting reasons and may retry before setup expiry; they do not create history entries. Stable profile/market/symbol/direction/bar IDs prevent duplicate issuance of a retained setup. Only one signal per market and symbol may be active.

**Active signals** appear above the live-pair table. Each card shows long/short direction, current entry estimate, stop, target, trigger, spread, reward/risk, cost-verification status, setup reason, remaining lifetime and a chart link. The entry estimate updates after successful depth rechecks; the original entry estimate stays in history. Stop, target and original expiry stay fixed.

A signal is **current** only while its quote and depth checks are fresh. When depth ages beyond 5 seconds or a refresh fails, its card becomes **RECHECKING**, labels the entry estimate as not current and waits for successful fresh checks. This does not reset expiry. Loss of the breakout, excess spread/chase, reaching the target level, failed depth/cost gates, lost activity/universe eligibility or a quote/monitoring gap withdraws the signal. Reaching the target is not recorded as a winning trade. Pause, restart, reload and market changes also withdraw signals. Once withdrawn or expired, that signal cannot reactivate; a later qualifying candle needs a new setup ID.

**Signal history** records active, expired and withdrawn signals. There are no positions, simulated fills, holding timeouts, wins/losses or P&L. It stores the profile, setup levels, original entry estimate, timestamps, latest check estimates, rule/fee assumptions and withdrawal/expiry reason. Storage key: `bybit-scalp-signals-v1`. The old `bybit-scalp-journal-v1` paper history is neither read nor changed. Settings keys remain `bybit-scalp-settings-v1:spot` and `bybit-scalp-settings-v1:linear`.

History retains at most 1,000 records, removing oldest terminal records first and displaying the removed count. The table shows the latest 50; CSV exports all retained rows and JSON includes full assumptions and checks. Storage failures are shown. Records belong to this browser and origin; there is no cross-device cloud history. Export backups before clearing browser data. Monitoring runs only while the page is open.

The remaining calculation, watchlist and optional-details sections describe **Liquidity & market cap** unless stated otherwise.

## Markets and API environment

The supported environment is **Bybit.com mainnet**:

| Connection | Address |
| --- | --- |
| Public REST | `https://api.bybit.com/v5/market/` |
| Spot WebSocket | `wss://stream.bybit.com/v5/public/spot` |
| Perpetual WebSocket | `wss://stream.bybit.com/v5/public/linear` |

Market eligibility:

- **Spot USDT pairs**: `category=spot`, status `Trading`, quote coin `USDT`, and no contract type.
- **USDT perpetual contracts**: `category=linear`, status `Trading`, quote and settlement coin `USDT`, and contract type `LinearPerpetual`.

Symbols must match the application's uppercase alphanumeric `...USDT` format. Instruments are rediscovered every scan. Spot discovery is non-paginated; linear discovery requests up to 1,000 instruments per page and follows `nextPageCursor`. Repeated cursors are rejected.

**Bybit EU is separate.** The app does not switch to `api.bybit.eu`, merge its catalogue, or establish whether an EU account can trade a displayed instrument. Official guidance identifies an EU hostname and broker restrictions. Browser probes on 2026-11-24 returned different global/EU spot catalogues; the sampled EU linear query returned no instruments. Availability can change. See [Bybit integration guidance](https://bybit-exchange.github.io/docs/v5/guide).

## Controls and defaults

These controls apply to the default liquidity scanner. Saved settings override these defaults independently for each market; the separate scalping workflow retains its existing settings.

| Control | Default | Behavior |
| --- | --- | --- |
| Market | Spot USDT | Switching cancels work, clears results and restores that market's preferences. |
| Indicator timeframe | 5m | Available: 1m, 5m, 15m, 30m, 1h, 4h, 1d and 1w. |
| Universe | Top N | Apply market-cap, turnover and freshness checks, then rank by rolling 24h USDT turnover. Books are checked afterward. |
| Top N | 50 | Integer from 1 to 5,000; all-eligible and watchlist-only modes are also available. |
| Refresh | 60 seconds | 0 means manual; automatic intervals must be at least 5 seconds. |
| Depth distance | 0.5% | Distance on each side of the order-book midpoint. |
| Order estimate | Blank | A positive USDT amount enables slippage calculation. |
| Executed trade flow | Off | Enables public trade subscriptions and rolling 5m imbalance. |
| Minimum market cap | $250,000,000 USD | Required circulating market cap; fully diluted valuation is never substituted. |
| Minimum 24h turnover | 10,000,000 USDT | Required Bybit turnover for the selected pair and market. |
| Maximum spread | 0.15% | Required; authoritative fresh book spread for the final check. |
| Minimum depth each side | 100,000 USDT | Required observed bid depth and ask depth within the configured distance. |
| Watchlist | Empty | Pin a result to save it for the selected market. |

All four screening thresholds must be positive; the maximum spread cannot exceed 100%. Blank, zero, negative or invalid thresholds prevent a scan. Missing, stale or invalid required data excludes the pair. Indicators such as RSI, MACD, RVOL and returns have no screening bounds.

Top N caps the number of pairs sent to book checks after preselection; it does not promise N final matches or backfill pairs rejected by book checks. Active watched pairs are added even outside top N. Unavailable/inactive watched symbols produce a notice.

Pinned pairs remain above other results even when they fail a check, with **Excluded** and the reasons shown in the Screen column. Pinning never changes eligibility. Pair search still applies to pins. Watchlist-only mode scans active pinned symbols.

### Market-cap identity and freshness

The scanner loads CoinGecko's complete coin identity index, resolves Bybit base coins to provider IDs, then requests USD market data for those IDs. An explicit ID map resolves known symbol collisions; other symbols must have exactly one index match. Unknown or ambiguous identities are unavailable. Explicit multiplier-contract aliases apply only to the supported USDT perpetual contracts; the scanner does not guess by stripping digits. Perpetual instruments with a nonempty `symbolType` are excluded from crypto-cap matching: stock, ETF, commodity or unrecognized contract classifications must not inherit a same-symbol token's circulating cap.

Each market response must match its resolved ID and symbol, provide positive circulating supply, price and market cap, and pass a price cross-check against the Bybit ticker (within 20%, accounting for supported contract multipliers). The scanner uses `market_cap`, never fully diluted valuation. These guards reduce symbol mistakes but cannot prove asset identity as strongly as verified contract-address mappings.

CoinGecko's `last_updated` timestamp must be no more than 15 minutes old. Bybit ticker and book timestamps must be no more than 120 seconds old. Timestamps more than 60 seconds in the future are rejected. These checks use the captured Bybit server time plus monotonic elapsed time, so an inaccurate client wall clock does not reject fresh source data. Required timestamps and values are checked again when publishing the snapshot, so long scans may exclude rows that aged while other pairs loaded. Pass describes that published snapshot; the page separately flags aging results.

The complete identity index is cached in memory for 24 hours and market records for five minutes. Cache reuse still rechecks source freshness and price consistency. Public CoinGecko requests are serialized with at least 2.1 seconds between starts, a 15-second timeout, and an HTTP 429 cooldown of at least one minute (or longer when `Retry-After` requires it). Transport/provider failures stop the scan and retain the previous snapshot; no fallback cap or test data is substituted.

## Time and data sources

Each scan captures one Bybit server-time cutoff `T` in milliseconds. A candle is completed only when `closeTime < T`. For intervals from 1m through 1d with duration `d`, the expected latest completed close is `floor(T / d) * d - 1 millisecond`. Weekly boundaries use Monday 00:00 UTC instead of Unix-epoch week alignment.

Histories are deduplicated by opening timestamp and sorted oldest first. Required histories must be contiguous and end at the expected completed candle. Forming candles are excluded.

| Data | Source / time basis |
| --- | --- |
| Displayed price | Ticker `lastPrice`; live-price snapshot captured by the scan. |
| 24h USDT volume | Ticker `turnover24h`; rolling quote turnover, not base quantity. |
| Circulating market cap USD | CoinGecko `market_cap`, with its `last_updated` timestamp and matched asset ID. |
| 1m/5m/15m returns | Completed 1m closes at the common scan cutoff. |
| MACD, RSI, ATR | Completed candles on the selected indicator timeframe. |
| RVOL | Completed 5m base volumes. |
| Daily VWAP | Complete UTC session of completed 1m candles. |
| Spread | Ticker best quotes for preselection, replaced by required book quotes for final eligibility. |
| Depth and slippage | Per-pair REST order-book snapshot. |
| OI | Historical base-coin samples on exact 5m boundaries. |
| Funding | Ticker rate/time and instrument interval metadata. |
| Trade flow and liquidations | Rolling WebSocket windows using event timestamps and the local clock. |

The page identifies Bybit.com, market, indicator timeframe, scan cutoff and ticker timestamp. Market cap and Screen are always visible; cap source time/ID, book time and OI time are optional columns. Sources are not an atomic snapshot: books arrive later than the initial ticker, CoinGecko has its own update time, and streams continue between scans. REST screening freshness and snapshot age use exchange time and monotonic elapsed time. Optional stream rolling windows still depend on an accurate local wall clock.

## Calculations

### MACD, signal and histogram

Using completed closes on the selected timeframe:

```text
MACD = EMA(close, 12) - EMA(close, 26)
Signal = EMA(MACD, 9)
Histogram = MACD - Signal
alpha = 2 / (period + 1)
EMA next = EMA previous + alpha * (value - EMA previous)
```

Each EMA starts from the simple average of its first full period. The signal starts from the first available MACD values. The scanner requires at least 100 contiguous completed candles for this indicator group.

MACD, signal and histogram use raw quote-price units, not percentages of price. Signal and histogram are selectable columns.

### RSI

RSI uses Wilder smoothing over 14 close-to-close changes:

```text
change = close current - close previous
Gain = max(change, 0)
Loss = max(-change, 0)
RS = WilderAverage(Gain, 14) / WilderAverage(Loss, 14)
RSI = 100 - 100 / (1 + RS)
```

Wilder averages start from a simple 14-value mean, then use `average += (value - average) / 14`. With positive gains and no losses, RSI is 100; with neither gains nor losses, RSI is 50. Falling-only history produces 0. The scanner requires at least 100 contiguous completed candles on the selected timeframe.

### ATR percentage

```text
TR = max(high - low, abs(high - previous close), abs(low - previous close))
ATR = WilderAverage(TR, 14)
ATR% = ATR / latest completed close * 100
```

The first supplied candle uses `high - low` because its previous close is outside the supplied history. ATR uses the same Wilder initialization as RSI. The scanner requires at least 100 contiguous completed candles. ATR% describes the selected timeframe; it is not always a 5m measure.

### Daily VWAP and signed distance

VWAP always uses **1m candles**, independently of the indicator timeframe:

```text
Typical price = (high + low + close) / 3
VWAP = sum(Typical price * base volume) / sum(base volume)
VWAP distance% = (latest completed 1m close - VWAP) / VWAP * 100
```

The session anchors at **00:00 UTC of the day containing the latest completed minute**. At exactly midnight, the last completed minute belongs to the preceding day's session. After the first new-day minute closes, the session resets.

The complete session must contain valid prices, nonnegative base volumes and positive total volume. Gaps, insufficient history or zero total volume produce unavailable. This is an HLC3 candle approximation, not a tick-by-tick execution VWAP. Positive distance means above VWAP; negative means below.

### Short-term returns

Let `C0` be the latest completed 1m close and `Cn` the completed close exactly `n` minutes earlier:

```text
Return(n)% = (C0 / Cn - 1) * 100
n = 1, 5 or 15
```

At least 16 contiguous completed 1m candles ending at the expected cutoff are required. Changing indicator timeframe does not change these windows. Returns do not use the displayed live ticker price.

### Five-minute relative volume

```text
Baseline = mean(base volumes of the preceding 20 completed 5m candles)
RVOL = latest completed 5m base volume / Baseline
```

The measured candle is excluded from its own baseline. The latest 21 completed 5m candles must be contiguous. Insufficient history, invalid volume or a zero baseline produces unavailable. A genuinely zero-volume measured candle with a positive baseline produces 0. Values are displayed as multiples, such as 0.8, 1.5 or 3.0 times baseline.

### Bid/ask spread

```text
Midpoint = (best ask + best bid) / 2
Spread% = (best ask - best bid) / Midpoint * 100
```

Bid must be positive and ask must be at least bid. Missing/invalid quotes produce unavailable, not zero. Every candidate requires a fresh order book, and its spread is authoritative. Earlier ticker spread does not exclude a pair before the book arrives. Failed books cannot pass using older ticker quotes.

### Bid and ask depth

For configured distance `b` percent from midpoint `M`:

```text
Bid boundary = M * (1 - b / 100)
Ask boundary = M * (1 + b / 100)
Bid depth USDT = sum(price * quantity) for bids at or above Bid boundary
Ask depth USDT = sum(price * quantity) for asks at or below Ask boundary
```

The request returns up to **200 levels per side**. If the returned book does not extend through the requested boundary, the amount is marked as a lower bound with a greater-than-or-equal prefix. Minimum depth requires **both** returned side amounts to meet the threshold; a lower bound is sufficient if it already meets that threshold.

Books are required for every cap/turnover-qualified candidate and watched pair, even when book columns are hidden. Both sides must meet the minimum observed depth.

### Estimated buy and sell slippage

For entered USDT amount `Q > 0`, consume asks for the buy estimate and bids for the sell estimate. Each level contributes at most `price * quantity` USDT; partially consuming a level contributes its corresponding fractional base quantity.

```text
Average execution price = Q / total base quantity consumed
Buy slippage% = (Average execution price / Midpoint - 1) * 100
Sell slippage% = (1 - Average execution price / Midpoint) * 100
```

The sell amount represents **target USDT proceeds**, not a fixed holding quantity. If the returned book cannot provide `Q`, show **Insufficient depth** without a numeric estimate. Blank/zero order amount leaves estimates unavailable.

Estimates are snapshots relative to midpoint. They include spread but exclude fees, later book changes, latency and market impact.

## Futures calculations

Futures columns are hidden for spot. Spot makes no futures requests or liquidation subscriptions.

### Open interest

OI comes from `/open-interest`, using `intervalTime=5min`, up to 10 historical samples and the scan cutoff as `endTime`. Values are **base-coin quantity**, such as BTC for BTCUSDT, representing the API's sum of both sides.

```text
t = floor(scan cutoff / 5 minutes) * 5 minutes
OI = openInterest sample at t
OI 5m change% = (OI(t) / OI(t - 5 minutes) - 1) * 100
OI 15m change% = (OI(t) / OI(t - 15 minutes) - 1) * 100
```

Exact timestamps must exist and the earlier denominator must be positive. Missing expected samples produce unavailable; another timestamp is not substituted. Publication delays can leave OI unavailable temporarily. Changes do not use price-driven USDT notional. An OI sample-time column is available.

OI history loads only when an OI/value/change/time column is visible and the pair is shortlisted or watched. See [Bybit OI units](https://bybit-exchange.github.io/docs/v5/market/open-interest).

### Funding

```text
Funding rate% = ticker fundingRate * 100
Funding interval hours = instrument fundingInterval / 60
Next funding time = ticker nextFundingTime, displayed in UTC
```

The interval comes from instrument metadata; eight hours is not assumed universally. Missing fields remain unavailable.

### Long and short liquidations

The documented `allLiquidation.SYMBOL` stream supplies counts over a rolling **5 minutes**:

- `S=Buy`: a long position was liquidated; increment the long count.
- `S=Sell`: a short position was liquidated; increment the short count.

Counts represent received **events**, not unique traders, unique positions, base volume or USDT notional. Stream `p` is a bankruptcy price; `p * v` is not exposed as a liquidation-notional column. See [Bybit liquidation semantics](https://bybit-exchange.github.io/docs/v5/websocket/public/all-liquidation).

Zero counts are published only after complete monitoring coverage. Warmup, disconnection, unknown symbols or incomplete coverage produce unavailable.

## Optional executed trade flow

Enable **Executed trade flow** to subscribe to `publicTrade.SYMBOL`. Its `S` field is the taker side. For a rolling **5-minute** window:

```text
Trade USDT value = trade price * base quantity
Buy volume = sum(USDT value where taker side is Buy)
Sell volume = sum(USDT value where taker side is Sell)
Trade flow% = (Buy volume - Sell volume) / (Buy volume + Sell volume) * 100
```

Values range from -100% to +100%. Zero total executed volume produces unavailable. This measures executed trades, not resting order-book imbalance. Trade IDs deduplicate repeated trade messages. A complete monitored window is required.

## Screening, table and exports

All four checks are required and inclusive. A pair qualifies only when its circulating market cap and turnover meet their minimums, its spread is at or below the maximum, and both observed book sides meet the depth minimum. Required values must be valid and fresh. Unknown, ambiguous or unavailable cap data excludes the pair. Missing candle indicators do not affect eligibility.

| Metric | Required check |
| --- | --- |
| Circulating market cap USD | Minimum |
| 24h USDT turnover | Minimum |
| Spread% | Maximum |
| Depth USDT | Minimum on each side |

Depth distance, top-N count and refresh interval are configuration parameters. Price returns, RSI, MACD, ATR, RVOL, VWAP, funding, OI and stream metrics are informational only. Removed indicator-filter fields in old saved preferences are ignored.

Default columns: pair, Screen, market cap USD, ticker price, 1m%, 5m%, 15m%, spread%, 24h USDT volume, bid depth, ask depth, pin and chart. Pair, Screen and market cap remain visible. The column chooser adds the other indicator, source, slippage, trade-flow and futures metrics. Header tooltips explain metrics.

Click headings to sort. Pinned rows remain first and unavailable sort values remain last. Default sort is descending 24h turnover. Search, sorting and column visibility operate without issuing a scan. Thresholds and optional data-fetch requirements apply on the next scan; enabling a detail column may show unavailable until then. The page displays the thresholds used for the published snapshot.

CSV follows visible rows, search, order and selected metric columns. It also preserves the screening result, threshold settings, market-cap source, source timestamp and matched asset ID even when optional source columns are hidden. Observed turnover, spread, both depth amounts, depth-completeness flags and book timestamp are always exported as screening evidence. It includes exchange, market, indicator timeframe, cutoff, ticker timestamp, pinned state and warnings. Numeric missing metrics are blank; structured depth/slippage fields use displayed availability or lower-bound labels. The app does not create a persistent scan-history journal.

TradingView uses `BYBIT:SYMBOL` for spot and `BYBIT:SYMBOL.P` for perpetuals. Intervals match the selected timeframe, including `D` and `W`.

## Watchlists and saved settings

Preferences, thresholds, visible columns and watched symbols persist in browser local storage:

| Market | Storage key |
| --- | --- |
| Spot | `range-bybit-v3:spot` |
| USDT perpetuals | `range-bybit-v3:linear` |

When v3 preferences do not exist, the corresponding v2 watchlist, columns and general settings are restored. All four screening thresholds reset to the new defaults; obsolete indicator-filter fields are ignored. Subsequent saves use v3. Invalid saved screening values also fall back to defaults.

Markets do not share watchlists or thresholds. Storage belongs to the browser profile and HTTP origin: changing hostname or port changes the scope. Results, cached candles, cap caches and stream events are not persisted. Storage failures are reported on the page.

## Refresh and stream lifecycle

A scan validates required thresholds, captures Bybit time, discovers instruments and tickers, resolves circulating caps and selects top N after cap/turnover checks. Every candidate then receives authoritative book-spread and depth checks. Candle metrics are informational. Required freshness is rechecked before publishing. A completed snapshot is published after workers settle. The scan button is disabled while running, and overlapping scans are rejected.

Automatic refresh waits the configured interval **after completion**, not on a fixed start-to-start schedule. Pause cancels requests, clears the next timer, closes streams and resets coverage. Resume or Scan market starts a new scan. Switching markets cancels work and resets coverage. Leaving the page stops monitoring.

**Monitoring runs only while the application is running.** There is no service monitoring after the page/application closes. Browser background throttling can delay timers.

One public socket monitors at most **50** shortlisted/watched symbols, watched first, then descending 24h turnover with a symbol tie-break. Worker completion order does not change this selection. Spot opens it only when trade flow is enabled; perpetual monitoring also subscribes to liquidations. Other pairs retain REST metrics but stream metrics are unavailable.

Topics are deduplicated and sent in batches of ten. Subscription changes use the existing connection. Every batch in a membership update must be acknowledged before newly monitored pairs start their five-minute warmup. Unchanged pairs retain their events and coverage throughout the update; removed pairs are discarded immediately. Rapid changes are reconciled to the latest selection after outstanding acknowledgements. Reconnects, gaps over 45 seconds and recognized incomplete events reset coverage. Heartbeats run every 20 seconds; silent sockets are closed and disconnected sockets retry after 3 seconds. Unknown symbols never receive fabricated zero counts. The same market and trade-flow option preserve a socket across shortlist changes. Market or trade-flow mode changes, disconnections and pauses still reset coverage. Reconnects subscribe to the latest selected symbols. Stream-driven table redraws are limited to once per 250ms and continue during REST scans. Periodic freshness checks also continue during scans, so disconnected or stale streams show unavailable values while scan progress and the preceding completed REST snapshot are preserved.

Status reports processed/total coverage, candle failures, matches, elapsed time, last successful snapshot update and stream state. A successful snapshot may still have unavailable metrics: inspect warnings and row tooltips. Snapshot age uses exchange time plus monotonic elapsed time, starting with the oldest cutoff/ticker timestamp; over two minutes is marked stale. Stream silence over 45 seconds is marked stale separately. Displayed snapshot age and its stale warning remain visible during ongoing scans; the refresh interval is still a wait after scan completion, not a guarantee of quote freshness.

Scan-wide failures and cancellation retain the preceding snapshot and its original thresholds. Individual candle-timeframe failures leave those indicators unavailable without discarding other histories. Even all-candle failure does not reject fresh cap/liquidity results. A failed book excludes the affected pair, with pins clearly labeled.

## Performance and API handling

Four pair workers share at most four in-flight REST requests. Starts are globally spaced by at least 125ms. Requests have a 15-second timeout and support cancellation.

Completed candles are cached by market, symbol and timeframe. The app declares its active universe so scans retain the full working set rather than evicting it at 400 histories. A declared universe exceeding 2,000 histories or an estimated 1,000,000 cached candles is rejected before loading; reduce the universe when that message appears. Standalone callers without a declared universe retain the older 400-history fallback. Each retains up to 1,740 candles for the 1m session loader or 300 for another interval. Valid same-cutoff history avoids a request. Advancing scans request only new bars when possible; invalid/gapped histories or long gaps reload. UTC-session backfill uses pages of up to 1,000 candles. Reloading clears the cache. Time, instruments and tickers still refresh every scan.

HTTP 429 and Bybit codes 10006/10429 receive up to three total attempts with exponential delays. HTTP 429 respects a numeric `Retry-After` when supplied. HTTP 403 starts a ten-minute request cooldown because it may indicate regional access or IP limiting. Exhausted rate limits stop the scan and cancel workers. No alternative host is silently substituted.

Historical measurement of the earlier scanner without market-cap checks, on 2026-11-24 with 10 spot pairs and default columns: cold scan **6.35s / 33 requests**; immediate same-cutoff repeat **2.32s / 3 requests**. These are observations, not promised durations. Larger universes, new candle boundaries, additional timeframes, detail columns and network conditions increase work.

## Validation and limitations

```sh
npm test
```

For browser checks, start the server and make the Node.js `playwright` package and a supported browser available, then run:

```sh
npm run test:browser
```

For another running port:

```sh
node bybit-browser-tests.mjs --base-url http://127.0.0.1:8093
```

The browser runner first imports installed Playwright, then supports `PLAYWRIGHT_MODULE_PATH` pointing to its module entry file. It can use a Chromium installation or Chrome; `--browser-channel chrome` explicitly selects Chrome. These are test dependencies only; running the scanner requires no npm runtime packages.

Tests cover indicator references, completed candles, return windows, RVOL baseline exclusion, UTC VWAP, spread/depth/slippage, OI samples, required cap/liquidity thresholds, market isolation and chart intervals. Stream tests cover batch acknowledgements, trade deduplication, liquidation sides, warmup, gaps/staleness, reconnects and missing sizes, plus retained-pair coverage, rapid subscription changes and reconnect selection. Filter regressions cover authoritative book spread, book failure, missing ticker quotes and stable monitoring selection. Page regression tests cover disconnects, queued redraws, live updates and silent-stream expiry during pending scans, including preservation of scan progress and completed REST snapshots. Performance tests cover concurrency/pacing, cache equivalence, incremental updates, midnight reset, incomplete-history recovery and cancellation. Browser tests cover startup, market switching, persistence, detail loading, CSV, timeframes, refresh/pause and mobile layout. Market-cap tests cover conservative identities, source freshness, non-crypto contracts, cache/rate handling and outages. Browser checks also cover default workflow selection, cap-before-top-N, hidden-column mandatory books, excluded pins, CSV evidence, legacy settings, local-clock skew and cap-provider failures. Fixtures remain test-only.

Live browser checks on 2026-11-24 succeeded for spot and perpetual scans, including candles, tickers, books, slippage inputs, OI and funding. Public trade and all-liquidation subscriptions were acknowledged. A full uninterrupted five-minute live window was **not** tested; its rules were tested deterministically. Endpoint access, catalogues and history availability can change.

Limits include external CoinGecko availability/rate limits, ambiguous assets excluded from cap matching, 200-level books, 50 streamed symbols, insufficient new-listing history, delayed OI publication, finite-history indicator seeds that may differ from chart platforms, and quotes aging during long scans. Metrics are screening context, not execution guarantees.

## Source map

| File | Responsibility |
| --- | --- |
| `dist/index.html` | Main Bybit page and metric explanations |
| `dist/bybit.css`, `dist/style.css` | Styling |
| `dist/market-cap.mjs` | CoinGecko identity matching, circulating caps, cache and rate handling |
| `dist/liquidity-screen.mjs` | Mandatory cap/liquidity thresholds and freshness |
| `dist/bybit-app.mjs` | Preferences, workers, optional details, table, refresh and CSV |
| `dist/bybit-api.mjs` | Requests, rate handling, discovery and candle cache |
| `dist/bybit-metrics.mjs` | Returns, RVOL, liquidity, OI, filters, flow and chart links |
| `dist/core.mjs` | Candle normalization, intervals, EMA, MACD, Wilder RSI and ATR |
| `dist/vwap.mjs` | UTC-session validation and HLC3/base-volume VWAP |
| `dist/bybit-stream.mjs` | Subscriptions, rolling events, warmup and reconnects |
| `server.mjs` | Local static server on loopback |
| `bybit-tests.mjs` | Metric and stream regressions |
| `bybit-stream-tests.mjs` | Incremental subscriptions and per-pair coverage |
| `bybit-filter-tests.mjs` | Book spread filtering and stable monitoring selection |
| `bybit-app-tests.mjs` | Stream rendering and snapshot age during scans |
| `bybit-performance-tests.mjs` | Concurrency, cache and cancellation checks |
| `bybit-browser-tests.py` | Browser integration checks |
| `package.json` | Run and verification commands |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Page fails through `file://` | Start the HTTP server; modules need a suitable origin. |
| Port in use | Choose another `--port`; preferences are scoped to that origin. |
| Slow scan | Reduce top N, retain the warm cache and enable only needed details. |
| No matches | Check all four required thresholds and cap coverage; unknown/stale data cannot qualify. Search can hide pins. |
| Liquid pairs but zero scalping candidates | Read the connected → ready (60s) → turnover → movement → shortlist counts. All monitored pairs remain visible with a warmup countdown or rejection reason. Keep the scan running; restarting resets coverage. Default activity rules require 25,000 USDT observed turnover and 0.05% absolute movement in 60 seconds. |
| Scalping candidates but zero signals | Read the row's setup or execution reason. The latest completed 1m candle must meet RVOL and breakout rules with an aligned 5m trend; spot is long only. Fresh quote/depth checks and sufficient reward/risk are also required. Fees are optional; a blank fee leaves net costs unverified. A quiet market may produce no qualifying signal. |
| VWAP unavailable | Complete 1m UTC-session history and positive volume are required. |
| OI unavailable | Select an OI column and scan; exact samples may not yet be published. |
| Depth has a lower-bound prefix | The returned book does not cover the full configured band. |
| Stream warming up | Allow five uninterrupted minutes after all acknowledgements; gaps restart it. |
| HTTP 403 / rate limit | Read the notice, wait for cooldown and check regional availability. |
| Old results after an error | Previous results are retained; inspect timestamps and warnings. |
| Missing preferences | Confirm browser profile, hostname, port and storage access. |

## Scalping implementation and validation (2026-12-04)

- `dist/bybit-live.mjs`: exchange-timestamped prices/quotes, 60s activity, bounded per-event expiry and incremental subscriptions.
- `dist/scalp-engine.mjs`: closed-candle setup rules, optional fee/depth/cost gates and persistent signal history.
- `dist/scalp-app.mjs`: liquid discovery, ranking, shortlisted candle checks, signal revalidation and history UI.
- `bybit-history-tests.mjs`: 250-pair cache reuse, history gaps, budgets and cancellation.
- `bybit-live-tests.mjs`, `bybit-stream-performance-tests.mjs`: snapshot/delta semantics, stale timestamps, acknowledgements, membership, rolling expiry and bounded work at 150,000 retained events.
- `scalp-engine-tests.mjs`, `scalp-app-tests.mjs`: setup math, costs, freshness/depth failure, retries, deduplication, signal expiry/withdrawal, revalidation, persistence and cancellation races.
- `bybit-app-failure-tests.mjs`: independent timeframe failures, total-failure retention and immediate manual resume.
- `scalp-browser-tests.mjs`: actual Chrome page flow with mocked REST/WebSocket data, signals with blank fees, target-level withdrawal without P&L, JSON export, reload, mobile layout and snapshot mode. Optional Playwright install instructions are in README.

An 85-second public-feed check during the zero-candidate investigation monitored 26 spot and 50 perpetual pairs. All reached complete 60s coverage without activity resets; its final sample had 7 spot and 25 perpetual pairs passing the default activity gates, before the 10-pair shortlist cap. Live Chrome checks also retained complete coverage through the automatic universe refresh and displayed per-pair rejection reasons without page errors. These short samples validate the live subscription/activity path, not sustained uptime, entry frequency or profitability. Deterministic tests and browser simulations cover quiet-market visibility, filter counts, setup rejection reasons and the signal lifecycle. Entry and cost estimates omit future depth changes, queue priority and actual fill uncertainty.
