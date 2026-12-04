// Public RSS stand-ins for the Google News feeds that return empty from this host.
// The browser still parses each feed's XML. Nothing here is copied from another dashboard.
"use strict";
const FEEDS = [
  { category: "crypto", source: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { category: "stocks", source: "CNBC", url: "https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=15839069" },
  { category: "stocks", source: "MarketWatch", url: "https://feeds.marketwatch.com/marketwatch/topstories/" },
  { category: "macro", source: "Federal Reserve", url: "https://www.federalreserve.gov/feeds/press_all.xml" },
  { category: "macro", source: "BBC Business", url: "https://feeds.bbci.co.uk/news/business/rss.xml" },
];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";
async function load(fetchImpl = fetch) {
  const feeds = await Promise.all(FEEDS.map(async feed => {
    const t0 = Date.now();
    try {
      const r = await fetchImpl(feed.url, { headers: { "User-Agent": UA, Accept: "application/rss+xml, application/xml, text/xml, */*" }, redirect: "follow", signal: AbortSignal.timeout(15000) });
      const xml = await r.text();
      if (!r.ok || !xml.includes("<item") && !xml.includes("<entry")) throw new Error("HTTP " + r.status);
      return { ...feed, ok: true, xml, ms: Date.now() - t0 };
    } catch (e) {
      return { ...feed, ok: false, xml: "", error: e.message, ms: Date.now() - t0 };
    }
  }));
  return { fetchedAt: new Date().toISOString(), feeds, source: "public RSS (CoinDesk, CNBC, MarketWatch, Federal Reserve, BBC)" };
}
module.exports = { FEEDS, load };
