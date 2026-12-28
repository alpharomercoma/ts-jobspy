/**
 * Proxy credentials must not leave the library: callers log the errors it throws.
 * The proxies here point at a closed local port, so nothing is contacted.
 */
import { inspect } from 'node:util';
import { scrapeJobs } from '../src/index';
import { resolveOptions } from '../src/options';

const SECRET = 's3cretpw';

describe('proxy credentials', () => {
  it.each(['http', 'socks5'])(
    'stay out of a strict-mode error (%s proxy)',
    async (scheme) => {
      const error = (await scrapeJobs({
        sites: 'indeed',
        proxies: `${scheme}://user:${SECRET}@127.0.0.1:9`,
        strict: true,
      }).catch((e) => e)) as AggregateError;
      expect(error).toBeInstanceOf(AggregateError);
      expect(error.errors[0].message).toMatch(/ECONNREFUSED/);
      expect(inspect(error, { depth: 20 }).includes(SECRET)).toBe(false);
      expect(JSON.stringify(error.errors).includes(SECRET)).toBe(false);
    },
    20_000
  );

  it.each([
    `ftp://user:${SECRET}@h`,
    `http://user:${SECRET}%@h`,
    `user:${SECRET}%@h`,
    `10.0.0.1:8080:user:${SECRET}`,
    `http://user:${SECRET}\n@h:99999`,
    `http://user:${SECRET}`,
  ])('stay out of the validation message for %j, which names the entry by position', (bad) => {
    const attempt = () => resolveOptions({ proxies: ['http://ok.test:1', bad] });
    expect(attempt).toThrow(/proxies\[1\]/);
    expect(attempt).not.toThrow(SECRET);
  });
});
