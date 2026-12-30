# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**ts-jobspy** is an npm library that scrapes job postings from job boards. It began as a TypeScript port of python-jobspy; as of v3 it is its own project with its own API (see MIGRATION.md). Branches: `main` is the v3+ line, `python-jobspy-parity` preserves the v2 upstream-parity line (critical fixes only), `v1-legacy` is v1.

Indeed, LinkedIn, Glassdoor, Naukri and BDJobs work over plain requests (`WORKING_SITES`; Glassdoor, like Bayt, needs a Node.js built with OpenSSL 3.5+ for its TLS handshake). Bayt is unreliable: the same build got full results on the morning of 2026-12-29, a Cloudflare challenge on every search that afternoon, and full results again the next day. When it refuses a plain request and `browserUrl` is set (and no `proxies`), it is read through that Chrome: a new profile gets one page (30 jobs), then a challenge. ZipRecruiter and Google only answer a real browser and are read through a Chrome the caller starts (`browserUrl`); ZipRecruiter is verified live that way (6 of 6 searches with a kept profile and 40 s between them, 3 of 6 with a new profile each time), and Google is too (6 of 6 searches with a kept profile, after a person answered its CAPTCHA once; this project never solves or bypasses one). An omitted `sites` means Indeed and LinkedIn only (`DEFAULT_SITES`), however many sites work. A bot wall, a redirect off the board's host, or a payload missing its expected data path must be reported as `error`, never as `empty` (see test/wall-detection.test.ts); `empty` is reserved for a genuine zero-match results page. Keep `WORKING_SITES` in `src/options.ts` and the README status table in sync with which scrapers actually work; every board, working or not, belongs in `scripts/scrape-health.expected.json` and the health workflow's matrix (test/scrape-health.test.ts).

Requires Node.js >= 20.18.1 (the floor of the cheerio/undici dependency chain; keep `engines.node` and the README in sync with it).

## Commands

```bash
npm run build          # tsup: bundles src/index.ts to dist/ (CJS + ESM + .d.ts)
npm run lint           # biome check src test (warnings don't fail; errors do)
npm run lint:fix       # biome check --write
npm run format         # biome format --write
npm test               # jest unit tests (test/_custom/ is excluded via testPathIgnorePatterns)
npm test -- test/util.test.ts          # single test file
npm test -- -t "extractSalary"         # tests matching name
npm run test:coverage
npm run test:integration   # live-network tests (test/_custom/integration) - flaky by nature
node scripts/scrape-health.mjs         # live probe of site status vs expectations (needs build)
```

Smoke-test scrapers with a small `scrapeJobs({ sites: [...], ... })` script against `dist/` from an adjacent folder: `../ts-jobspy-unblock` has `live.mjs <site> '<json options>'` and `blive.mjs` (the same through a throwaway Chrome; `--replay file.html` serves a recorded page locally instead of contacting the board). Do not probe Google repeatedly from a personal connection: it starts asking that IP for CAPTCHAs.

## Architecture (v3)

- `src/index.ts` - public API. `scrapeJobs(options)` resolves options, runs one scraper per requested site concurrently with per-site error isolation, flattens each `JobPost` into the public `Job` shape, sorts, optionally dedupes, and returns `{ jobs, meta }` where `meta.sites[]` reports each site's status ('ok' | 'empty' | 'partial' | 'error'), count, duration, per-site `jobsPerSecond`, any error, and `unsupportedOptions` (set options the site could not honor). On `timeoutMs` it aborts in-flight requests and salvages partial results. Internal scraper classes and the `Scraper`/`ScraperInput`/`JobPost` contract are NOT part of the public export surface.
- `src/options.ts` - v3 option types (`ScrapeOptions`) and `resolveOptions()`: strict validation that throws `InvalidInputError` on anything invalid (never silently coerces). Site-scoped options live under `linkedin:` and `google:` keys. `WORKING_SITES` / `UNDER_MAINTENANCE_SITES` are the source of truth for site status.
- `src/result.ts` - result schema: `Job`, `ScrapeResult`, `SiteMeta`.
- `src/dedupe.ts` - cross-site dedupe ('url' exact; 'content' = normalized title+company+location).
- `src/model.ts` - shared internal types/enums: `Site`, `JobType` (multilingual variations), `Country` (Indeed domain mappings), `JobPost`, `ScraperInput`, the abstract `Scraper` contract.
- `src/util.ts` - axios session factory with retry + rotating proxies (`createSession`), HTML→markdown/plain conversion, salary extraction (`extractSalary`, `convertToAnnual`), logger.
- `src/browser-tls.ts` - axios adapter over `node:http2` with a browser's TLS and HTTP/2 settings, for boards that refuse Node's defaults (`createSession({ browserTls: true })`: Glassdoor, Bayt). Pools one session per origin and proxy, and falls back to HTTP/1.1 when the peer does not speak h2.
- `src/browser.ts` - `BrowserTab`: the few DevTools commands needed to read a page in the caller's Chrome over the global `WebSocket` (Node 22+), no dependency. Judge walls by the page URL or missing data, not by `WALL_MARKERS`: a good Google page contains those strings too.
- `src/<site>/` - one directory per board: `index.ts` (implements `Scraper.scrape(input)`), `constant.ts` (headers/queries), `util.ts` (parsers). Cheerio for LinkedIn, Bayt and Google cards; JSON for Indeed, Glassdoor, Naukri, BDJobs and the data ZipRecruiter embeds in its pages.

Adding or fixing a scraper: implement `Scraper` in `src/<site>/`, register in `SCRAPER_MAPPING` in `src/index.ts`, and move the site into `WORKING_SITES` in `src/options.ts` once verified live.

## CI/Publishing

`.github/workflows/ci.yml` runs Biome → jest → build on a Node 22/24/26 matrix for every push/PR to main, and auto-publishes to npm on push to main **only when package.json's version is not yet on the registry** (with npm provenance). A publish E404 means the `NPM_TOKEN` secret is invalid/expired - rotate it in repo secrets.

`.github/workflows/scrape-health.yml` runs daily, one matrix job per board (`fail-fast: false`, so one failing board never stops the others), and a job fails when its board does not answer as `scripts/scrape-health.expected.json` expects; every board is `working: true` there since 2026-12-30. Google, ZipRecruiter and Bayt are read through a throwaway Chrome under xvfb. For these the proxy carries Chrome only: Bayt's first, plain request always goes direct. A board is asked directly first; only when it refuses (`isRefused`) is it asked again (up to 10 times, 3 for the Chrome boards, no new try after 2 MB, every try cut off at 8 MB) through the residential proxy in the `SCRAPE_HEALTH_PROXY_URL` secret (`{session}` in it picks a new exit each time). The proxy plan's data is shared with another live project, so keep the probes small: `proxyBytes` in the report is what a run used. Expect ZipRecruiter and Google to be red most days because they refuse the runner (counts in test/_custom/bugs.md); the error in the job summary tells a wall from a broken scraper. ZipRecruiter does answer a kept Chrome profile on a home connection (`CHROME_PROFILE`), often on the second try. `scripts/scrape-health-access.mjs` holds the forwarder (it adds the credentials, so no log can show them) and the Chrome launcher. An HTTP 429 (`RateLimitException`) without a proxy is retried once after 60s; if still throttled it is a non-failing "rate limited (inconclusive)" warning, since LinkedIn often throttles shared runner IPs. A `partial` result from an expected-working site is a regression unless every interruption was a 429 (dropped cards = parser drift). Verdict logic: `scripts/scrape-health-verdict.mjs`.

## Notes

- Biome is the linter/formatter (`biome.json`); `noConsole`/`noExplicitAny` warn - use `createLogger`, not `console`.
- `test/_custom/bugs.md` tracks known bugs/limitations and live verification results.
- Public API changes must keep README's Options/Result sections and MIGRATION.md accurate.
- Network-layer invariants (all in `createSession`, `src/util.ts`, each with a test): response bodies are capped at 16 MB after decompression; a redirect leaving the scraper's `siteDomain` is refused with an error naming the destination; `caCert` is injected into the TLS hop tunneled through http(s) and SOCKS proxies (the proxy agents only apply it to the proxy hop); non-transient failures (body over cap, refused redirect, cancelled) are never retried. A scraped job link goes through `boardUrl` (https on the board's own domain, else a recorded error), and `toJob` drops any other link field that could run a script or disguise its host (`isWebUrl`; text without a scheme passes). Errors that leave the library keep only name, message, stack, code and cause, because axios and SOCKS errors hold proxy credentials. Untrusted HTML goes through `loadHtml` (full pages) or the converters, which refuse or text-strip markup nested deeper than 256 levels (counted as the HTML parser would build the tree) or longer than 2 million characters before any tree parser sees it; the `html` format's fallback is HTML-escaped text. Every option has a bound (`src/options.ts`), an explicit `null` is rejected, and validation errors are always `InvalidInputError`.
- Stress/fuzz harness: `../ts-jobspy-stress` (outside the repo) runs the built package as a consumer through an intercepting proxy (`mitm.mjs`, uses the public `proxies` + `caCert` options) with replayed real responses, transport abuse (`transport.mjs`), mutation fuzzing (`mutate.mjs`), option fuzzing (`limits.mjs`), load (`load.mjs`), slow origins (`slow.mjs`) and live limits (`live.mjs`). Re-run it after touching the network layer or a parser.
