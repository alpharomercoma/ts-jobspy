/** The daily health check: every board is in it, and its proxy forwarder keeps the password to itself. */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { UNDER_MAINTENANCE_SITES, WORKING_SITES } from '../src/options';
import { startProxy } from './helpers/proxies';

const ROOT = path.join(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

test('every board has a job of its own and fails the run when it breaks', () => {
  const boards = [...WORKING_SITES, ...UNDER_MAINTENANCE_SITES].sort();
  const { sites } = JSON.parse(read('scripts/scrape-health.expected.json'));
  expect(Object.keys(sites).sort()).toEqual(boards);
  const matrix = /^ +site: \[(.+)\]$/m.exec(read('.github/workflows/scrape-health.yml'))?.[1];
  expect(matrix?.split(', ').sort()).toEqual(boards);
  expect(Object.values(sites)).toEqual(boards.map(() => ({ working: true })));
});

test('tells a refusal from other errors, and fails a board that a proxy cannot reach either', () => {
  // ES modules again: ask a Node of its own.
  const script = `
    import { isDeadAddress, isRefused, verdictFor } from ${JSON.stringify(path.join(ROOT, 'scripts/scrape-health-verdict.mjs'))};
    const error = (errorMessage, more) => ({ status: 'error', errorMessage, ...more });
    const limited = { errorName: 'RateLimitException' };
    console.log(JSON.stringify({
      refused: ['Glassdoor responded with status code 403', 'LinkedIn responded with HTTP 429 (blocked for too many requests)',
        'ZipRecruiter showed a challenge page instead of results', 'Google asked for a CAPTCHA or consent'].map((m) => isRefused(error(m))),
      other: ['Chrome did not start: ENOENT', 'indeed: scrape aborted after 60000ms timeout', 'Bayt: failed to extract any jobs',
        'Naukri response shape is unrecognized: jobDetails is missing (schema changed or request blocked)'].map((m) => isRefused(error(m))),
      dead: ['the proxy refused the tunnel (HTTP 502)', 'LinkedIn responded with status code 502', 'the browser could not open the page: net::ERR_TUNNEL_CONNECTION_FAILED',
        'Bayt: failed to extract any jobs'].map((m) => isDeadAddress(error(m))),
      direct: verdictFor(error('HTTP 429', limited), { working: true }).kind,
      proxied: verdictFor(error('HTTP 429', { ...limited, proxyTries: 10 }), { working: true }).kind,
    }));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  });
  expect(JSON.parse(out)).toEqual({
    refused: [true, true, true, true],
    other: [false, false, false, false],
    dead: [true, true, true, false],
    direct: 'rate-limited',
    proxied: 'regression',
  });
});

describe('proxy forwarder', () => {
  let child: ChildProcess;
  let output = '';

  /** The forwarder is an ES module, which jest cannot load: run it in a Node of its own. */
  async function forwardTo(upstream: string, maxBytes = 1e6): Promise<number> {
    output = '';
    child = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { startForwarder } from ${JSON.stringify(path.join(ROOT, 'scripts/scrape-health-access.mjs'))};
       console.log((await startForwarder(process.argv[1], Number(process.argv[2]))).url);`,
      upstream,
      String(maxBytes),
    ]);
    child.stderr?.on('data', (data) => {
      output += data;
    });
    const [line] = await once(child.stdout as NodeJS.ReadableStream, 'data');
    return Number(new URL(String(line).trim()).port);
  }

  /** Open a tunnel through the forwarder and return everything it answers. */
  async function ask(port: number, target: number): Promise<string> {
    const socket = net.connect(port, '127.0.0.1');
    socket.write(`CONNECT 127.0.0.1:${target} HTTP/1.1\r\nHost: 127.0.0.1:${target}\r\n\r\n`);
    let answer = '';
    socket.on('data', (data) => {
      if (!answer) socket.write('GET / HTTP/1.1\r\nHost: board\r\nConnection: close\r\n\r\n');
      answer += data;
    });
    await once(socket, 'close');
    return answer;
  }

  afterEach(() => {
    child.kill();
  });

  test('tunnels to the board with the credentials added', async () => {
    const board = http.createServer((_req, res) => res.end('jobs')).listen(0, '127.0.0.1');
    await once(board, 'listening');
    const proxy = await startProxy();
    try {
      const port = await forwardTo(proxy.url.replace('://', '://user-7:p%40ss@'));
      expect(await ask(port, (board.address() as AddressInfo).port)).toMatch(/ 200 [\s\S]*jobs/);
      expect(proxy.logins).toEqual([`Basic ${Buffer.from('user-7:p@ss').toString('base64')}`]);
    } finally {
      proxy.close();
      board.close();
    }
  });

  test('stops for good once it has carried its limit', async () => {
    const board = http.createServer((_req, res) => res.end('x'.repeat(50_000)));
    await once(board.listen(0, '127.0.0.1'), 'listening');
    const proxy = await startProxy();
    try {
      const port = await forwardTo(proxy.url.replace('://', '://u:p@'), 10_000);
      const target = (board.address() as AddressInfo).port;
      await ask(port, target);
      expect(output).toContain('data limit');
      expect(await ask(port, target)).toMatch(/^HTTP\/1\.1 509 /);
      expect(proxy.connects).toHaveLength(1);
    } finally {
      proxy.close();
      board.close();
    }
  });

  test('lets go of the proxy when the client leaves before the tunnel is up', async () => {
    const proxy = http.createServer().listen(0, '127.0.0.1');
    const asked = once(proxy, 'connect'); // never answered
    await once(proxy, 'listening');
    try {
      const port = await forwardTo(`http://u:p@127.0.0.1:${(proxy.address() as AddressInfo).port}`);
      const client = net.connect(port, '127.0.0.1');
      client.write('CONNECT board:443 HTTP/1.1\r\nHost: board:443\r\n\r\n');
      const [, upstream] = (await asked) as [unknown, net.Socket];
      const released = once(upstream.resume(), 'close');
      upstream.on('end', () => upstream.end());
      client.destroy();
      await released;
      expect(output).toBe('');
    } finally {
      proxy.close();
    }
  }, 5000);

  test('a refusal by the proxy is passed on without the credentials', async () => {
    const reasons = ['bandwidthlimit', 'secret', 'acct'];
    const proxy = http.createServer().listen(0, '127.0.0.1');
    proxy.on('connect', (_req, socket) =>
      socket.end(`HTTP/1.1 402 Payment Required\r\nX-Webshare-Reason: ${reasons.shift()}\r\n\r\n`)
    );
    await once(proxy, 'listening');
    try {
      const port = await forwardTo(
        `http://acct:secret@127.0.0.1:${(proxy.address() as AddressInfo).port}`
      );
      for (const _ of [...reasons]) expect(await ask(port, 1)).toMatch(/^HTTP\/1\.1 402 /);
      expect(output).toContain('HTTP 402 bandwidthlimit');
      expect(output).not.toMatch(/acct|secret/);
    } finally {
      proxy.close();
    }
  });
});
