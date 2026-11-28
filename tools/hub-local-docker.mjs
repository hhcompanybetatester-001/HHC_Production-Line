import { randomUUID } from 'node:crypto';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createServer, request as dockerRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const loopback = '127.0.0.1';

export function publishedServices(local) {
  return [
    { name: 'supabase_kong_' + local.projectId, internalPort: '8000/tcp', hostPort: String(local.base + 1) },
    { name: 'supabase_db_' + local.projectId, internalPort: '5432/tcp', hostPort: String(local.base + 2) },
  ];
}

export function assertLoopbackPublications(local, publications) {
  for (const [index, { name, internalPort, hostPort }] of publishedServices(local).entries()) {
    const actual = Object.entries(publications[index] || {}).filter(([, value]) => value !== null);
    const bindings = actual.find(([port]) => port === internalPort)?.[1];
    if (actual.length !== 1 || !bindings?.some(binding => binding.HostIp === loopback) ||
        bindings.some(binding => ![loopback, '::1'].includes(binding.HostIp) || binding.HostPort !== hostPort)) {
      throw new Error(name + ' must publish only loopback port ' + hostPort + '.');
    }
  }
}

export function loopbackContainerRequest(local, name, payload) {
  const config = payload.HostConfig || {};
  const ports = Object.entries(config.PortBindings || {});
  if (config.PublishAllPorts || config.NetworkMode === 'host') throw new Error('Unexpected local Docker publication.');
  if (!ports.length) return payload;
  const expected = publishedServices(local).find(service => service.name === name);
  const [[port, bindings]] = ports;
  if (!expected || ports.length !== 1 || port !== expected.internalPort ||
      bindings?.length !== 1 || bindings[0].HostPort !== expected.hostPort) {
    throw new Error('Unexpected local Docker publication.');
  }
  return { ...payload, HostConfig: { ...config, PortBindings: { [port]: [{ HostIp: loopback, HostPort: expected.hostPort }] } } };
}

function dockerSocket(endpoint) {
  const appliance = /^npipe:\/\/\/\/\.\/pipe\/([A-Za-z0-9_.-]+)$/.exec(endpoint);
  if (appliance) return '\\\\.\\pipe\\' + appliance[1];
  if (/^unix:\/\/\/(?!\/)[^\0\r\n]+$/.test(endpoint)) return endpoint.slice('unix://'.length);
  throw new Error('Hub Local UAT requires a local Docker socket.');
}

export async function withLocalDocker(environment, inspectContext, run) {
  const discoveryEnv = Object.fromEntries(Object.entries(environment)
    .filter(([key]) => !['DOCKER_CONTEXT', 'DOCKER_HOST'].includes(key.toUpperCase())));
  const context = environment.DOCKER_CONTEXT;
  const host = environment.DOCKER_HOST;
  const selected = context || !host ? await inspectContext(context, discoveryEnv) : host;
  const endpoint = typeof selected === 'string' ? selected.trim() : '';
  dockerSocket(endpoint);
  return run(endpoint, { ...discoveryEnv, DOCKER_HOST: endpoint });
}

// Docker Desktop does not always honor an implicit host IP from a bridge option.
// Use a short-lived local socket to make host IPs explicit on this CLI invocation.
export async function withLoopbackDocker(local, endpoint, start) {
  const dockerPath = dockerSocket(endpoint);
  const windows = endpoint.startsWith('npipe:');
  const name = 'hhc-uat-docker-' + randomUUID();
  const directory = windows ? null : await mkdtemp(join(tmpdir(), 'hhc-docker-'));
  const proxyPath = windows ? '\\\\.\\pipe\\' + name : join(directory, 'proxy.sock');
  const proxyEndpoint = windows ? 'npipe:////./pipe/' + name : 'unix://' + proxyPath;
  const sockets = new Set();
  let closing = false;
  function track(socket) {
    if (sockets.has(socket)) return;
    if (closing) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  }
  const server = createServer(async (incoming, outgoing) => {
    const path = new URL(incoming.url, 'http://docker');
    const headers = { ...incoming.headers };
    let json;
    if (incoming.method === 'POST' && /^(?:\/v[\d.]+)?\/containers\/create$/.test(path.pathname)) {
      try {
        const chunks = [];
        for await (const chunk of incoming) chunks.push(chunk);
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        json = JSON.stringify(loopbackContainerRequest(local, path.searchParams.get('name'), payload));
        delete headers['transfer-encoding'];
        headers['content-length'] = Buffer.byteLength(json);
      } catch {
        outgoing.writeHead(400, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ message: 'Hub Local UAT rejected an unexpected Docker container publication.' }));
        return;
      }
    }
    const upstream = dockerRequest({ socketPath: dockerPath, method: incoming.method, path: incoming.url, headers, agent: false }, response => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    upstream.on('socket', track);
    upstream.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    if (json === undefined) incoming.pipe(upstream);
    else upstream.end(json);
  });
  server.on('connection', track);

  server.on('upgrade', (incoming, client, clientHead) => {
    track(client);
    const upstream = dockerRequest({ socketPath: dockerPath, method: incoming.method, path: incoming.url,
      headers: incoming.headers, agent: false });
    upstream.on('socket', track);
    upstream.on('upgrade', (response, engine, engineHead) => {
      track(engine);
      const headers = [];
      for (let i = 0; i < response.rawHeaders.length; i += 2) headers.push(response.rawHeaders[i] + ': ' + response.rawHeaders[i + 1]);
      client.write('HTTP/1.1 ' + response.statusCode + ' ' + response.statusMessage + '\r\n' + headers.join('\r\n') + '\r\n\r\n');
      if (engineHead.length) client.write(engineHead);
      if (clientHead.length) engine.write(clientHead);
      client.on('error', () => engine.destroy());
      engine.on('error', () => client.destroy());
      client.pipe(engine).pipe(client);
    });
    upstream.on('response', response => {
      client.write('HTTP/1.1 ' + response.statusCode + ' ' + response.statusMessage + '\r\nConnection: close\r\n\r\n');
      response.pipe(client);
    });
    upstream.on('error', () => client.destroy());
    upstream.end();
  });

  try {
    await new Promise((accept, reject) => {
      server.once('error', reject);
      server.listen(proxyPath, accept);
    });
    return await start(proxyEndpoint);
  } finally {
    closing = true;
    const closed = new Promise(accept => server.close(accept));
    for (const socket of sockets) socket.destroy();
    await closed;
    if (directory) await rmdir(directory);
  }
}
