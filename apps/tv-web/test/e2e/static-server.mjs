// Serves a TV-web build and, at the same address, a Portico server's API (`/v1`), the way a
// television app reaches its server: the page and the API share an origin, so the tests sign in to
// "a local server" at the page's own address. Responses are streamed through unchanged (the event
// stream included); nothing is cached.
import {createReadStream, statSync} from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const types = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.ttf': 'font/ttf', '.map': 'application/json', '.svg': 'image/svg+xml'};

export function startStaticServer({dist, api, port}) {
  const upstream = new URL(api);
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname.startsWith('/v1/') || url.pathname === '/v1') {
      const proxied = http.request({host: upstream.hostname, port: upstream.port, method: request.method, path: url.pathname + url.search,
        headers: {...request.headers, host: upstream.host}}, answer => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      });
      proxied.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
      request.pipe(proxied);
      return;
    }
    const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname);
    const file = path.join(dist, path.normalize(relative));
    if (!file.startsWith(dist + path.sep)) { response.writeHead(403); response.end(); return; }
    let size;
    try { const stat = statSync(file); if (!stat.isFile()) throw new Error('not a file'); size = stat.size; } catch { response.writeHead(404); response.end(); return; }
    response.writeHead(200, {'Content-Type': types[path.extname(file)] ?? 'application/octet-stream', 'Content-Length': size, 'Cache-Control': 'no-store'});
    createReadStream(file).pipe(response);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject).listen(port, '127.0.0.1', () => {
      const {port: bound} = server.address();
      resolve({origin: `http://127.0.0.1:${bound}`, stop: () => new Promise(done => { server.closeAllConnections?.(); server.close(() => done()); })});
    });
  });
}
