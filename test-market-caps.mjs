// Deterministic asset identities for application regression tests only.
export class FixtureMarketCaps {
  async load(instruments, _tickers, asOf) {
    return new Map(instruments.map(p => [p.symbol, {marketCap: 1e12, capTime: asOf, capId: p.baseCoin.toLowerCase(), capStatus: 'Verified'}]));
  }
}
