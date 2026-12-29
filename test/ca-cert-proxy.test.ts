/**
 * caCert must apply to the TLS connection to the target host when the request
 * is tunneled through an http proxy (README: caCert covers direct HTTPS and
 * http(s) proxies). https-proxy-agent only applies its constructor options to
 * the proxy hop, so without extra care the tunneled TLS uses the system store
 * and a custom CA is silently ignored.
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createSession } from '../src/util';
import { startProxy, startSocks, startTlsProxy } from './helpers/proxies';

const TLS_DIR = path.join(__dirname, 'fixtures', 'tls');
const CA = path.join(TLS_DIR, 'ca.pem');

/** An origin that only our test CA can vouch for. */
function startOrigin(): Promise<{ port: number; close: () => void }> {
  const server = https.createServer(
    {
      key: fs.readFileSync(path.join(TLS_DIR, 'server.key')),
      cert: fs.readFileSync(path.join(TLS_DIR, 'server.pem')),
    },
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('tunneled ok');
    }
  );
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({ port: (server.address() as AddressInfo).port, close: () => server.close() })
    )
  );
}

describe('caCert for the TLS hop to an https:// proxy', () => {
  let plainOrigin: http.Server;
  let plainPort: number;
  let tlsProxy: Awaited<ReturnType<typeof startTlsProxy>>;

  beforeAll(async () => {
    plainOrigin = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('plain ok');
    });
    await new Promise<void>((resolve) => plainOrigin.listen(0, '127.0.0.1', () => resolve()));
    plainPort = (plainOrigin.address() as AddressInfo).port;
    tlsProxy = await startTlsProxy();
  });

  afterAll(() => {
    plainOrigin.close();
    tlsProxy.close();
  });

  it('trusts the custom CA for the proxy connection when the target is plain http', async () => {
    const session = createSession({ proxies: [tlsProxy.url], caCert: CA });
    const response = await session.get(`http://127.0.0.1:${plainPort}/`);
    expect(response.status).toBe(200);
    expect(response.data).toBe('plain ok');
  });

  it('rejects the proxy certificate without caCert', async () => {
    const session = createSession({ proxies: [tlsProxy.url] });
    await expect(session.get(`http://127.0.0.1:${plainPort}/`)).rejects.toThrow(
      /certificate|self.signed/i
    );
  });
});

describe('caCert through a SOCKS5 proxy', () => {
  let origin: Awaited<ReturnType<typeof startOrigin>>;
  let socks: Awaited<ReturnType<typeof startSocks>>;

  beforeAll(async () => {
    origin = await startOrigin();
    socks = await startSocks();
  });

  afterAll(() => {
    origin.close();
    socks.close();
  });

  it('trusts the custom CA for the TLS connection made through the SOCKS tunnel', async () => {
    const session = createSession({ proxies: [socks.url], caCert: CA });
    const response = await session.get(`https://127.0.0.1:${origin.port}/`);
    expect(response.status).toBe(200);
    expect(response.data).toBe('tunneled ok');
    expect(socks.connects).toContain(origin.port);
  });

  it('still rejects an untrusted origin through SOCKS when no caCert is given', async () => {
    const session = createSession({ proxies: [socks.url] });
    await expect(session.get(`https://127.0.0.1:${origin.port}/`)).rejects.toThrow(
      /certificate|self.signed/i
    );
  });
});

describe('caCert through an http proxy', () => {
  let origin: Awaited<ReturnType<typeof startOrigin>>;
  let proxy: Awaited<ReturnType<typeof startProxy>>;

  beforeAll(async () => {
    origin = await startOrigin();
    proxy = await startProxy();
  });

  afterAll(() => {
    origin.close();
    proxy.close();
  });

  it('trusts the custom CA for the tunneled TLS connection', async () => {
    const session = createSession({ proxies: [proxy.url], caCert: CA });
    const response = await session.get(`https://127.0.0.1:${origin.port}/`);
    expect(response.status).toBe(200);
    expect(response.data).toBe('tunneled ok');
    // The request really went through the proxy, not directly.
    expect(proxy.connects).toContain(origin.port);
  });

  it('accepts an uppercase proxy scheme', async () => {
    // Validation accepts HTTP://; the session must not mangle it into
    // http://HTTP://... when it builds the agent.
    const session = createSession({
      proxies: [proxy.url.replace('http://', 'HTTP://')],
      caCert: CA,
    });
    const response = await session.get(`https://127.0.0.1:${origin.port}/`);
    expect(response.status).toBe(200);
    expect(response.data).toBe('tunneled ok');
  });

  it('still rejects an untrusted origin when no caCert is given', async () => {
    const session = createSession({ proxies: [proxy.url] });
    await expect(session.get(`https://127.0.0.1:${origin.port}/`)).rejects.toThrow(
      /certificate|self.signed/i
    );
  });
});
