import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { test } from 'node:test';
import {
  assertSafeRedirectProtocol,
  downloadSafeRemoteImage,
  readResponseBuffer,
  requestPinnedUrl,
  resolveSafeRemoteUrl,
} from './safeRemoteUrl.js';
import { createRemoteImageProxy } from '../webConsole/remoteImageProxy.js';

test('private, loopback, link-local and mapped addresses are rejected before DNS', async () => {
  for (const url of [
    'http://127.0.0.1/image.png',
    'http://localhost/image.png',
    'http://[::1]/image.png',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/image.png',
    'http://192.168.1.1/image.png',
    'http://[::ffff:127.0.0.1]/image.png',
    'http://[::ffff:0:127.0.0.1]/image.png',
    'http://[::ffff:0:169.254.169.254]/image.png',
    'http://[::ffff:0:a00:1]/image.png',
    'http://[::a9fe:a9fe]/image.png',
    'http://[64:ff9b::a9fe:a9fe]/image.png',
    'http://[2002:a9fe:a9fe::]/image.png',
    'http://[fec0::1]/image.png',
    'http://metadata.google.internal/image.png',
  ]) {
    await assert.rejects(
      resolveSafeRemoteUrl(url),
      error => error?.code === 'REMOTE_URL_PRIVATE_TARGET' && error.statusCode === 403,
      url,
    );
  }
});

test('DNS results containing any private address are rejected', async () => {
  await assert.rejects(
    resolveSafeRemoteUrl('https://rebind.example/image.png', {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    }),
    error => error?.code === 'REMOTE_URL_PRIVATE_TARGET',
  );
});

test('public DNS results are pinned for the request', async () => {
  const resolved = await resolveSafeRemoteUrl('https://images.example/test.png', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(resolved.hostname, 'images.example');
  assert.deepEqual(resolved.addresses, [{ address: '93.184.216.34', family: 4 }]);
});

test('DNS 解析可以被超时信号中断，不会无限等待', async () => {
  await assert.rejects(
    resolveSafeRemoteUrl('https://dns-hang.example/image.png', {
      signal: AbortSignal.timeout(20),
      lookup: () => new Promise(() => {}),
    }),
    error => error?.code === 'REMOTE_URL_TIMEOUT' && error.statusCode === 504,
  );
});

test('HTTPS 重定向不允许降级到 HTTP', () => {
  assert.throws(
    () => assertSafeRedirectProtocol('https://images.example/a.png', 'http://images.example/a.png'),
    error => error?.code === 'REMOTE_URL_INSECURE_REDIRECT',
  );
  assert.doesNotThrow(
    () => assertSafeRedirectProtocol('https://images.example/a.png', 'https://cdn.example/a.png'),
  );
  assert.doesNotThrow(
    () => assertSafeRedirectProtocol('http://images.example/a.png', 'https://cdn.example/a.png'),
  );
});

test('pinned HTTP request connects to the validated address without re-resolving', async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'image/png' });
    res.end(Buffer.from('synthetic-image'));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const { response } = await requestPinnedUrl(`http://pinned.invalid:${port}/image.png`, [
    { address: '127.0.0.1', family: 4 },
  ], { timeoutMs: 5000 });
  assert.equal(response.status, 200);
  assert.equal((await readResponseBuffer(response, 1024)).toString(), 'synthetic-image');
});

test('gzip response bodies are decoded after the size limit', async t => {
  const payload = Buffer.from('synthetic-gzip-image');
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'content-type': 'image/png',
      'content-encoding': 'gzip',
    });
    res.end(zlib.gzipSync(payload));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const { response } = await requestPinnedUrl(`http://pin.invalid:${port}/image.png`, [
    { address: '127.0.0.1', family: 4 },
  ], { timeoutMs: 5000 });
  const buffer = await readResponseBuffer(response, 1024);
  assert.equal(buffer.toString(), payload.toString());
});

test('data URLs are decoded with a size limit', async () => {
  const result = await downloadSafeRemoteImage('data:image/png;base64,c3ludGhldGlj', { maxBytes: 32 });
  assert.equal(result.contentType, 'image/png');
  assert.equal(result.buffer.toString(), 'synthetic');
  await assert.rejects(
    downloadSafeRemoteImage('data:image/png;base64,YWFhYQ==', { maxBytes: 3 }),
    error => error?.code === 'REMOTE_URL_TOO_LARGE',
  );
});

test('remote image proxy exposes the same private-target rejection', async () => {
  const proxy = createRemoteImageProxy();
  await assert.rejects(
    proxy.assertSafeTarget('http://127.0.0.1/image.png'),
    error => error?.code === 'IMAGE_PROXY_PRIVATE_TARGET' && error.statusCode === 403,
  );
});

test('remote image proxy rejects same-origin SVG content', () => {
  const proxy = createRemoteImageProxy();
  assert.throws(
    () => proxy.normalizeImageContentType('image/svg+xml; charset=utf-8'),
    error => error?.code === 'IMAGE_PROXY_UNSAFE_CONTENT_TYPE' && error.statusCode === 415,
  );
});

