# Bybit scanner

Bybit spot/perpetual scanner using public market data. No API keys are required.

The default **Scalping paper alerts** workflow is:

Liquid universe → live activity shortlist → explicit long/short setup → fresh spread/depth and cost checks → expiring alert → recorded paper outcome.

1. Choose Spot (long only) or USDT perpetuals (long/short).
2. Enter your paper order size and your actual **taker fee per side, in percent**. Blank fees block alerts; do not enter zero unless your fee is zero.
3. Review the configurable activity, setup and execution rules, then click **Scan market**.
4. Allow 60 uninterrupted seconds for live activity coverage. Prices and best quotes update independently of candle requests.
5. Review candidate reasons, unexpired alerts and recorded outcomes. Export CSV for analysis or JSON for the full assumptions and journal.

Alerts are paper simulations; no orders are placed. The initial 1m breakout / 5m EMA trend profile is an unvalidated screening heuristic. Entry estimates use fresh depth; exits use observed best quotes with fees and do not prove full-size fills. Gaps, pause, restart, reload and market changes interrupt open paper outcomes. Monitoring runs only while the page is open.

Use **Workflow → Snapshot screener** for the previous indicator/filter table. See the [scalping flow and exact rules](SCANNER_REFERENCE.md#scalping-workflow).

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

Run `npm test` for the dependency-free Node regression suites, including live subscriptions, cache scale, setup/execution math, journal lifecycle and controller races. The existing GitHub Actions pipeline runs these tests before deployment.

For the optional complete browser flow test, install Playwright locally (no runtime dependency):

```sh
npm install --no-save --package-lock=false playwright
npx playwright install chromium
npm run test:scalp-browser
```

The browser test uses mocked public market data. It verifies actual page startup, warmup, alerts, outcomes, export, persistence, mobile layout and the snapshot workflow. It is not evidence of trading profitability.
