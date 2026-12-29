/**
 * HTTP/2 transport with a browser-like TLS handshake.
 *
 * Some boards (Glassdoor, Bayt) sit behind an edge that judges the connection
 * before it looks at the request: Node's default handshake gets 403 whatever
 * headers are sent. Measured 2026-12-29, the edge accepts HTTP/2 with a
 * post-quantum key exchange and the cipher, signature and SETTINGS choices
 * current browsers make (Bayt's began to challenge it again hours later;
 * Glassdoor's did not). All of that is reachable through node:tls and
 * node:http2, so no native dependency is needed.
 *
 * axios has an HTTP/2 mode of its own, but it rejects proxies and never follows
 * (or vets) redirects, so this is a separate axios adapter. It has to uphold
 * the same rules as the HTTP/1 path; see createSession in util.ts.
 */

import { EventEmitter } from 'node:events';
import type { ClientRequest } from 'node:http';
import http2 from 'node:http2';
import { isIP } from 'node:net';
import { type Readable, pipeline } from 'node:stream';
import tls from 'node:tls';
import zlib from 'node:zlib';
import axios, {
  AxiosError,
  type AxiosAdapter,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { SocksProxyAgent } from 'socks-proxy-agent';

const KEY_EXCHANGE = 'X25519MLKEM768:X25519:P-256:P-384';

const HANDSHAKE = {
  ALPNProtocols: ['h2', 'http/1.1'],
  minVersion: 'TLSv1.2',
  ecdhCurve: KEY_EXCHANGE,
  ciphers: [
    'TLS_AES_128_GCM_SHA256',
    'TLS_AES_256_GCM_SHA384',
    'TLS_CHACHA20_POLY1305_SHA256',
    'ECDHE-ECDSA-AES128-GCM-SHA256',
    'ECDHE-RSA-AES128-GCM-SHA256',
    'ECDHE-ECDSA-AES256-GCM-SHA384',
    'ECDHE-RSA-AES256-GCM-SHA384',
    'ECDHE-ECDSA-CHACHA20-POLY1305',
    'ECDHE-RSA-CHACHA20-POLY1305',
    'ECDHE-RSA-AES128-SHA',
    'ECDHE-RSA-AES256-SHA',
    'AES128-GCM-SHA256',
    'AES256-GCM-SHA384',
    'AES128-SHA',
    'AES256-SHA',
  ].join(':'),
  sigalgs: [
    'ecdsa_secp256r1_sha256',
    'rsa_pss_rsae_sha256',
    'rsa_pkcs1_sha256',
    'ecdsa_secp384r1_sha384',
    'rsa_pss_rsae_sha384',
    'rsa_pkcs1_sha384',
    'rsa_pss_rsae_sha512',
    'rsa_pkcs1_sha512',
  ].join(':'),
} satisfies tls.ConnectionOptions;

const SETTINGS: http2.Settings = {
  headerTableSize: 65536,
  enablePush: false,
  initialWindowSize: 6291456,
  maxHeaderListSize: 262144,
};

/** An idle connection is closed after this long; it never keeps the process alive. */
const IDLE_MS = 10_000;
const MAX_REDIRECTS = 21;
/** Meaningful only to one HTTP/1.1 hop, and forbidden (or derived) in HTTP/2. */
const HOP_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
]);

/**
 * The proxy URL behind each agent createSession makes, to pool connections per
 * proxy. Kept off the request config: errors carry that, and callers log them.
 */
export const proxyUrls = new WeakMap<object, string>();

/** Whether this Node.js build can offer the key exchange the handshake needs. */
export function supportsBrowserTls(): boolean {
  try {
    tls.createSecureContext({ ecdhCurve: KEY_EXCHANGE });
    return true;
  } catch {
    return false;
  }
}

export function assertBrowserTls(): void {
  if (supportsBrowserTls()) return;
  throw new Error(
    `this board only answers clients that offer the X25519MLKEM768 TLS key exchange, which Node.js ${process.version} (OpenSSL ${process.versions.openssl}) lacks: use a Node.js release built with OpenSSL 3.5 or newer, such as a current Node.js 22, 24 or 26`
  );
}

/** Rejects as soon as the signal fires; `run` cleans up through the callback it is given. */
function abortable<T>(
  config: InternalAxiosRequestConfig,
  run: (onAbort: (cleanup: () => void) => void) => Promise<T>
): Promise<T> {
  const signal = config.signal as AbortSignal | undefined;
  return new Promise<T>((resolve, reject) => {
    let cleanup: () => void = () => undefined;
    const abort = () => {
      reject(new axios.CanceledError(undefined, config));
      cleanup();
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    run((fn) => {
      cleanup = fn;
    })
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener('abort', abort));
  });
}

function timeoutError(config: InternalAxiosRequestConfig): AxiosError {
  return new AxiosError(`timeout of ${config.timeout}ms exceeded`, AxiosError.ECONNABORTED, config);
}

/**
 * Reach the origin (through the request's proxy agent when it has one) and
 * start TLS. The signal covers the attempt only: it must not fire afterwards.
 */
async function dial(
  agent: unknown,
  options: tls.ConnectionOptions & { host: string; port: number },
  signal: AbortSignal
): Promise<tls.TLSSocket> {
  if (!(agent instanceof HttpsProxyAgent || agent instanceof SocksProxyAgent)) {
    const ca = (agent as { options?: { ca?: Buffer } } | undefined)?.options?.ca;
    return tls.connect({ ...options, ...(ca && { ca }) });
  }
  // The agent keeps its half-open proxy socket to itself, and a stalled proxy
  // would hold it open. An http(s) proxy socket takes our signal; the SOCKS
  // client has no such hook and gives up by itself after 30 seconds.
  if (agent instanceof HttpsProxyAgent) agent.connectOpts = { ...agent.connectOpts, signal };
  // The agents need a request only to report a refused tunnel on, and to
  // destroy when the connection fails.
  const request = Object.assign(new EventEmitter(), { destroy: () => undefined });
  let status: number | undefined;
  request.once('proxyConnect', (reply: { statusCode?: number }) => {
    status = reply.statusCode;
  });
  const tunnel = await agent.connect(request as unknown as ClientRequest, {
    ...options,
    secureEndpoint: true,
  });
  if (tunnel instanceof tls.TLSSocket) return tunnel;
  tunnel.destroy();
  throw new AxiosError(`the proxy refused the tunnel (HTTP ${status})`, 'ERR_PROXY_TUNNEL');
}

/** Open a TLS connection within the request's timeout, proxy negotiation included. */
async function openSocket(url: URL, config: InternalAxiosRequestConfig): Promise<tls.TLSSocket> {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const options = {
    ...HANDSHAKE,
    host,
    port: Number(url.port || 443),
    ...(isIP(host) === 0 && { servername: host }),
  };
  const attempt = new AbortController();
  const connect = async (): Promise<tls.TLSSocket> => {
    const socket = await dial(config.httpsAgent, options, attempt.signal);
    // Whatever happens to the connection later is reported on its streams.
    socket.on('error', () => undefined);
    if (attempt.signal.aborted) socket.destroy();
    attempt.signal.addEventListener('abort', () => socket.destroy(), { once: true });
    await new Promise<void>((resolve, reject) => {
      socket.once('secureConnect', resolve);
      socket.once('error', reject);
      socket.once('close', () => reject(new AxiosError('connection closed', 'ECONNRESET')));
    });
    return socket;
  };
  return abortable(config, (onAbort) => {
    onAbort(() => attempt.abort());
    if (!config.timeout) return connect();
    let timer: NodeJS.Timeout;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(timeoutError(config));
        attempt.abort();
      }, config.timeout);
    });
    return Promise.race([connect(), expired]).finally(() => clearTimeout(timer));
  });
}

/** Live connections, one per origin and proxy. */
class SessionPool {
  private readonly sessions = new Map<string, http2.ClientHttp2Session>();

  /** Resolves null when the peer does not speak HTTP/2. */
  async get(
    url: URL,
    config: InternalAxiosRequestConfig
  ): Promise<http2.ClientHttp2Session | null> {
    const key = `${url.origin} ${proxyUrls.get(config.httpsAgent) ?? ''}`;
    const pooled = this.sessions.get(key);
    if (pooled && !pooled.closed && !pooled.destroyed) return pooled;

    const socket = await openSocket(url, config);
    if (socket.alpnProtocol !== 'h2') {
      socket.destroy();
      return null;
    }
    const session = http2.connect(url.origin, {
      createConnection: () => socket,
      settings: SETTINGS,
    });
    const forget = () => {
      if (this.sessions.get(key) === session) this.sessions.delete(key);
    };
    // Open streams receive the failure themselves; without a listener here an
    // error on an idle connection would crash the process.
    session.on('error', forget);
    session.on('goaway', forget);
    session.on('close', forget);
    // Two first requests can race to connect; the loser is closed when idle.
    this.sessions.set(key, session);
    this.manageIdle(session);
    return session;
  }

  /** While no request is in flight, let the process exit and close after IDLE_MS. */
  private manageIdle(session: http2.ClientHttp2Session): void {
    let active = 0;
    let idle: NodeJS.Timeout | undefined;
    const request = session.request.bind(session);
    session.request = (...args) => {
      const stream = request(...args);
      clearTimeout(idle);
      if (active++ === 0) session.ref();
      stream.once('close', () => {
        if (--active > 0) return;
        session.unref();
        idle = setTimeout(() => session.close(), IDLE_MS).unref();
      });
      return stream;
    };
  }
}

function decoded(stream: http2.ClientHttp2Stream, contentEncoding = ''): Readable {
  const encoding = contentEncoding.toLowerCase();
  const decoder =
    encoding === 'gzip' || encoding === 'x-gzip' || encoding === 'deflate'
      ? zlib.createUnzip()
      : encoding === 'br'
        ? zlib.createBrotliDecompress()
        : null;
  // pipeline destroys the decoder with the stream's error, which the reader sees.
  return decoder ? pipeline(stream, decoder, () => undefined) : stream;
}

interface Hop {
  status: number;
  headers: http2.IncomingHttpHeaders;
  body: Buffer;
}

function exchange(
  session: http2.ClientHttp2Session,
  url: URL,
  method: string,
  headers: Record<string, string>,
  data: string | Buffer | undefined,
  config: InternalAxiosRequestConfig
): Promise<Hop> {
  return abortable(config, async (onAbort) => {
    const stream = session.request({
      ':method': method,
      ':authority': url.host,
      ':scheme': 'https',
      ':path': url.pathname + url.search,
      ...headers,
    });
    onAbort(() => stream.close(http2.constants.NGHTTP2_CANCEL));
    if (config.timeout) {
      stream.setTimeout(config.timeout, () => stream.destroy(timeoutError(config)));
    }
    const response = new Promise<http2.IncomingHttpHeaders & http2.IncomingHttpStatusHeader>(
      (resolve, reject) => {
        stream.once('response', resolve);
        stream.once('error', reject);
        stream.once('close', () =>
          reject(new AxiosError('the server closed the stream without answering', 'ECONNRESET'))
        );
      }
    );
    stream.end(data);
    const received = await response;

    const limit = config.maxContentLength ?? -1;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of decoded(stream, received['content-encoding'])) {
      size += (chunk as Buffer).length;
      if (limit > -1 && size > limit) {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        throw new AxiosError(
          `maxContentLength size of ${limit} exceeded`,
          AxiosError.ERR_BAD_RESPONSE,
          config
        );
      }
      chunks.push(chunk as Buffer);
    }
    // Node ends the body of a dropped connection as if it had finished.
    if (stream.rstCode) {
      throw new AxiosError('the response body was cut short', AxiosError.ERR_BAD_RESPONSE, config);
    }
    return {
      status: received[':status'] ?? 0,
      headers: Object.fromEntries(
        Object.entries(received).filter(([name]) => !name.startsWith(':'))
      ),
      body: Buffer.concat(chunks),
    };
  });
}

function requestHeaders(config: InternalAxiosRequestConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(AxiosHeaders.from(config.headers).toJSON())) {
    const key = name.toLowerCase();
    if (!HOP_HEADERS.has(key) && value !== undefined && value !== null) {
      headers[key] = String(value);
    }
  }
  headers['accept-encoding'] = 'gzip, deflate, br';
  return headers;
}

/** The next URL, after the same vetting the HTTP/1 path gives a redirect. */
function redirectTarget(from: URL, location: string, config: InternalAxiosRequestConfig): URL {
  const refuse = (reason: string) =>
    new AxiosError(`Redirected request failed: ${reason}`, 'ERR_FR_REDIRECTION_FAILURE', config);
  let to: URL;
  try {
    to = new URL(location, from);
  } catch {
    throw refuse('the redirect location is not a valid URL');
  }
  try {
    config.beforeRedirect?.(
      { hostname: to.hostname, host: to.host, href: to.href },
      { headers: {}, statusCode: 302 as never },
      { headers: {}, url: from.href, method: String(config.method) }
    );
  } catch (e) {
    throw refuse(e instanceof Error ? e.message : String(e));
  }
  if (to.protocol !== 'https:') throw refuse(`refusing to continue over plain http to ${to.host}`);
  return to;
}

/** An axios adapter with its own connection pool; one per createSession. */
export function createBrowserTlsAdapter(): AxiosAdapter {
  const pool = new SessionPool();

  return async (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
    let url = new URL(axios.getUri(config));
    let method = (config.method ?? 'get').toUpperCase();
    let data = config.data as string | Buffer | undefined;
    const headers = requestHeaders(config);

    try {
      for (let hops = 0; ; hops++) {
        const session = await pool.get(url, config);
        if (!session) {
          // A TLS-inspecting proxy, for one, may only speak HTTP/1.1. The board
          // will probably refuse it, but that is the board's answer to give.
          return await axios.getAdapter('http')({
            ...config,
            url: url.href,
            params: undefined,
            method,
            data,
            headers: AxiosHeaders.from(headers),
            maxRedirects: (config.maxRedirects ?? MAX_REDIRECTS) - hops,
          });
        }
        const reply = await exchange(session, url, method, headers, data, config);

        const { location } = reply.headers;
        if (location && [301, 302, 303, 307, 308].includes(reply.status)) {
          if (hops >= (config.maxRedirects ?? MAX_REDIRECTS)) {
            throw new AxiosError(
              'Maximum number of redirects exceeded',
              'ERR_FR_TOO_MANY_REDIRECTS',
              config
            );
          }
          const next = redirectTarget(url, location, config);
          if (next.origin !== url.origin) {
            delete headers.authorization;
            delete headers.cookie;
          }
          if (reply.status === 303 || (reply.status < 303 && method === 'POST')) {
            method = 'GET';
            data = undefined;
            delete headers['content-type'];
          }
          url = next;
          continue;
        }

        return {
          status: reply.status,
          statusText: '',
          headers: AxiosHeaders.from(reply.headers as Record<string, string>),
          data: reply.body.toString('utf8'),
          config,
          // Where the HTTP/1 path exposes it; scrapers read the final URL here.
          request: { res: { responseUrl: url.href } },
        };
      }
    } catch (e) {
      if (axios.isAxiosError(e) || axios.isCancel(e)) {
        e.config ??= config;
        throw e;
      }
      const error = e as NodeJS.ErrnoException;
      throw AxiosError.from(error, error.code, config);
    }
  };
}
