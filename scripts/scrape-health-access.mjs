/**
 * How the scrape-health probe reaches boards that refuse a CI runner: a local
 * forwarder to a residential proxy, and a throwaway Chrome.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * A proxy on 127.0.0.1 that passes every tunnel on to `upstream` (http://user:pass@host:port)
 * and adds its credentials. The scrapers and Chrome only see the local address, so no log can
 * hold the password; Chrome also has no option for one. `bytes()` is the data used so far.
 */
export async function startForwarder(upstream) {
  // Checked first: the error of new URL() would print the address with its password.
  if (!URL.canParse(upstream)) throw new Error('the proxy address is not a valid URL');
  const { protocol, hostname, port, username, password } = new URL(upstream);
  if (protocol !== 'http:') throw new Error('the proxy must be an http:// address');
  const login = Buffer.from(`${decodeURIComponent(username)}:${decodeURIComponent(password)}`);
  const sockets = new Set();
  let closed = 0;
  const server = http.createServer((_req, res) => res.writeHead(405).end());
  server.on('connect', (req, client, head) => {
    client.on('error', () => client.destroy());
    const refuse = (status, why) => {
      console.error(`proxy: no tunnel to ${req.url}: ${why}`);
      client.end(`HTTP/1.1 ${status} Proxy Refused\r\n\r\n`);
    };
    const connect = http.request({
      host: hostname,
      port: port || 80,
      method: 'CONNECT',
      path: req.url,
      headers: { host: req.url, 'proxy-authorization': `Basic ${login.toString('base64')}` },
      timeout: 30_000,
    });
    connect.on('timeout', () => connect.destroy(new Error('timed out')));
    connect.on('error', (e) => refuse(502, e.code ?? e.message));
    connect.on('connect', (res, socket, first) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        const reason = res.headers['x-webshare-reason'] ?? '';
        return refuse(res.statusCode, `HTTP ${res.statusCode} ${reason}`.trim());
      }
      socket.setTimeout(0);
      sockets.add(socket);
      socket.on('error', () => client.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        closed += socket.bytesRead + socket.bytesWritten;
        client.destroy();
      });
      client.on('close', () => socket.destroy());
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      client.write(first);
      socket.write(head);
      socket.pipe(client).pipe(socket);
    });
    connect.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    bytes: () => [...sockets].reduce((sum, s) => sum + s.bytesRead + s.bytesWritten, closed),
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

/**
 * Run `use(browserUrl)` with a new Chrome, gone afterwards. Its profile is empty and deleted too,
 * unless CHROME_PROFILE names a folder to keep: ZipRecruiter trusts a profile it has seen before.
 */
export async function withChrome(proxyUrl, use) {
  const kept = process.env.CHROME_PROFILE;
  const profile = kept ?? mkdtempSync(join(tmpdir(), 'scrape-health-'));
  const portFile = join(profile, 'DevToolsActivePort');
  rmSync(portFile, { force: true }); // a kept profile still has the last run's
  const chrome = spawn(
    process.env.CHROME_PATH ?? 'google-chrome',
    [
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      // A new profile downloads 40 MB of Chrome's own models from googleapis.com: not through the proxy.
      ...(proxyUrl ? [`--proxy-server=${proxyUrl}`, '--proxy-bypass-list=*.googleapis.com'] : []),
      'about:blank',
    ],
    { stdio: 'ignore' }
  );
  let ended;
  const exit = new Promise((resolve) => {
    chrome.once('error', (e) => resolve((ended = `Chrome did not start: ${e.code} (set CHROME_PATH)`)));
    chrome.once('exit', (code) => resolve((ended = `Chrome ended early (code ${code})`)));
  });
  try {
    let port;
    for (let i = 0; i < 120 && !port && !ended; i += 1) {
      await sleep(250);
      if (existsSync(portFile)) port = readFileSync(portFile, 'utf8').split('\n')[0];
    }
    if (!port) throw new Error(ended ?? 'Chrome did not open its DevTools port within 30 s');
    return await use(`http://127.0.0.1:${port}`);
  } finally {
    chrome.kill();
    await Promise.race([exit, sleep(5000, undefined, { ref: false })]);
    if (!kept) rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
