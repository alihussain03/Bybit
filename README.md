# Bybit scanner

Bybit spot/perpetual scanner using public market data. No API keys are required.

**Publish online:** follow [Deploy with GitHub Pages](DEPLOYMENT.md). The supplied
GitHub Actions workflow tests the scanner and publishes `dist/` over HTTPS after
each successful push to the repository's default branch. Open the published link
on your computer or phone; your local server does not need to stay running.

The active workflow is [`.github/workflows/deploy-bybit-pages.yml`](.github/workflows/deploy-bybit-pages.yml)
at this repository's root. It tests the scanner before publishing only `dist/`.
The deployment guide covers enabling Pages and opening the site.

**Run locally:** install Node.js 20 or newer, then run `npm start` to open the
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
