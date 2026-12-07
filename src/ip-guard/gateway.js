import http from 'node:http';
import net from 'node:net';
import { Transform } from 'node:stream';

export function isPrivateIPv4(host) {
  if (typeof host !== 'string' || net.isIP(host) !== 4) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127);
}

function parsePrivateHttpTarget(rawUrl, allowPrivate) {
  let url;
  try { url = new URL(rawUrl); } catch { return null; }
  if (url.protocol !== 'http:') return null;
  if (!allowPrivate(url.hostname)) return null;
  const port = url.port ? Number(url.port) : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: url.hostname, port, path: url.pathname + url.search };
}

export function createGateway(guard, targets = null, { isPrivateHost = isPrivateIPv4 } = {}) {
  const sockets = new Set();
  const guardedSockets = new Set();
  const closeGuarded = () => { for (const socket of guardedSockets) socket.destroy(); };
  const closeAll = () => { for (const socket of sockets) socket.destroy(); };
  guard.on('blocked', closeGuarded);
  const server = http.createServer((req, res) => {
    const target = targets ? null : parsePrivateHttpTarget(req.url, isPrivateHost);
    if (!target) { res.writeHead(405); res.end(); return; }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const upstream = http.request({
      hostname: target.host, port: target.port, family: 4,
      path: target.path, method: req.method, headers
    }, upRes => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    });
    upstream.setTimeout(15000, () => upstream.destroy(new Error('timeout')));
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.on('aborted', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.headersTimeout = 5000; server.requestTimeout = 5000;
  server.on('connection', socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  server.on('connect', (req, client, head) => {
    client.on('error', () => {});
    const permitted = () => guard.usable();
    let target, bypass = false;
    try {
      if (targets) target = targets.get(req.url);
      else {
        const match = /^([a-zA-Z0-9.-]+):(\d{1,5})$/.exec(req.url);
        if (match && match[1].length <= 253 && !match[1].startsWith('-')) {
          const host = match[1], port = Number(match[2]);
          if (port >= 1 && port <= 65535) {
            if (isPrivateHost(host)) { target = { host, port, family: 4 }; bypass = true; }
            else if (port === 443) target = { host, port: 443, family: 4 };
          }
        }
      }
    } catch { /* 无效 CONNECT 请求在下面统一拒绝。 */ }
    if (!target || (!bypass && !permitted())) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const generation = guard.generation;
    if (!bypass && guard.enabled && net.isIP(target.host) && net.isIP(target.host) !== guard.family) { client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const upstream = net.connect(target);
    upstream.setTimeout(12000, () => upstream.destroy());
    for (const socket of [client, upstream]) {
      sockets.add(socket); socket.on('close', () => sockets.delete(socket));
      if (!bypass) {
        guardedSockets.add(socket); socket.on('close', () => guardedSockets.delete(socket));
      }
    }
    upstream.on('error', () => client.destroy());
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('connect', () => {
      if (!bypass && (!permitted() || generation !== guard.generation)) { client.destroy(); upstream.destroy(); return; }
      upstream.setTimeout(0);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      if (bypass) {
        client.pipe(upstream); upstream.pipe(client);
        return;
      }
      // 每批数据重新核对租约，防止事件循环暂停后先转发、后执行到期计时器。
      const check = () => new Transform({ transform(data, _encoding, done) {
        if (!permitted() || generation !== guard.generation) { client.destroy(); upstream.destroy(); done(); }
        else done(null, data);
      } });
      const outbound = check(), inbound = check();
      client.on('close', () => { outbound.destroy(); inbound.destroy(); });
      client.pipe(outbound).pipe(upstream); upstream.pipe(inbound).pipe(client);
    });
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  return { server, close: () => {
    closeAll(); guard.removeListener('blocked', closeGuarded);
    return new Promise(resolve => server.close(resolve));
  } };
}
