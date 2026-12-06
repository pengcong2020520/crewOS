// Credential-free host-loopback ingress for an internal-only Bifrost network.
import http from 'node:http';

const server = http.createServer((request, response) => {
  const upstream = http.request({
    hostname: 'gateway', port: 8080, method: request.method,
    path: request.url, headers: { ...request.headers, host: 'gateway:8080' },
  }, upstreamResponse => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
    upstreamResponse.pipe(response);
  });
  request.pipe(upstream);
  request.on('aborted', () => upstream.destroy());
  response.on('close', () => { if (!response.writableEnded) upstream.destroy(); });
  upstream.on('error', () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
});

server.requestTimeout = 0;
server.listen(8080, '0.0.0.0');
