/** Local proxies for the transport tests: http://, https:// and socks5://. */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';

const TLS_DIR = path.join(__dirname, '..', 'fixtures', 'tls');

/** A plain forward proxy: CONNECT opens a TCP pipe to the requested host. */
export function startProxy(): Promise<{
  url: string;
  connects: number[];
  logins: (string | undefined)[];
  close: () => void;
}> {
  const connects: number[] = [];
  const logins: (string | undefined)[] = [];
  const proxy = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxy.on('connect', (req, clientSocket, head) => {
    const [host, port] = String(req.url).split(':');
    connects.push(Number(port));
    logins.push(req.headers['proxy-authorization']);
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  return new Promise((resolve) =>
    proxy.listen(0, '127.0.0.1', () =>
      resolve({
        url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
        connects,
        logins,
        close: () => proxy.close(),
      })
    )
  );
}

/** A minimal SOCKS5 server (no auth, CONNECT only) that pipes to the target. */
export function startSocks(): Promise<{ url: string; connects: number[]; close: () => void }> {
  const connects: number[] = [];
  const server = net.createServer((client) => {
    // Accumulate bytes so a fragmented greeting or request still parses.
    let buffer = Buffer.alloc(0);
    let stage: 'greeting' | 'request' | 'piping' = 'greeting';
    client.on('data', (chunk) => {
      if (stage === 'piping') return;
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting') {
        if (buffer.length < 2) return;
        if (buffer[0] !== 5) return client.destroy();
        const methods = buffer[1];
        if (buffer.length < 2 + methods) return;
        buffer = buffer.subarray(2 + methods);
        stage = 'request';
        client.write(Buffer.from([5, 0]));
      }
      if (stage === 'request') {
        // VER CMD RSV ATYP(1=IPv4,3=domain) ... PORT
        if (buffer.length < 5) return;
        if (buffer[0] !== 5 || buffer[1] !== 1) return client.destroy();
        let host: string;
        let offset: number;
        if (buffer[3] === 1) {
          if (buffer.length < 10) return;
          host = Array.from(buffer.subarray(4, 8)).join('.');
          offset = 8;
        } else if (buffer[3] === 3) {
          const len = buffer[4];
          if (buffer.length < 5 + len + 2) return;
          host = buffer.subarray(5, 5 + len).toString();
          offset = 5 + len;
        } else return client.destroy();
        const port = buffer.readUInt16BE(offset);
        const rest = buffer.subarray(offset + 2);
        stage = 'piping';
        connects.push(port);
        const upstream = net.connect(port, host, () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (rest.length) upstream.write(rest);
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve({
        url: `socks5://127.0.0.1:${(server.address() as AddressInfo).port}`,
        connects,
        close: () => server.close(),
      })
    )
  );
}

/** A forward proxy that itself speaks TLS (an https:// proxy URL). */
export function startTlsProxy(): Promise<{ url: string; close: () => void }> {
  const proxy = https.createServer(
    {
      key: fs.readFileSync(path.join(TLS_DIR, 'server.key')),
      cert: fs.readFileSync(path.join(TLS_DIR, 'server.pem')),
    },
    (_req, res) => {
      res.writeHead(405);
      res.end();
    }
  );
  proxy.on('connect', (req, clientSocket, head) => {
    const [host, port] = String(req.url).split(':');
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  return new Promise((resolve) =>
    proxy.listen(0, '127.0.0.1', () =>
      resolve({
        url: `https://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
        close: () => proxy.close(),
      })
    )
  );
}
