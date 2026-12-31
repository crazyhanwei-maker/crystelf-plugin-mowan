// Run with node --experimental-vm-modules --test lib/imageMonitor/imageMonitor.test.mjs.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { SourceTextModule, SyntheticModule, createContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import axios from 'axios';
import * as fieldRules from '../config/configFieldRules.js';
import * as apiFallback from '../ai/apiFallback.js';
import * as apiCircuitBreaker from '../ai/apiCircuitBreaker.js';
import * as health from '../webConsole/groupManagementHealth.js';
import * as md5Store from './persistentMd5Store.js';
import * as jsonlStore from './jsonlStore.js';

const primary = { apiBase: 'https://primary.invalid/v1', apiKey: 'fake-primary', model: 'primary-vision' };
const fallback = { enabled: true, apiBase: 'https://fallback.invalid/v1', apiKey: 'fake-fallback', model: 'fallback-vision' };
const imageUrl = id => `https://image.invalid/${id}.png`;
const image = id => ({ type: 'image', url: imageUrl(id) });
const logger = { info() {}, warn() {} };
const asJson = (content = '{"isMeme":false,"riskLevel":"none"}') => ({ choices: [{ message: { content } }] });
const plain = value => Array.isArray(value)
  ? Array.from(value, plain)
  : (value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]))
    : value);

async function loadModule(relativePath, dependencies, globals = {}) {
  const context = createContext({ Buffer, URL, AbortSignal, performance, logger, plugin: class {}, ...globals });
  const source = fs.readFileSync(new URL(`../../${relativePath}`, import.meta.url), 'utf8');
  const module = new SourceTextModule(source, { context, identifier: relativePath });
  await module.link(specifier => {
    assert.ok(Object.hasOwn(dependencies, specifier), `Unexpected dependency: ${specifier}`);
    const exports = dependencies[specifier];
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

async function fixture(t, overrides = {}, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-image-monitor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configs = {
    config: { imageMonitor: true },
    imageMonitor: { ...primary, enabled: true, storageEnabled: true, saveReviewImages: false, ...overrides },
  };
  const downloads = [];
  const requests = [];
  const usage = [];
  const replies = [];
  const recalls = [];
  const warnings = [];
  let now = 100;
  class FakeOpenAI {
    constructor(config) {
      this.chat = { completions: { create: async body => {
        requests.push({ config, body });
        return options.analyze ? options.analyze(config, body) : asJson();
      } } };
    }
  }
  const messageModule = await loadModule('lib/yunzai/message.js', {}, { logger });
  const monitorFs = { ...fs, ...(options.fs || {}) };
  const imageMonitorModule = await loadModule('apps/image-monitor.js', {
    fs: { default: monitorFs }, path: { default: path }, crypto: { default: crypto },
    axios: { default: { get: async (url, config) => {
      downloads.push({ url, config });
      return { data: options.download ? await options.download(url, config) : Buffer.from(url) };
    } } },
    openai: { default: FakeOpenAI },
    '../lib/config/configControl.js': { default: { get: name => configs[name] } },
    '../lib/config/configFieldRules.js': fieldRules,
    '../lib/ai/apiFallback.js': apiFallback,
    '../lib/webConsole/groupManagementHealth.js': health,
    '../lib/ai/apiCircuitBreaker.js': apiCircuitBreaker,
    '../lib/ai/usageLogger.js': { logAiUsage: async entry => { usage.push(entry); } },
    '../lib/ai/userAgent.js': { buildAiUserAgentHeaders: () => ({}) },
    '../lib/yunzai/message.js': {
      default: { deleteMsg: async (event, messageId) => {
        recalls.push({ event, messageId });
        if (typeof options.deleteMsg === 'function') return options.deleteMsg(event, messageId);
        return { status: 'ok', retcode: 0 };
      } },
      isDeleteMsgSuccess: messageModule.isDeleteMsgSuccess,
    },
    '../constants/path.js': { default: { config: dir } },
    '../lib/imageMonitor/persistentMd5Store.js': md5Store,
    '../lib/imageMonitor/jsonlStore.js': {
      // VM 里的 fs 可能是测试替身；沿用同一份 monitorFs，确保注入的写失败
      // 仍然能命中追加日志路径。压缩/截断逻辑由 jsonlStore 自己的单测覆盖。
      appendJsonLineFile: (filePath, payload) => {
        monitorFs.mkdirSync(path.dirname(filePath), { recursive: true });
        monitorFs.appendFileSync(filePath, `${JSON.stringify(payload, null, 0)}\n`, 'utf8');
      },
    },
    '../lib/net/safeRemoteUrl.js': {
      assertSafeRedirectProtocol: () => {},
      createPinnedLookup: () => () => {},
      downloadSafeRemoteImage: async url => ({ buffer: Buffer.from(url), contentType: 'image/png', finalUrl: '' }),
      resolveSafeRemoteUrl: async url => ({
        url,
        hostname: new URL(url).hostname,
        addresses: [{ address: '203.0.113.10', family: 4 }],
      }),
    },
  }, {
    performance: { now: () => now },
    logger: { info() {}, warn(...args) { warnings.push(args.join(' ')); } },
  });
  const monitor = new imageMonitorModule.default();
  return {
    configs, downloads, requests, usage, replies, recalls, warnings,
    extractImageUrls: imageMonitorModule.extractImageUrls,
    advance: ms => { now += ms; },
    watch: (message, extra = {}) => monitor.watchGroupImages({
      message, reply: async text => { replies.push(text); }, ...extra,
    }),
    storePath: file => path.join(dir, 'image-monitor', file),
    readJsonLines(file) {
      const filePath = path.join(dir, 'image-monitor', file);
      return fs.existsSync(filePath)
        ? fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
        : [];
    },
  };
}

test('numeric model verdicts do not trigger moderation at a low threshold', async t => {
  const verdicts = [0, 0.7, '0.7', 'high'];
  const f = await fixture(t, { riskThreshold: 'low', violationAction: 'alert' }, {
    analyze: () => asJson(JSON.stringify({ isMeme: false, riskLevel: verdicts.shift() })),
  });
  for (let index = 0; index < 4; index += 1) {
    await f.watch([{ type: 'image', url: `https://fixture.invalid/image-${index}.png` }], { group_id: 123 });
    assert.equal(f.replies.length, index === 3 ? 1 : 0);
  }
});

test('中文或带说明文字的风险等级会归一化而不会降级为无风险', async t => {
  const verdicts = ['高风险', 'HIGH', 'high（明确色情）', 'medium：血腥暴力', '低风险'];
  const f = await fixture(t, { riskThreshold: 'high', violationAction: 'alert', duplicateWindowMs: 0 }, {
    analyze: () => asJson(JSON.stringify({ isMeme: false, riskLevel: verdicts.shift() })),
  });
  for (let index = 0; index < 5; index += 1) {
    await f.watch([{ type: 'image', url: `https://fixture.invalid/risk-${index}.png` }], { group_id: 123 });
  }
  assert.deepEqual(
    f.readJsonLines('review-log.jsonl').map(item => item.riskLevel),
    ['high', 'high', 'high', 'medium', 'low'],
  );
  assert.equal(f.replies.length, 3);
});

test('downloads cap bytes and reject empty bodies and unsupported protocols', async t => {
  const limit = 10 * 1024 * 1024;
  const exactLimit = Buffer.alloc(limit);
  const f = await fixture(t, { analysisTimeoutMs: 999999, maxImagesPerMessage: 10 }, {
    download(url) {
      if (url === imageUrl('oversize')) return Buffer.alloc(limit + 1);
      if (url === imageUrl('empty')) return Buffer.alloc(0);
      return exactLimit;
    },
  });
  await f.watch([image('oversize'), image('empty'), image('valid'), { type: 'image', url: 'file:///unused.png' }]);
  assert.equal(f.downloads.length, 3);
  for (const { config } of f.downloads) {
    assert.equal(config.adapter, 'http');
    assert.equal(config.responseType, 'arraybuffer');
    assert.equal(config.maxContentLength, limit);
    assert.equal(config.timeout, 300000);
    assert.ok(config.signal instanceof AbortSignal);
  }
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].config.timeout, 300000);
  assert.equal(f.requests[0].body.messages[0].content[1].image_url.url, imageUrl('valid'));
  assert.equal(f.usage.filter(entry => entry.stage === 'error').length, 3);
});

test('Axios stops oversized chunked and compressed downloads with a fake transport', async t => {
  const chunks = Array.from({ length: 11 }, () => Buffer.alloc(1024 * 1024));
  const gzipBody = gzipSync(Buffer.concat(chunks));
  const stopped = [];
  const transport = {
    request(requestOptions, respond) {
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => { req.destroyed = true; };
      req.end = () => queueMicrotask(() => {
        const gzip = requestOptions.path.includes('compressed');
        const response = Readable.from(gzip ? [gzipBody] : chunks);
        response.headers = gzip ? { 'content-encoding': 'gzip' } : { 'transfer-encoding': 'chunked' };
        response.statusCode = 200;
        response.on('close', () => stopped.push(requestOptions.path));
        respond(response);
      });
      return req;
    },
  };
  const f = await fixture(t, {}, {
    download: async (url, config) => (await axios.get(url, { ...config, transport, proxy: false })).data,
  });
  await f.watch([image('chunked'), image('compressed'), { type: 'image', url: 'data:image/png;base64,YQ==' }]);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].body.messages[0].content[1].image_url.url, 'data:image/png;base64,YQ==');
  assert.deepEqual(stopped, ['/chunked.png', '/compressed.png']);
  assert.equal(f.usage.filter(entry => /maxContentLength/.test(entry.error)).length, 2);
});

test('runtime numeric settings use Web ranges, rounding, and defaults', async t => {
  const f = await fixture(t, { maxImagesPerMessage: 999, analysisTimeoutMs: 1.8, temperature: 999, duplicateWindowMs: false });
  const images = Array.from({ length: 12 }, (_, i) => image(i));
  await f.watch(images);
  assert.equal(f.downloads.length, 10);
  assert.equal(f.downloads[0].config.timeout, 1000);
  assert.equal(f.requests[0].config.timeout, 1000);
  assert.equal(f.requests[0].body.temperature, 1);
  await f.watch([images[0]]);
  assert.equal(f.requests.length, 10, 'a malformed boolean must use the default dedup window');

  Object.assign(f.configs.imageMonitor, { maxImagesPerMessage: ' ', analysisTimeoutMs: NaN, temperature: false, duplicateWindowMs: '0' });
  await f.watch(images);
  assert.equal(f.downloads.length, 14);
  assert.equal(f.downloads.at(-1).config.timeout, 30000);
  assert.equal(f.requests.length, 13);
  assert.equal(f.requests.at(-1).body.temperature, 0.2);

  Object.assign(f.configs.imageMonitor, { maxImagesPerMessage: 1.6, temperature: '0.456' });
  await f.watch(images);
  assert.equal(f.downloads.length, 16);
  assert.equal(f.requests.at(-1).body.temperature, 0.46);
});

test('quote toggle blocks lookups, preserves direct images, and merges unique images when on', async t => {
  const f = await fixture(t, { monitorQuotedImages: false, duplicateWindowMs: 0, maxImagesPerMessage: 2 });
  let lookups = 0;
  const quote = {
    reply_id: 1,
    async getReply() {
      lookups++;
      return { message: [null, image('quoted'), image('quoted')] };
    },
  };
  const history = {
    source: { seq: 10 },
    group: { async getChatHistory(cursor, limit) {
      assert.equal(cursor, 10);
      assert.equal(limit, 1);
      lookups++;
      return [{ message: [image('history')] }];
    } },
  };
  await f.watch([image('direct')], quote);
  await f.watch([], history);
  assert.equal(lookups, 0);
  f.configs.imageMonitor.monitorQuotedImages = true;
  await f.watch([image('quoted'), { type: 'image', data: { url: imageUrl('direct') } }], quote);
  await f.watch([], history);
  await f.watch([image('after-error')], { reply_id: 2, async getReply() { throw new Error('quote unavailable'); } });
  assert.equal(lookups, 2);
  assert.deepEqual(f.downloads.map(item => item.url), ['direct', 'quoted', 'direct', 'history', 'after-error'].map(imageUrl));
});

test('extractImageUrls preserves current-first message sources and never falls back to source seq', async t => {
  const f = await fixture(t);
  const quoted = {
    message_id: 101,
    user_id: 201,
    source: { seq: 11 },
    reply_id: 10,
    message: [image('current')],
    async getReply() {
      return { message_id: 901, message: [image('quoted')] };
    },
  };
  assert.deepEqual(plain(await f.extractImageUrls(quoted, 3, true)), [
    { url: imageUrl('current'), messageId: 101, source: 'current' },
    { url: imageUrl('quoted'), messageId: 901, source: 'quote' },
  ]);

  assert.deepEqual(plain(await f.extractImageUrls({
    message_id: 102,
    reply_id: 20,
    message: [image('current')],
    async getReply() {
      return { message: [image('quoted')] };
    },
  }, 3, true)), [
    { url: imageUrl('current'), messageId: 102, source: 'current' },
    { url: imageUrl('quoted'), messageId: 20, source: 'quote' },
  ]);

  assert.deepEqual(plain(await f.extractImageUrls({
    message_id: 103,
    source: { seq: 30 },
    message: [],
    async getReply() {
      return { message: [image('quoted')] };
    },
  }, 3, true)), [
    { url: imageUrl('quoted'), messageId: undefined, source: 'quote' },
  ]);

  assert.deepEqual(plain(await f.extractImageUrls({
    message_id: 104,
    source: {},
    message: [],
    async getReply() {
      return { message: [image('quoted')] };
    },
  }, 3, true)), [
    { url: imageUrl('quoted'), messageId: undefined, source: 'quote' },
  ]);
});

test('quoted images fill only the slots left by current images', async t => {
  const f = await fixture(t);
  const sources = await f.extractImageUrls({
    message_id: 101,
    message: [image('current-1'), image('current-2')],
    reply_id: 10,
    async getReply() {
      return { message_id: 901, message: [image('quoted-1'), image('quoted-2'), image('quoted-3')] };
    },
  }, 3, true);
  assert.deepEqual(plain(sources), [
    { url: imageUrl('current-1'), messageId: 101, source: 'current' },
    { url: imageUrl('current-2'), messageId: 101, source: 'current' },
    { url: imageUrl('quoted-1'), messageId: 901, source: 'quote' },
  ]);
});

test('a repeated quoted URL cannot obscure the current image source or consume its slot', async t => {
  const f = await fixture(t);
  const sources = await f.extractImageUrls({
    message_id: 101,
    message: [image('shared')],
    reply_id: 10,
    async getReply() {
      return { message_id: 901, message: [image('shared'), image('quoted-only')] };
    },
  }, 2, true);
  assert.deepEqual(plain(sources), [
    { url: imageUrl('shared'), messageId: 101, source: 'current' },
    { url: imageUrl('quoted-only'), messageId: 901, source: 'quote' },
  ]);
});

test('quoted and current images recall, log, and index their own message and user', async t => {
  const f = await fixture(t, {
    duplicateWindowMs: 0,
    storageEnabled: true,
    saveMemeImages: true,
    riskThreshold: 'high',
    violationAction: 'recall',
  }, {
    analyze: () => asJson(JSON.stringify({
      isMeme: true,
      memeCharacter: '芙宁娜',
      memeEmotion: 'happy',
      memeTags: ['水晶'],
      riskLevel: 'high',
      summary: 'fixture meme',
    })),
  });
  await f.watch([image('current')], {
    message_id: 100,
    user_id: 7,
    group_id: 123,
    reply_id: 1,
    async getReply() {
      return { message_id: 900, user_id: 42, message: [image('quoted')] };
    },
  });
  assert.deepEqual(f.recalls.map(item => item.messageId), [100, 900]);
  const reviews = f.readJsonLines('review-log.jsonl');
  assert.deepEqual(reviews.map(item => [item.imageSource, item.messageId, item.userId]), [
    ['current', '100', '7'],
    ['quote', '900', '42'],
  ]);
  const memes = f.readJsonLines('meme-index.jsonl');
  assert.deepEqual(memes.map(item => [item.imageSource, item.messageId, item.userId]), [
    ['current', '100', '7'],
    ['quote', '900', '42'],
  ]);
});

test('review and meme folder names cannot escape their data roots', async t => {
  const f = await fixture(t, {
    duplicateWindowMs: 0,
    storageEnabled: true,
    saveMemeImages: true,
    saveReviewImages: true,
    riskThreshold: 'high',
    violationAction: 'none',
  }, {
    analyze: () => asJson(JSON.stringify({
      isMeme: true,
      memeCharacter: '..',
      memeEmotion: 'happy',
      riskLevel: 'none',
      summary: 'synthetic path test',
    })),
  });
  await f.watch([image('folder-escape')], { message_id: 100, user_id: 7, group_id: '..' });
  const review = f.readJsonLines('review-log.jsonl')[0];
  assert.equal(review.memeSaved, false);
  assert.equal(review.memeSaveReason, 'unknown_character');
  assert.match(review.reviewRelativePath, /^reviews\/\d{4}-\d{2}-\d{2}\/unknown\//);
  assert.equal(fs.existsSync(path.join(path.dirname(f.storePath('review-log.jsonl')), 'happy')), false);
  assert.deepEqual(f.readJsonLines('meme-index.jsonl'), []);
});

test('multiple risky images from one message share a single confirmed recall', async t => {
  const f = await fixture(t, { duplicateWindowMs: 0, riskThreshold: 'high', violationAction: 'recall' }, {
    analyze: () => asJson(JSON.stringify({ isMeme: false, riskLevel: 'high' })),
  });
  await f.watch([image('risk-1'), image('risk-2')], { message_id: 100, user_id: 7, group_id: 123 });
  assert.deepEqual(f.recalls.map(item => item.messageId), [100]);
  const reviews = f.readJsonLines('review-log.jsonl');
  assert.deepEqual(reviews.map(item => [item.recalled, item.recallError]), [
    [true, ''],
    [true, ''],
  ]);
});

test('a quoted image without a source message ID skips recall instead of deleting the current message', async t => {
  const f = await fixture(t, { duplicateWindowMs: 0, riskThreshold: 'high', violationAction: 'recall' }, {
    analyze: () => asJson(JSON.stringify({ isMeme: false, riskLevel: 'high' })),
  });
  await f.watch([{ type: 'text', text: 'current message' }], {
    message_id: 100,
    user_id: 7,
    source: { seq: 30 },
    async getReply() {
      return { user_id: 42, message: [image('quoted')] };
    },
  });
  assert.deepEqual(f.recalls, []);
  const review = f.readJsonLines('review-log.jsonl')[0];
  assert.equal(review.imageSource, 'quote');
  assert.equal(review.messageId, '');
  assert.equal(review.recallError, 'missing_source_message_id');
  assert.match(f.warnings.join('\n'), /missing_source_message_id/);
});

test('unconfirmed recall results are logged as recall failures without recognition fallback', async t => {
  for (const [label, result] of [
    ['no adapter result', null],
    ['failed API response', { status: 'failed', retcode: 1404 }],
    ['false retcode', { retcode: false }],
    ['empty retcode', { retcode: '' }],
    ['array code', { code: [0] }],
    ['NaN code', { code: NaN }],
  ]) {
    const f = await fixture(t, {
      duplicateWindowMs: 0,
      riskThreshold: 'high',
      violationAction: 'recall',
      fallbackReply: 'recognition failed',
    }, {
      analyze: () => asJson(JSON.stringify({ isMeme: false, riskLevel: 'high' })),
      deleteMsg: () => result,
    });
    await f.watch([image(label)], { message_id: 100, user_id: 7, group_id: 123 });
    const review = f.readJsonLines('review-log.jsonl')[0];
    assert.equal(review.recalled, false, label);
    assert.equal(review.recallError, 'recall_failed', label);
    assert.equal(f.usage.filter(entry => entry.stage === 'error').length, 0, label);
    assert.deepEqual(f.replies, [], label);
  }
});

test('recall exceptions stay local and do not trigger recognition failure handling', async t => {
  const f = await fixture(t, {
    duplicateWindowMs: 0,
    riskThreshold: 'high',
    violationAction: 'recall',
    fallbackReply: 'recognition failed',
  }, {
    analyze: () => asJson(JSON.stringify({ isMeme: false, riskLevel: 'high' })),
    deleteMsg(event, messageId) {
      if (messageId === 100) throw new Error('adapter exploded');
      return { status: 'ok', retcode: 0 };
    },
  });
  await f.watch([image('current')], {
    message_id: 100,
    user_id: 7,
    group_id: 123,
    reply_id: 1,
    async getReply() {
      return { message_id: 900, user_id: 42, message: [image('quoted')] };
    },
  });
  assert.deepEqual(f.recalls.map(item => item.messageId), [100, 900]);
  const reviews = f.readJsonLines('review-log.jsonl');
  assert.deepEqual(reviews.map(item => [item.imageSource, item.recalled, item.recallError]), [
    ['current', false, 'adapter exploded'],
    ['quote', true, ''],
  ]);
  assert.equal(f.usage.filter(entry => entry.stage === 'success').length, 2);
  assert.equal(f.usage.filter(entry => entry.stage === 'error').length, 0);
  assert.deepEqual(f.replies, []);
});

test('Message.deleteMsg returns null when sendApi is unavailable', async () => {
  const { default: Message } = await loadModule('lib/yunzai/message.js', {}, { logger });
  assert.equal(await Message.deleteMsg({}, 100), null);
  assert.equal(await Message.deleteMsg({ bot: {} }, 100), null);
});

test('Message.deleteMsg returns null for failed or unconfirmed API responses', async () => {
  const { default: Message } = await loadModule('lib/yunzai/message.js', {}, { logger });
  for (const result of [
    undefined,
    false,
    {},
    { status: 'failed', retcode: 1404 },
    { status: 'ok', retcode: 1 },
    { success: false },
  ]) {
    const event = { adapter_name: 'OneBot11', bot: { sendApi: async () => result } };
    assert.equal(await Message.deleteMsg(event, 100), null);
  }
});

test('Message.deleteMsg preserves explicitly successful API responses', async () => {
  const { default: Message } = await loadModule('lib/yunzai/message.js', {}, { logger });
  for (const result of [true, { status: 'ok' }, { retcode: 0 }, { status: 'ok', retcode: 0 }]) {
    const calls = [];
    const event = { adapter_name: 'OneBot11', bot: { sendApi: async (api, params) => {
      calls.push({ api, params });
      return result;
    } } };
    assert.equal(await Message.deleteMsg(event, 100), result);
    assert.deepEqual(plain(calls), [{ api: 'delete_msg', params: { message_id: 100 } }]);
  }
});

test('isDeleteMsgSuccess accepts only literal zero retcode and code values', async () => {
  const { isDeleteMsgSuccess } = await loadModule('lib/yunzai/message.js', {}, { logger });
  for (const field of ['retcode', 'code']) {
    for (const value of [0, -0, '0', ' 0 ', '\t0\n']) {
      assert.equal(isDeleteMsgSuccess({ [field]: value }), true, `${field}: ${String(value)}`);
    }
    for (const value of ['', ' ', '00', '0.0', '+0', '-0', '0e0', false, true, [], [0], {}, NaN, Infinity, null, 0n]) {
      assert.equal(isDeleteMsgSuccess({ [field]: value }), false, `${field}: ${String(value)}`);
    }
  }
  assert.equal(isDeleteMsgSuccess({ retcode: 0, code: 1 }), false);
  assert.equal(isDeleteMsgSuccess({ retcode: 0, code: '' }), false);
  assert.equal(isDeleteMsgSuccess({ status: 'failed', retcode: 0 }), false);
  assert.equal(isDeleteMsgSuccess(true), true);
  assert.equal(isDeleteMsgSuccess({ status: ' OK ', retcode: 0 }), true);
  assert.equal(isDeleteMsgSuccess(0), false);
  assert.equal(isDeleteMsgSuccess('0'), false);
});

test('Message.deleteMsg follows OneBot, Lagrange, Milky, and Satori recall contracts', async () => {
  const { default: Message } = await loadModule('lib/yunzai/message.js', {}, { logger });
  const cases = [
    {
      label: 'OneBot app name',
      event: { group_id: 123, bot: { version: { app_name: 'NapCat.OneBot' } } },
      expected: { api: 'delete_msg', params: { message_id: 100 } },
    },
    {
      label: 'Lagrange adapter name',
      event: { group_id: 123, adapter_name: 'Lagrange.OneBot' },
      expected: { api: 'delete_msg', params: { message_id: 100 } },
    },
    {
      label: 'Milky nested adapter name',
      event: { group_id: 123, bot: { adapter: { name: ' milky ' } } },
      expected: { api: 'recall_message', params: { message_id: '100', group_id: '123' } },
    },
    {
      label: 'Satori event adapter name',
      event: { group_id: 123, channel_id: 'channel-123', adapter_name: 'satori' },
      expected: { api: 'message.delete', params: { channel_id: 'channel-123', message: '100' } },
    },
    {
      label: 'Satori group channel fallback',
      event: { group_id: 123, adapter_name: 'Satori' },
      expected: { api: 'message.delete', params: { channel_id: '123', message: '100' } },
    },
  ];
  for (const { label, event, expected } of cases) {
    const calls = [];
    const result = { retcode: 0 };
    const sendApi = async (api, params) => {
      calls.push({ api, params });
      return result;
    };
    event.bot = { ...event.bot, sendApi };
    assert.equal(await Message.deleteMsg(event, 100), result, label);
    assert.deepEqual(plain(calls), [expected], label);
  }
});

test('Message.deleteMsg never sends OneBot delete_msg for unknown adapters', async () => {
  const { default: Message } = await loadModule('lib/yunzai/message.js', {}, { logger });
  for (const adapter_name of ['', 'icqq', 'ComWechat', 'unknown-adapter']) {
    const calls = [];
    const event = {
      group_id: 123,
      adapter_name,
      bot: { sendApi: async (api, params) => {
        calls.push({ api, params });
        return { retcode: 0 };
      } },
    };
    assert.equal(await Message.deleteMsg(event, 100), null, adapter_name || 'missing adapter');
    assert.deepEqual(calls, [], adapter_name || 'missing adapter');
  }
});

test('meme disk failures stay local while risky images are recalled and logged', async t => {
  const f = await fixture(t, {
    duplicateWindowMs: 0,
    storageEnabled: true,
    saveMemeImages: true,
    riskThreshold: 'high',
    violationAction: 'recall',
    fallbackReply: 'recognition failed',
  }, {
    analyze: () => asJson(JSON.stringify({
      isMeme: true,
      memeCharacter: '芙宁娜',
      memeEmotion: 'happy',
      riskLevel: 'high',
    })),
    fs: {
      writeFileSync(filePath, ...args) {
        if (String(filePath).replace(/\\/g, '/').includes('/memes/')) {
          throw new Error('meme disk unavailable');
        }
        return fs.writeFileSync(filePath, ...args);
      },
    },
  });
  await f.watch([image('meme-disk-failure')], { message_id: 100, user_id: 7, group_id: 123 });
  assert.deepEqual(f.recalls.map(item => item.messageId), [100]);
  const reviews = f.readJsonLines('review-log.jsonl');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].memeSaved, false);
  assert.equal(reviews[0].memeSaveReason, 'save_failed');
  assert.equal(reviews[0].memeSaveError, 'meme disk unavailable');
  assert.equal(reviews[0].recalled, true);
  assert.equal(reviews[0].recallError, '');
  assert.equal(f.usage.filter(entry => entry.stage === 'success').length, 1);
  assert.equal(f.usage.filter(entry => entry.stage === 'error').length, 0);
  assert.deepEqual(f.replies, []);
  assert.deepEqual(f.readJsonLines('meme-index.jsonl'), []);
});

test('meme index failures stay local while risky images are alerted and logged', async t => {
  const f = await fixture(t, {
    duplicateWindowMs: 0,
    storageEnabled: true,
    saveMemeImages: true,
    riskThreshold: 'high',
    violationAction: 'alert',
    fallbackReply: 'recognition failed',
  }, {
    analyze: () => asJson(JSON.stringify({
      isMeme: true,
      memeCharacter: '芙宁娜',
      memeEmotion: 'happy',
      riskLevel: 'high',
    })),
    fs: {
      appendFileSync(filePath, ...args) {
        if (path.basename(filePath) === 'meme-index.jsonl') {
          throw new Error('meme index unavailable');
        }
        return fs.appendFileSync(filePath, ...args);
      },
    },
  });
  await f.watch([image('meme-index-failure')], { message_id: 100, user_id: 7, group_id: 123 });
  assert.deepEqual(f.recalls, []);
  assert.deepEqual(f.replies, ['图片监控提示：检测到疑似违规图片，风险等级 high。']);
  const reviews = f.readJsonLines('review-log.jsonl');
  assert.equal(reviews.length, 1);
  assert.equal(reviews[0].memeSaved, false);
  assert.equal(reviews[0].memeSaveReason, 'save_failed');
  assert.equal(reviews[0].memeSaveError, 'meme index unavailable');
  assert.equal(reviews[0].alerted, true);
  assert.equal(reviews[0].recalled, false);
  assert.equal(reviews[0].recallError, '');
  assert.equal(f.usage.filter(entry => entry.stage === 'success').length, 1);
  assert.equal(f.usage.filter(entry => entry.stage === 'error').length, 0);
  assert.deepEqual(f.readJsonLines('meme-index.jsonl'), []);
});

test('string false is not saved as a meme', async t => {
  const f = await fixture(t, { duplicateWindowMs: 0, storageEnabled: true, saveMemeImages: true }, {
    analyze: () => asJson(JSON.stringify({
      isMeme: 'false', memeCharacter: '芙宁娜', memeEmotion: 'happy', riskLevel: 'none',
    })),
  });
  await f.watch([image('not-a-meme')], { message_id: 100, user_id: 7 });
  const review = f.readJsonLines('review-log.jsonl')[0];
  assert.equal(review.isMeme, false);
  assert.equal(review.memeSaved, false);
  assert.deepEqual(f.readJsonLines('meme-index.jsonl'), []);
});

test('failed or empty reviews can retry within the window and then deduplicate', async t => {
  for (const storageEnabled of [true, false]) {
    let attempt = 0;
    const f = await fixture(t, { storageEnabled, fallbackTimeoutReply: 'timeout reply' }, {
      analyze() {
        attempt++;
        if (attempt === 1) throw new Error('fake timeout');
        return attempt === 2 ? asJson('{}') : asJson();
      },
    });
    await f.watch([image('retry')]);
    assert.equal(fs.existsSync(f.storePath('md5-index.jsonl')), false);
    assert.deepEqual(f.replies, ['timeout reply']);
    await f.watch([image('retry')]);
    assert.equal(fs.existsSync(f.storePath('md5-index.jsonl')), false);
    await f.watch([image('retry')]);
    await f.watch([image('retry')]);
    assert.equal(f.requests.length, 3);
    assert.equal(fs.existsSync(f.storePath('md5-index.jsonl')), !storageEnabled);
  }
});

test('a zero duplicate window disables only short-term dedup and keeps persistent MD5 dedup without storage', async t => {
  const stored = await fixture(t, { storageEnabled: true, duplicateWindowMs: 0 });
  await stored.watch([image('same')]);
  await stored.watch([image('same')]);
  assert.equal(stored.requests.length, 2);
  assert.equal(fs.existsSync(stored.storePath('md5-index.jsonl')), false);

  const withoutStorage = await fixture(t, { storageEnabled: false, duplicateWindowMs: 0 });
  await withoutStorage.watch([image('same')]);
  await withoutStorage.watch([image('same')]);
  assert.equal(withoutStorage.requests.length, 1);
  assert.equal(withoutStorage.readJsonLines('md5-index.jsonl').length, 1);
});

test('duplicate window help distinguishes the short-term window from persistent MD5 dedup', () => {
  const html = fs.readFileSync(new URL('../webConsole/public/api-settings.html', import.meta.url), 'utf8');
  assert.match(html, /0 表示关闭短期去重窗口/);
  assert.match(html, /关闭本地存储时，持久化 MD5 去重仍生效/);
});

test('an in-flight hash cannot expire or be cleared by another message', async t => {
  let start;
  let finish;
  const started = new Promise(resolve => { start = resolve; });
  const pending = new Promise((_, reject) => { finish = reject; });
  let analysisCalls = 0;
  const f = await fixture(t, { duplicateWindowMs: 10 }, {
    download: () => Buffer.from('same picture'),
    analyze() {
      if (++analysisCalls === 1) {
        start();
        return pending;
      }
      return asJson();
    },
  });
  const first = f.watch([image('original')]);
  await started;
  f.advance(40000);
  await f.watch([image('alias-1')]);
  await f.watch([image('alias-2')]);
  assert.equal(f.requests.length, 1);
  finish(new Error('provider failed'));
  await first;
  await f.watch([image('alias-1')]);
  assert.equal(f.requests.length, 2);
  f.advance(9);
  await f.watch([image('alias-2')]);
  assert.equal(f.requests.length, 2);
  f.advance(1);
  await f.watch([image('alias-2')]);
  assert.equal(f.requests.length, 3);
});

test('old successful hashes are evicted when the cache fills', async t => {
  const f = await fixture(t, { duplicateWindowMs: 3600000, maxImagesPerMessage: 10 });
  for (let i = 0; i < 205; i++) {
    await f.watch(Array.from({ length: 10 }, (_, n) => image(i * 10 + n)));
  }
  assert.equal(f.requests.length, 2050);
  await f.watch([image(2049), image(0)]);
  assert.equal(f.requests.length, 2051);
  assert.equal(f.requests.at(-1).body.messages[0].content[1].image_url.url, imageUrl(0));
});

test('fallback-only and primary-to-fallback reviews use the configured fallback model', async t => {
  const only = await fixture(t, { apiKey: 'your-api-key', fallbackApi: fallback });
  await only.watch([image('fallback-only')]);
  assert.equal(only.requests.length, 1);
  assert.equal(only.requests[0].config.baseURL, fallback.apiBase);
  assert.equal(only.requests[0].body.model, fallback.model);
  assert.equal(only.usage[0].scene, 'image_monitor_review_fallback');

  const switched = await fixture(t, { fallbackApi: fallback }, {
    analyze(config) {
      if (config.baseURL === primary.apiBase) throw new Error('primary unavailable');
      return asJson();
    },
  });
  await switched.watch([image('fallback-on-error')]);
  await switched.watch([image('fallback-on-error')]);
  assert.deepEqual(switched.requests.map(item => item.body.model), [primary.model, fallback.model]);
});

test('status, group health, and simulator agree on provider and switch readiness', async () => {
  const { buildHealthItems } = await loadModule('apps/status.js', {
    '../lib/config/configControl.js': { default: { get: () => ({}) } },
    '../lib/system/version.js': { default: {} },
    '../constants/path.js': { default: {} },
    '../lib/ai/apiFallback.js': apiFallback,
    '../lib/ai/usageLogger.js': { getLatestUsageEntrySync() {}, getUsageOverviewSync() {} },
    '../lib/ai/imageUsageLogger.js': { getDailyImageUsageSummarySync() {} },
    '../lib/webConsole/webConsoleConfig.js': { getPricingConfig() {} },
    '../lib/webConsole/groupManagementHealth.js': health,
    '../lib/system/statusImageRenderer.js': { renderStatusImage() {} },
    '../lib/system/botIdentity.js': { resolveBotIdentity() {} },
    fs: { default: {} }, path: { default: {} }, os: { default: {} }, child_process: { execFileSync() {} },
  });
  const { createQqSimulatorConsole } = await loadModule('lib/webConsole/qqSimulatorConsole.js', {
    path: { default: path }, 'fs/promises': { default: fs.promises },
    '../core/meme.js': { default: {} },
    './qqSimulatorScenarioStore.js': { createQqSimulatorScenarioStore: () => ({}) },
    './qqSimulatorCommandRegistry.js': { createQqSimulatorCommandRegistry: () => ({ matchCommand: () => null }) },
    './groupManagementHealth.js': health,
  });
  const groups = [{ groupId: '10001', config: { imageMonitor: { allowed: true } } }];
  const groupHealth = health.createGroupManagementHealth();
  const configs = { config: { ai: false, imageMonitor: true }, imageMonitor: { enabled: true } };
  const simulator = createQqSimulatorConsole({ ConfigControl: { get: () => configs } });
  for (const [mainEnabled, patch, role, model, issue] of [
    [true, { fallbackApi: fallback }, 'fallback', fallback.model, ''],
    [true, { ...primary, fallbackApi: fallback }, 'primary', primary.model, ''],
    [true, { ...primary, model: '  ', fallbackApi: fallback }, 'fallback', fallback.model, ''],
    [true, { ...primary, apiKey: 'your-api-key', fallbackApi: fallback }, 'fallback', fallback.model, ''],
    [true, { fallbackApi: { ...fallback, apiKey: '  ' } }, '', '', 'image_monitor_api_config_incomplete'],
    [true, { fallbackApi: { ...fallback, apiKey: 'your api key' } }, '', '', 'image_monitor_api_config_incomplete'],
    [true, { fallbackApi: { ...fallback, enabled: 'true' } }, '', '', 'image_monitor_api_config_incomplete'],
    [undefined, { fallbackApi: fallback }, '', '', 'global_image_monitor_disabled_with_group_scope'],
    [true, { enabled: false, fallbackApi: fallback }, '', '', 'global_image_monitor_disabled_with_group_scope'],
  ]) {
    configs.config.imageMonitor = mainEnabled;
    configs.imageMonitor = { enabled: true, ...patch };
    const checks = groupHealth.buildPayload(groups, configs, { botAvailable: true, groupCount: 1 });
    assert.equal(checks.integrations.imageMonitor.ready, Boolean(role));
    assert.equal(checks.items.find(item => item.level === 'error')?.code || '', issue);
    const monitorStatus = buildHealthItems(configs).find(item => item.label === '图片监控');
    // 三态健康：主开关/自身开关关闭或主开关缺失 -> idle（未启用）；两开关都开但模型配置不完整 -> warn
    const expectedTone = role ? 'success' : (mainEnabled === true && configs.imageMonitor.enabled === true ? 'warn' : 'idle');
    assert.equal(monitorStatus.tone, expectedTone);
    if (role) assert.ok(monitorStatus.detail.includes(model));
    const output = await simulator.buildQqSimulatorSendPayload({
      userId: '20001', groupId: '10001', includeAt: false, images: [imageUrl(1)], dispatchMode: 'replay',
    });
    const action = output.actions.find(item => item.type === 'would_review_image');
    const trace = output.timeline.find(item => item.stage === 'image-monitor.review');
    assert.equal(action?.providerRole || '', role);
    assert.equal(action?.model || '', model);
    assert.equal(trace.status, role ? 'matched' : 'skipped');
    assert.doesNotMatch(JSON.stringify(checks) + JSON.stringify(output), /fake-(?:primary|fallback)/);
  }

  for (const [enabled, config, expected] of [
    // 未开启（含字符串 'true' 未归一化）归为 idle；严格开启但地址不全才为 warn
    [undefined, { apiUrl: 'https://search.invalid' }, 'idle'],
    ['true', { apiUrl: 'https://search.invalid' }, 'idle'],
    [true, { apiUrl: 'https://search.invalid' }, 'success'],
    [true, { fallbackApi: { enabled: true, apiUrl: 'https://search.invalid' } }, 'success'],
    [true, { apiMode: 'deepseek', deepseek: { baseUrl: 'https://search.invalid' } }, 'success'],
    [true, { apiMode: 'deepseek', apiUrl: 'https://search.invalid' }, 'warn'],
    [true, { openReach: { enabled: true } }, 'success'],
  ]) {
    configs.coreConfig = { tools: { search: { enabled, ...config } } };
    assert.equal(buildHealthItems(configs).find(item => item.label === '搜索/Skill').tone, expected);
  }
});

test('persistent MD5 index is bounded and keeps the newest hashes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-md5-index-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'md5-index.jsonl');
  const hash = value => crypto.createHash('md5').update(String(value)).digest('hex');
  const store = md5Store.createPersistentMd5Store({
    filePath,
    maxEntries: 2,
    logger: { warn() {} },
  });
  store.add(hash('first'));
  store.add(hash('second'));
  assert.equal(store.size(), 2);
  store.add(hash('third'));
  assert.equal(store.size(), 2);
  assert.equal(store.has(hash('first')), false);
  assert.equal(store.has(hash('second')), true);
  assert.equal(store.has(hash('third')), true);
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 2);
  const reloaded = md5Store.createPersistentMd5Store({
    filePath,
    maxEntries: 2,
    logger: { warn() {} },
  });
  assert.equal(reloaded.size(), 2);
  assert.equal(reloaded.has(hash('first')), false);
  assert.equal(reloaded.has(hash('third')), true);
});

test('JSONL helper keeps the newest lines and bounds tail reads', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crystelf-jsonl-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'review-log.jsonl');
  const maxBytes = 300;
  for (let index = 0; index < 80; index += 1) {
    jsonlStore.appendJsonLineFile(filePath, {
      index,
      padding: 'x'.repeat(20),
    }, { maxBytes, keepLines: 4 });
  }
  const size = fs.statSync(filePath).size;
  assert.ok(size <= maxBytes + 128, `JSONL 必须在追加时压缩，实际 ${size} 字节`);
  const lines = fs.readFileSync(filePath, 'utf8').trim().split('\n').filter(Boolean);
  assert.ok(lines.length <= 8, '压缩后文件行数受大小上限约束');
  assert.equal(JSON.parse(lines.at(-1)).index, 79);

  const tail = jsonlStore.readJsonLinesFile(filePath, { maxBytes: 120, maxLines: 3 });
  assert.ok(tail.length <= 3);
  assert.equal(tail.at(-1).index, 79);
  assert.ok(tail.every(item => Number.isInteger(item.__line)));
});
