/** The daily health check: every board is in it, and its proxy forwarder keeps the password to itself. */
import { type ChildProcess, spawn } from 'node:child_process';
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

describe('proxy forwarder', () => {
  let child: ChildProcess;
  let output = '';

  /** The forwarder is an ES module, which jest cannot load: run it in a Node of its own. */
  async function forwardTo(upstream: string): Promise<number> {
    output = '';
    child = spawn(process.execPath, [
      '--input-type=module',
      '-e',
      `import { startForwarder } from ${JSON.stringify(path.join(ROOT, 'scripts/scrape-health-access.mjs'))};
       console.log((await startForwarder(process.argv[1])).url);`,
      upstream,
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

  test('a refusal by the proxy is passed on without the credentials', async () => {
    const proxy = http.createServer().listen(0, '127.0.0.1');
    proxy.on('connect', (_req, socket) =>
      socket.end('HTTP/1.1 402 Payment Required\r\nX-Webshare-Reason: bandwidthlimit\r\n\r\n')
    );
    await once(proxy, 'listening');
    try {
      const port = await forwardTo(
        `http://user-7:secret@127.0.0.1:${(proxy.address() as AddressInfo).port}`
      );
      expect(await ask(port, 1)).toMatch(/^HTTP\/1\.1 402 /);
      expect(output).toContain('HTTP 402 bandwidthlimit');
      expect(output).not.toMatch(/user-7|secret/);
    } finally {
      proxy.close();
    }
  });
});
