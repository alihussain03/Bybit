# Bybit scanner

Bybit spot/perpetual scanner using public Bybit and CoinGecko data. No API keys are required.

The default **Liquidity & market cap** workflow uses four required, editable checks: **$250M circulating market cap**, **10M USDT 24h turnover**, **0.15% maximum spread**, and **100K USDT observed depth on each side within 0.5%**. Momentum, RSI, MACD, RVOL and other indicators do not decide eligibility. Missing, ambiguous or stale cap data excludes the asset; pinned failures show reasons. These checks cannot prevent sharp drops.

The separate **Workflow → Scalping signals** mode retains its existing strategy and history:

Liquid universe → live activity shortlist → explicit long/short setup → fresh spread/depth checks → expiring signal → signal history.

1. Choose Spot (long only) or USDT perpetuals (long/short), review the rules and click **Scan market**.
2. Allow 60 uninterrupted seconds for live activity coverage. Keep the scan running; clicking Scan market again restarts warmup.
3. Check **Active signals** for direction, current entry estimate, stop, target, setup reason and expiry. A **RECHECKING** card is waiting for fresh validation and is not a current signal.
4. Fees are optional. Under **Optional cost settings**, enter your actual taker fee per side, in percent, to include fees in cost and reward/risk checks. With a blank fee, signals clearly show **Fees unverified** and net cost/reward/risk remain unavailable. The reference size defaults to 100 USDT for depth estimates only.
5. All monitored pairs remain visible during warmup and quiet markets. Table values refresh every 2 seconds and row positions stay stable; click **Rank by activity** to reorder them. Live screening and signal checks continue independently. Read the stage counts and row reasons to see why a pair is waiting.
6. Review **Signal history** or export CSV/JSON. History records issued signals and their expiry or withdrawal; it does not create positions, simulate trades, calculate P&L or impose a holding timer.

No orders are placed. The 1m breakout / 5m EMA trend profile is an unvalidated screening heuristic. Entry and cost estimates use observed depth and do not guarantee fills. Signals are withdrawn when live conditions fail, monitoring has a gap, or the scan is paused, restarted, reloaded or switched to another market. Monitoring runs only while the page is open. Old paper records are left untouched in their separate browser storage and are not shown as signal history.

Use **Workflow → Liquidity & market cap** for the default screening table. The cap/liquidity thresholds apply to this snapshot workflow; the scalping strategy keeps its separate rules. See the [scalping flow and exact rules](SCANNER_REFERENCE.md#scalping-workflow).

**Publish online:** follow [Deploy with GitHub Pages](DEPLOYMENT.md). The supplied
GitHub Actions workflow tests the scanner and publishes `dist/` over HTTPS after
each successful push to the repository's default branch. Open the published link
on your computer or phone; your local server does not need to stay running.

The active workflow is [`.github/workflows/deploy-bybit-pages.yml`](.github/workflows/deploy-bybit-pages.yml)
at this repository's root. It tests the scanner before publishing only `dist/`.
The deployment guide covers enabling Pages and opening the site.

**Run locally:** install Node.js 24 LTS, then run `npm start` to open the
scanner at `http://127.0.0.1:8080`.

The [scanner reference](SCANNER_REFERENCE.md) is the maintained guide:

- [Start and use](SCANNER_REFERENCE.md#start-and-use).
- [Markets and API environment](SCANNER_REFERENCE.md#markets-and-api-environment).
- [Controls and defaults](SCANNER_REFERENCE.md#controls-and-defaults).
- [Calculations](SCANNER_REFERENCE.md#calculations).
- [Futures calculations](SCANNER_REFERENCE.md#futures-calculations).
- [Refresh and stream lifecycle](SCANNER_REFERENCE.md#refresh-and-stream-lifecycle).
- [Performance and API handling](SCANNER_REFERENCE.md#performance-and-api-handling).
- [Validation and limitations](SCANNER_REFERENCE.md#validation-and-limitations).
- [Troubleshooting](SCANNER_REFERENCE.md#troubleshooting).

## Verification

Run `npm test` for the dependency-free Node regression suites, including live subscriptions, cache scale, setup/depth/cost math, signal lifecycle and controller races. The existing GitHub Actions pipeline runs these tests before deployment.

For the optional complete browser flow test, install Playwright locally (no runtime dependency):

```sh
npm install --no-save --package-lock=false playwright
npx playwright install chromium
npm run test:scalp-browser
```

The browser test uses mocked public market data. It verifies actual page startup, warmup, signals, withdrawal, export, persistence, mobile layout and the snapshot workflow. It is not evidence of trading profitability.
