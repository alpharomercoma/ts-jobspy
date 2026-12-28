/**
 * A bot wall or a moved endpoint must surface as an error, never as a clean
 * 'empty' result. Observed live on 2026-09-16: Google answers non-browser
 * clients with HTTP 200 and a JavaScript-required interstitial.
 */

import { GoogleJobsException } from '../src/exception';
import type { ScraperInput } from '../src/model';
import { createSession } from '../src/util';

jest.mock('../src/util', () => {
  const actual = jest.requireActual('../src/util');
  return { ...actual, createSession: jest.fn() };
});

type FakeResponse = { status: number; data: string; request?: { res?: { responseUrl?: string } } };

function fakeSession(response: FakeResponse) {
  const get = jest.fn().mockResolvedValue(response);
  (createSession as jest.Mock).mockReturnValue({ defaults: { headers: {} }, get });
  return get;
}

const input = {
  searchTerm: 'software engineer',
  location: 'San Francisco, CA',
  resultsWanted: 5,
  offset: 0,
} as unknown as ScraperInput;

const GOOGLE_JS_WALL = `<!doctype html><html><head><title>Google Search</title>
<noscript><meta http-equiv="refresh" content="0;url=/httpservice/retry/enablejs?sei=abc123"></noscript>
</head><body><div style="display:block">Please click <a href="/httpservice/retry/enablejs?sei=abc123">here</a> if you are not redirected within a few seconds.</div></body></html>`;

describe('Google: JavaScript wall is an error, not an empty result', () => {
  it('rejects with GoogleJobsException when a 200 page is the enable-JavaScript interstitial', async () => {
    const { Google } = await import('../src/google');
    fakeSession({ status: 200, data: GOOGLE_JS_WALL });
    await expect(new Google({}).scrape(input)).rejects.toThrow(GoogleJobsException);
    await expect(new Google({}).scrape(input)).rejects.toThrow(/JavaScript/);
  });

  it('still resolves empty for a genuine 200 results page with no jobs and no wall markers', async () => {
    const { Google } = await import('../src/google');
    fakeSession({
      status: 200,
      data: '<html><body><div id="search">No results</div></body></html>',
    });
    await expect(new Google({}).scrape(input)).resolves.toMatchObject({ jobs: [] });
  });
});
