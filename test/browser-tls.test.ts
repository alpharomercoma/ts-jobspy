/**
 * The browser-TLS transport: HTTP/2 with a Chrome-like handshake, for boards
 * whose edge rejects Node's default one (Glassdoor, Bayt). It replaces axios's
 * HTTP/1 adapter, so every network-layer invariant createSession promises has to
 * hold here too: body cap, redirect policy, caCert (also through proxies),
 * deadline, and prompt cancellation.
 */
import fs from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { supportsBrowserTls } from '../src/browser-tls';
import { createSession } from '../src/util';
import { startProxy, startSocks, startTlsProxy } from './helpers/proxies';

const TLS_DIR = path.join(__dirname, 'fixtures', 'tls');
const CA = path.join(TLS_DIR, 'ca.pem');
const KEY = fs.readFileSync(path.join(TLS_DIR, 'server.key'));
const CERT = fs.readFileSync(path.join(TLS_DIR, 'server.pem'));

// Node 20 links OpenSSL 3.0, which has no X25519MLKEM768: only the refusal
// can be tested there.
const onSupported = supportsBrowserTls() ? describe : describe.skip;

type Handler = (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => void;

interface Origin {
  url: string;
  port: number;
  sessions: () => number;
  live: Set<http2.ServerHttp2Session>;
  close: () => void;
}

async function startOrigin(handler: Handler): Promise<Origin> {
  const live = new Set<http2.ServerHttp2Session>();
  let sessions = 0;
  const server = http2.createSecureServer({ key: KEY, cert: CERT });
  server.on('session', (s) => {
    sessions += 1;
    live.add(s);
    s.on('error', () => undefined);
    s.on('close', () => live.delete(s));
  });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => undefined);
    handler(stream, headers);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `https://localhost:${port}`,
    port,
    sessions: () => sessions,
    live,
    close: () => {
      for (const s of live) s.destroy();
      server.close();
    },
  };
}

const closers: Array<() => void> = [];
afterEach(() => {
  while (closers.length) closers.pop()?.();
  jest.restoreAllMocks();
});
async function origin(handler: Handler): Promise<Origin> {
  const o = await startOrigin(handler);
  closers.push(o.close);
  return o;
}
/** Start a raw server and return its port. */
async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  closers.push(() => server.close());
  return (server.address() as AddressInfo).port;
}
/** A TLS server that only speaks HTTP/1.1 and records each request as text. */
async function startHttp1(): Promise<{ port: number; requests: string[] }> {
  const requests: string[] = [];
  const server = tls.createServer({ key: KEY, cert: CERT, ALPNProtocols: ['http/1.1'] }, (s) => {
    s.on('error', () => undefined);
    s.once('data', (d) => {
      requests.push(d.toString());
      s.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nh1');
    });
  });
  return { port: await listen(server), requests };
}
const session = (extra: object = {}) => createSession({ browserTls: true, caCert: CA, ...extra });

describe('browserTls on a runtime without the needed key exchange', () => {
  it('fails up front, naming the runtime and the remedy', () => {
    jest.spyOn(tls, 'createSecureContext').mockImplementation(() => {
      throw new Error('Failed to set ECDH curve');
    });
    expect(() => createSession({ browserTls: true })).toThrow(/OpenSSL 3\.5/);
    expect(() => createSession({ browserTls: true })).toThrow(new RegExp(process.version));
  });
});

onSupported('browserTls handshake', () => {
  it('offers h2 and leads its key-exchange groups with X25519MLKEM768', async () => {
    const hello = new Promise<Buffer>((resolve) => {
      const server = net.createServer((s) => {
        s.on('error', () => undefined);
        s.once('data', (d) => {
          resolve(d);
          s.destroy();
        });
      });
      closers.push(() => server.close());
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        session()
          .get(`https://localhost:${port}/`)
          .catch(() => undefined);
      });
    });
    const bytes = await hello;
    // supported_groups (0x000a): ext length, list length, then the first group.
    const groups = bytes.indexOf(Buffer.from([0x00, 0x0a, 0x00, 0x0a, 0x00, 0x08]));
    expect(groups).toBeGreaterThan(0);
    expect(bytes.readUInt16BE(groups + 6)).toBe(0x11ec);
    expect(bytes.includes(Buffer.from('\x02h2\x08http/1.1'))).toBe(true);
  });
});

onSupported('browserTls requests', () => {
  it('sends method, path, params, headers and body, and parses JSON', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const o = await origin((stream, headers) => {
      const body: Buffer[] = [];
      stream.on('data', (d: Buffer) => body.push(d));
      stream.on('end', () => {
        seen.push({ ...headers, body: Buffer.concat(body).toString() });
        stream.respond({ ':status': 200, 'content-type': 'application/json' });
        stream.end('{"ok":[1,2]}');
      });
    });
    const res = await session({ userAgent: 'UA/1' }).post(
      `${o.url}/graph`,
      { a: 1 },
      { params: { q: 'x y' }, headers: { 'X-Custom': 'v', Connection: 'keep-alive' } }
    );
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: [1, 2] });
    expect(seen[0]).toMatchObject({
      ':method': 'POST',
      ':path': '/graph?q=x+y',
      'user-agent': 'UA/1',
      'x-custom': 'v',
      body: '{"a":1}',
    });
    expect(seen[0].connection).toBeUndefined();
  });

  it.each([
    ['gzip', zlib.gzipSync],
    ['br', zlib.brotliCompressSync],
    ['deflate', zlib.deflateSync],
  ] as const)('decodes a %s body', async (encoding, encode) => {
    const o = await origin((stream) => {
      stream.respond({ ':status': 200, 'content-encoding': encoding });
      stream.end(encode(Buffer.from('héllo')));
    });
    expect((await session().get(o.url)).data).toBe('héllo');
  });

  it('resolves HTTP error statuses so scrapers can classify them', async () => {
    const o = await origin((stream) => {
      stream.respond({ ':status': 403, 'cf-mitigated': 'challenge' });
      stream.end('no');
    });
    const res = await session().get(o.url);
    expect(res.status).toBe(403);
    expect(res.headers['cf-mitigated']).toBe('challenge');
  });

  it('caps the decompressed body, not the compressed one', async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(17 * 1024 * 1024));
    const o = await origin((stream) => {
      stream.respond({ ':status': 200, 'content-encoding': 'gzip' });
      stream.end(bomb);
    });
    const outcome = await session()
      .get(o.url)
      .then((r) => ({ bytes: String(r.data).length }))
      .catch((e: { code: string; message: string }) => ({ code: e.code, message: e.message }));
    expect(outcome).toMatchObject({ code: 'ERR_BAD_RESPONSE' });
    expect((outcome as { message: string }).message).toMatch(/maxContentLength/);
  });

  it('rejects a body cut short by a dropped connection', async () => {
    const o = await origin((stream) => {
      stream.respond({ ':status': 200 });
      stream.write('partial-', () => setTimeout(() => stream.session?.destroy(), 20));
    });
    await expect(session().get(o.url)).rejects.toThrow(/cut short/);
  });

  it('refuses a server certificate no CA vouches for', async () => {
    const o = await origin((stream) => stream.respond({ ':status': 200 }, { endStream: true }));
    await expect(createSession({ browserTls: true }).get(o.url)).rejects.toThrow(/certificate/i);
  });
});

onSupported('browserTls redirects', () => {
  const redirecting = (location: string, status = 302): Handler => {
    return (stream, headers) => {
      if (headers[':path'] === '/start') {
        stream.respond({ ':status': status, location }, { endStream: true });
      } else {
        stream.respond({ ':status': 200 });
        stream.end(`${headers[':method']} ${headers[':path']}`);
      }
    };
  };

  it('follows an on-site redirect and reports the final URL', async () => {
    const o = await origin(redirecting('/landed'));
    const res = await session({ siteDomain: 'localhost' }).get(`${o.url}/start`);
    expect(res.data).toBe('GET /landed');
    expect(res.request.res.responseUrl).toBe(`${o.url}/landed`);
  });

  it('refuses an off-site redirect, naming the destination, without retrying', async () => {
    let hits = 0;
    const o = await origin((stream) => {
      hits += 1;
      stream.respond({ ':status': 302, location: 'https://evil.example/x' }, { endStream: true });
    });
    await expect(
      session({ siteDomain: 'localhost', hasRetry: true, retryDelay: 0 }).get(`${o.url}/start`)
    ).rejects.toThrow(/redirected off-site to evil\.example/);
    expect(hits).toBe(1);
  });

  it('refuses a downgrade to plain http', async () => {
    const o = await origin(redirecting('http://localhost/landed'));
    await expect(session({ siteDomain: 'localhost' }).get(`${o.url}/start`)).rejects.toThrow(
      /plain http/
    );
  });

  it('turns a POST into a GET on 302 but keeps it on 307', async () => {
    const a = await origin(redirecting('/landed', 302));
    const b = await origin(redirecting('/landed', 307));
    expect((await session().post(`${a.url}/start`, 'x')).data).toBe('GET /landed');
    expect((await session().post(`${b.url}/start`, 'x')).data).toBe('POST /landed');
  });

  it('gives up on a redirect loop', async () => {
    const o = await origin((stream) =>
      stream.respond({ ':status': 302, location: '/start' }, { endStream: true })
    );
    await expect(session().get(`${o.url}/start`)).rejects.toMatchObject({
      code: 'ERR_FR_TOO_MANY_REDIRECTS',
    });
  });
});

onSupported('browserTls connections', () => {
  const ok: Handler = (stream) => {
    stream.respond({ ':status': 200 });
    stream.end('ok');
  };

  it.each([
    ['http', startProxy],
    ['socks5', startSocks],
  ])('keeps two logins on one %s gateway apart', async (_name, start) => {
    const { port } = await origin(ok);
    const proxy = await start();
    try {
      const logins = ['a', 'b'].map((user) => proxy.url.replace('://', `://${user}:pw@`));
      const s = session({ proxies: logins });
      for (let i = 0; i < 4; i++) await s.get(`https://127.0.0.1:${port}/`);
      expect(proxy.connects).toHaveLength(2);
      // The SOCKS helper asks for no login, so only the HTTP one can tell them apart.
      if ('logins' in proxy) expect(new Set(proxy.logins).size).toBe(2);
    } finally {
      proxy.close();
    }
  });

  it('reuses one connection for sequential requests', async () => {
    const o = await origin(ok);
    const s = session();
    await s.get(o.url);
    await s.get(o.url);
    expect(o.sessions()).toBe(1);
  });

  it('opens a new connection when the server has closed the old one', async () => {
    const o = await origin(ok);
    const s = session();
    await s.get(o.url);
    for (const live of o.live) live.close();
    await new Promise((r) => setTimeout(r, 50));
    expect((await s.get(o.url)).data).toBe('ok');
    expect(o.sessions()).toBe(2);
  });

  it.each([
    ['http', startProxy],
    ['https', startTlsProxy],
    ['socks5', startSocks],
  ])('tunnels through an %s proxy with caCert on the inner TLS hop', async (_name, start) => {
    const { port } = await origin(ok);
    const url = `https://127.0.0.1:${port}/`;
    const p = await start();
    closers.push(p.close);
    expect((await session({ proxies: [p.url] }).get(url)).data).toBe('ok');
    // Without the CA the handshake fails, and only this request may notice.
    await expect(createSession({ browserTls: true, proxies: [p.url] }).get(url)).rejects.toThrow(
      /certificate/i
    );
  });

  it('reports a proxy that refuses the tunnel, with its status', async () => {
    const server = net.createServer((s) => {
      s.on('error', () => undefined);
      s.once('data', () => s.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'));
    });
    const proxy = await listen(server);
    await expect(
      session({ proxies: [`http://127.0.0.1:${proxy}`] }).get('https://localhost:1/')
    ).rejects.toThrow(/proxy refused the tunnel.*407/i);
  });

  it('times out and cancels while a proxy stalls, and lets go of its socket', async () => {
    const closed: Array<Promise<void>> = [];
    const server = net.createServer((s) => {
      s.on('error', () => undefined);
      s.resume();
      closed.push(new Promise((r) => s.on('close', () => r())));
    });
    const proxies = [`http://127.0.0.1:${await listen(server)}`];
    await expect(
      session({ proxies }).get('https://localhost:1/', { timeout: 100 })
    ).rejects.toMatchObject({ code: 'ECONNABORTED' });
    await expect(
      session({ proxies }).get('https://localhost:1/', { signal: AbortSignal.timeout(50) })
    ).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    expect(closed).toHaveLength(2);
    await Promise.all(closed);
  });

  it('falls back to HTTP/1.1 when the peer does not speak h2', async () => {
    const h1 = await startHttp1();
    expect((await session().get(`https://localhost:${h1.port}/`)).data).toBe('h1');
  });

  it('carries a redirect over to an HTTP/1.1 peer without the old body or credentials', async () => {
    const h1 = await startHttp1();
    const o = await origin((stream) =>
      stream.respond(
        { ':status': 302, location: `https://localhost:${h1.port}/next` },
        { endStream: true }
      )
    );
    await session().post(o.url, 'secret=1', {
      headers: { Authorization: 'Bearer t', Cookie: 'c=1', 'X-Kept': 'yes' },
    });
    expect(h1.requests[0]).toMatch(/^GET \/next HTTP\/1\.1/);
    expect(h1.requests[0]).toMatch(/x-kept: yes/i);
    expect(h1.requests[0]).not.toMatch(/authorization|cookie|secret=1/i);
  });
});

onSupported('browserTls cancellation and time limits', () => {
  it('cancels promptly on the caller signal and resets the stream', async () => {
    let reset: () => void = () => undefined;
    const closed = new Promise<void>((r) => {
      reset = r;
    });
    const o = await origin((stream) => {
      stream.on('close', () => reset());
      stream.respond({ ':status': 200 });
      stream.write('partial');
    });
    const c = new AbortController();
    const pending = session({ hasRetry: true }).get(o.url, { signal: c.signal });
    setTimeout(() => c.abort(), 50);
    await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });
    await closed;
  });

  it('cancels while still connecting', async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => {
      sockets.push(s);
      s.on('error', () => undefined);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    closers.push(() => {
      for (const s of sockets) s.destroy();
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const c = new AbortController();
    const pending = session().get(`https://localhost:${port}/`, { signal: c.signal });
    setTimeout(() => c.abort(), 50);
    await expect(pending).rejects.toMatchObject({ code: 'ERR_CANCELED' });
  });

  it('times out an origin that accepts the request and says nothing', async () => {
    const o = await origin(() => undefined);
    await expect(session().get(o.url, { timeout: 100 })).rejects.toMatchObject({
      code: 'ECONNABORTED',
      message: expect.stringMatching(/timeout of 100ms exceeded/),
    });
  });

  it('enforces the total deadline on an origin that trickles', async () => {
    const o = await origin((stream) => {
      stream.respond({ ':status': 200 });
      const t = setInterval(() => stream.write('.'), 30);
      stream.on('close', () => clearInterval(t));
    });
    await expect(session().get(o.url, { timeout: 100 })).rejects.toMatchObject({
      code: 'ERR_DEADLINE',
    });
  });
});
