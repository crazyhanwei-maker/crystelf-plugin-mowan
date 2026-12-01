import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import ConfigControl from '../config/configControl.js';
import {
  buildDeepSeekSearchPayload,
  buildDeepSeekToolUrls,
  downloadWebFile,
  extractDeepSeekFetchResult,
  fetchWebMarkdown,
  formatDeepSeekSearchResponse,
  getBuiltinTools,
  isDeepSeekSearchMode,
  normalizeSearchApiMode,
  searchWeb,
} from './toolRegistry.js';

globalThis.logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  mark: () => {},
};

test('DeepSeek 工具模式只识别 deepseek，其他值保持默认', () => {
  assert.equal(normalizeSearchApiMode('deepseek'), 'deepseek');
  assert.equal(normalizeSearchApiMode('DEEPSEEK'), 'deepseek');
  assert.equal(normalizeSearchApiMode('default'), 'default');
  assert.equal(normalizeSearchApiMode(''), 'default');
  assert.equal(normalizeSearchApiMode('other'), 'default');
  assert.equal(isDeepSeekSearchMode({ apiMode: 'deepseek' }), true);
  assert.equal(isDeepSeekSearchMode({ apiMode: 'default' }), false);
});

test('搜索和读取工具都只在 enabled 为布尔 true 时启用', async () => {
  const originalGet = ConfigControl.get;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('禁用搜索后不应发起请求');
  try {
    for (const enabled of [false, undefined, 'false', 'true', 1]) {
      ConfigControl.get = async () => ({ tools: { search: { enabled, apiMode: 'deepseek' } } });
      const expected = { success: false, error: '内置搜索工具未启用' };
      assert.deepEqual(await searchWeb({ query: 'synthetic' }), expected);
      assert.deepEqual(await fetchWebMarkdown({ url: 'https://synthetic.example.test/' }), expected);
    }
  } finally {
    ConfigControl.get = originalGet;
    globalThis.fetch = originalFetch;
  }
});

test('网页文件下载拒绝本机、内网和 IPv6 转换地址，不发起真实请求', async () => {
  const originalGet = ConfigControl.get;
  ConfigControl.get = async () => ({
    tools: { webAgent: { enabled: true, allowDownloads: true, maxDownloadBytes: 1024 * 1024 } },
  });
  try {
    for (const url of [
      'http://127.0.0.1:9/private.txt',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:0:127.0.0.1]/private.txt',
    ]) {
      const result = await downloadWebFile({ url }, { groupId: 'synthetic-group', event: {} });
      assert.equal(result.success, false, url);
      assert.match(result.error, /local or private network/i, url);
    }
  } finally {
    ConfigControl.get = originalGet;
  }
});

test('DeepSeek 工具接口地址按 Base URL 拼接并去掉末尾斜杠', () => {
  assert.deepEqual(buildDeepSeekToolUrls('https://chat.example.com/freechatapi/v1/'), {
    baseUrl: 'https://chat.example.com/freechatapi/v1',
    searchUrl: 'https://chat.example.com/freechatapi/v1/tools/search',
    fetchUrl: 'https://chat.example.com/freechatapi/v1/tools/fetch',
  });
  assert.deepEqual(buildDeepSeekToolUrls(''), {
    baseUrl: '',
    searchUrl: '',
    fetchUrl: '',
  });
});

test('DeepSeek 搜索参数映射 limit/fetch_full/site/filetype', () => {
  const payload = buildDeepSeekSearchPayload({
    query: 'DeepSeek 模型',
    site: 'github.com',
    filetype: 'pdf',
    limit: 3,
    fetch_full: true,
  }, { maxResults: 5 });
  assert.equal(payload.query, 'DeepSeek 模型 site:github.com filetype:pdf');
  assert.equal(payload.count, 3);
  assert.equal(payload.need_content, true);

  const defaults = buildDeepSeekSearchPayload({ query: '普通搜索' }, { maxResults: 5, fetchFull: false });
  assert.equal(defaults.count, 5);
  assert.equal(defaults.need_content, false);
  assert.equal(defaults.query, '普通搜索');

  const alreadyScoped = buildDeepSeekSearchPayload({ query: '模型 site:github.com', site: 'github.com' }, {});
  assert.equal(alreadyScoped.query, '模型 site:github.com');
});

test('DeepSeek 搜索结果映射 site_name/date/rerank_score/summary', () => {
  const result = formatDeepSeekSearchResponse({
    total_results: 1,
    results: [{
      title: 'DeepSeek 发布',
      url: 'https://example.com/news',
      snippet: '短摘要',
      summary: '长摘要',
      content: '正文',
      site_name: 'Example News',
      date: '2026-09-10T00:00:00+00:00',
      rerank_score: 2.4,
      authority: 4,
    }],
  }, { limit: 1 }, {}, { query: 'DeepSeek', count: 1 });
  assert.equal(result.success, true);
  assert.equal(result.provider, 'deepseek');
  assert.equal(result.count, 1);
  assert.equal(result.results[0].source, 'Example News');
  assert.equal(result.results[0].domain, 'example.com');
  assert.equal(result.results[0].publish_time, '2026-09-10T00:00:00+00:00');
  assert.equal(result.results[0].score, 2.4);
  assert.equal(result.results[0].authority, 4);
  assert.equal(result.results[0].summary, '长摘要');
  assert.equal(result.results[0].content, '正文');
});

test('search_web DeepSeek 模式实际走 /tools/search 并映射结果', async () => {
  let received = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      received = {
        url: req.url,
        authorization: req.headers.authorization || '',
        body: body ? JSON.parse(body) : null,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        results: [{
          title: 'DeepSeek 发布',
          url: 'https://example.com/news',
          snippet: '短摘要',
          summary: '长摘要',
          content: '',
          site_name: 'Example News',
          date: '2026-09-10T00:00:00+00:00',
          rerank_score: 2.4,
        }],
      }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const originalGet = ConfigControl.get;
  ConfigControl.get = async key => {
    if (key !== 'coreConfig') return {};
    return {
      tools: {
        search: {
          enabled: true,
          apiMode: 'deepseek',
          maxResults: 2,
          fetchFull: true,
          timeoutMs: 5000,
          deepseek: {
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: 'deepseek-key',
          },
        },
      },
    };
  };
  try {
    const tools = await getBuiltinTools({ groupId: 10001 });
    const searchTool = tools.find(tool => tool.name === 'search_web');
    assert(searchTool, 'search_web 工具未注册');
    const result = await searchTool.handler({
      query: 'DeepSeek',
      site: 'example.com',
      limit: 2,
    });
    assert.equal(result.success, true);
    assert.equal(result.provider, 'deepseek');
    assert.equal(result.results[0].source, 'Example News');
    assert.equal(result.results[0].publish_time, '2026-09-10T00:00:00+00:00');
    assert.ok(received, 'mock 服务没有收到请求');
    assert.equal(received.url, '/tools/search');
    assert.equal(received.authorization, 'Bearer deepseek-key');
    assert.equal(received.body.query, 'DeepSeek site:example.com');
    assert.equal(received.body.count, 2);
    assert.equal(received.body.need_content, true);
  } finally {
    ConfigControl.get = originalGet;
    await new Promise(resolve => server.close(resolve));
  }
});

test('DeepSeek 网页读取同步返回 content 并按长度截断', () => {
  const top = extractDeepSeekFetchResult({ title: '标题', content: '# 正文\n\n更多内容' }, 'https://example.com', 4);
  assert.equal(top.success, true);
  assert.equal(top.provider, 'deepseek');
  assert.equal(top.title, '标题');
  assert.equal(top.markdown, '# 正文');
  assert.equal(top.size, 4);

  const nested = extractDeepSeekFetchResult({ data: { title: '嵌套', content: '内容' } }, 'https://example.com', 100);
  assert.equal(nested.success, true);
  assert.equal(nested.title, '嵌套');
  assert.equal(nested.markdown, '内容');

  const empty = extractDeepSeekFetchResult({ title: '空', content: '' }, 'https://example.com', 100);
  assert.equal(empty.success, false);
});
