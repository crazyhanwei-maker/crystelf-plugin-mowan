import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isForwardSegment,
  getForwardId,
  normalizeForwardNodes,
  fetchForwardNodes,
  formatForwardNodesText,
  expandForwardSegment,
  expandForwardSegmentText,
  buildGroupHistoryContextBlock,
  clearForwardCache,
} from './forwardMessage.js';

test('isForwardSegment / getForwardId 兼容 OneBot 与 icqq 结构', () => {
  assert.equal(isForwardSegment({ type: 'forward', data: { id: 'fw-onebot' } }), true);
  assert.equal(isForwardSegment({ type: 'forward', id: 'fw-icqq' }), true);
  assert.equal(isForwardSegment({ type: 'text', text: 'hi' }), false);
  assert.equal(isForwardSegment(null), false);
  assert.equal(getForwardId({ type: 'forward', data: { id: 'fw-onebot' } }), 'fw-onebot');
  assert.equal(getForwardId({ type: 'forward', id: 'fw-icqq' }), 'fw-icqq');
  assert.equal(getForwardId({ type: 'forward', data: { resid: 'res-1' } }), 'res-1');
  assert.equal(getForwardId({ type: 'text', text: 'x' }), '');
});

test('fetchForwardNodes：OneBot sendApi 读取并缓存，二次调用不发请求', async () => {
  clearForwardCache();
  const calls = [];
  const e = {
    self_id: 10001,
    bot: {
      sendApi: async (api, params) => {
        calls.push({ api, params });
        return {
          status: 'ok',
          retcode: 0,
          data: {
            messages: [
              { sender: { nickname: '张三', user_id: 111 }, message: [{ type: 'text', text: '第一条消息' }] },
              { sender: { card: '李四', nickname: '李四原名' }, message: '第二条纯文本' },
              { sender: { nickname: '王五' }, message: [{ type: 'text', text: '看图' }, { type: 'image', url: 'https://x/y.jpg' }] },
              { sender: { nickname: '空反馈' }, message: [{ type: 'xml', data: 'x' }] },
            ],
          },
        };
      },
    },
  };
  const nodes = await fetchForwardNodes(e, 'fw-1');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].api, 'get_forward_msg');
  assert.equal(calls[0].params.id, 'fw-1');
  assert.equal(calls[0].params.message_id, 'fw-1');
  assert.deepEqual(nodes, [
    { nickname: '张三', text: '第一条消息' },
    { nickname: '李四', text: '第二条纯文本' },
    { nickname: '王五', text: '看图[图片]', images: ['https://x/y.jpg'] },
  ]);
  // 二次读取命中缓存
  const again = await fetchForwardNodes(e, 'fw-1');
  assert.equal(calls.length, 1, '缓存命中后不应再次调用 sendApi');
  assert.deepEqual(again, nodes);
});

test('fetchForwardNodes：sendApi 抛错或缺失时回退 icqq group.getForwardMsg', async () => {
  clearForwardCache();
  let groupCalls = 0;
  const e = {
    self_id: 20002,
    bot: { sendApi: async () => { throw new Error('not a onebot api'); } },
    group: {
      getForwardMsg: async (id) => {
        groupCalls += 1;
        assert.equal(id, 'fw-icq');
        return [
          { user_id: 222, nickname: '甲', message: [{ type: 'text', text: '你好甲' }] },
          { user_id: 333, nickname: '乙', message: [{ type: 'text', text: '你好乙' }, { type: 'image', url: 'u' }] },
        ];
      },
    },
  };
  const nodes = await fetchForwardNodes(e, 'fw-icq');
  assert.equal(groupCalls, 1);
  assert.deepEqual(nodes, [
    { nickname: '甲', text: '你好甲' },
    { nickname: '乙', text: '你好乙[图片]', images: ['u'] },
  ]);
});

test('fetchForwardNodes：支持 node 包裹节点与纯字符串数组', () => {
  const nodes = normalizeForwardNodes({
    data: {
      messages: [
        { type: 'node', data: { nickname: '包裹人', content: [{ type: 'text', text: '包裹内容' }] } },
        { sender: { nickname: '直发人' }, message: [{ type: 'at', qq: 999 }, { type: 'text', text: '被at' }] },
      ],
    },
  });
  assert.deepEqual(nodes, [
    { nickname: '包裹人', text: '包裹内容' },
    { nickname: '直发人', text: '@999被at' },
  ]);
});

test('normalizeForwardNodes：兼容 NapCat 节点(content 空数组、message 有内容) 与 data.content 消息对象', () => {
  const napcatNodes = normalizeForwardNodes({
    data: {
      messages: [
        {
          type: 'node',
          data: {
            user_id: '10001',
            nickname: '甲',
            message: [{ type: 'text', data: { text: '真实内容' } }, { type: 'image', data: { url: 'x' } }],
            content: [],
          },
        },
        {
          type: 'node',
          data: { user_id: '10002', nickname: '乙', message: [], content: [{ type: 'text', text: 'content内容' }] },
        },
      ],
    },
  });
  assert.deepEqual(napcatNodes, [
    { nickname: '甲', text: '真实内容[图片]', images: ['x'] },
    { nickname: '乙', text: 'content内容' },
  ]);

  const inlineMessages = normalizeForwardNodes([
    { sender: { nickname: '丙', card: '丙卡' }, message: [{ type: 'text', data: { text: '内联消息' } }] },
  ]);
  assert.deepEqual(inlineMessages, [{ nickname: '丙卡', text: '内联消息' }]);
});

test('expandForwardSegmentText：优先使用段内联 content，不触发 API 也不消耗预算', async () => {
  clearForwardCache();
  let apiCalls = 0;
  const e = {
    self_id: 50001,
    bot: { sendApi: async () => { apiCalls += 1; return { data: { messages: [{ sender: { nickname: 'API' }, message: [{ type: 'text', text: 'api文本' }] }] } }; } },
  };
  const segment = {
    type: 'forward',
    id: 'fw-inline',
    content: [{ sender: { nickname: '甲' }, message: [{ type: 'text', data: { text: '内联内容' } }] }],
  };
  const budget = { remaining: 0 };
  const text = await expandForwardSegmentText(e, segment, { budget });
  assert.ok(text.includes('甲: 内联内容'));
  assert.equal(apiCalls, 0);
  assert.equal(budget.remaining, 0);
});

test('fetchForwardNodes：优先用 forward 段 id，失败后回退承载消息的 message_id', async () => {
  clearForwardCache();
  let calls = 0;
  const shortIdCalls = [];
  const e = {
    self_id: 50002,
    bot: {
      sendApi: async (api, params) => {
        shortIdCalls.push(params);
        calls += 1;
        if (params.id === '7724197954348094887' && params.message_id === params.id) throw new Error('raw msgId lookup failed');
        if (params.message_id === '9999999' && params.id === undefined) {
          return { data: { messages: [{ sender: { nickname: '短ID命中' }, message: [{ type: 'text', text: '通过 short id 取到' }] }] } };
        }
        throw new Error('unexpected params');
      },
    },
  };
  const text = await expandForwardSegmentText(e, { type: 'forward', id: '7724197954348094887' }, { parentMessageId: '9999999' });
  assert.ok(text.includes('短ID命中: 通过 short id 取到'));
  assert.equal(calls, 2);
  assert.deepEqual(shortIdCalls[1], { message_id: '9999999' });

  // 首选 id 命中时不发第二次请求
  clearForwardCache();
  let calls2 = 0;
  const e2 = {
    self_id: 50003,
    bot: {
      sendApi: async (api, params) => {
        calls2 += 1;
        assert.equal(params.id, '123456789');
        return { data: { messages: [{ sender: { nickname: '长ID命中' }, message: [{ type: 'text', text: '首选成功' }] }] } };
      },
    },
  };
  const text2 = await expandForwardSegmentText(e2, { type: 'forward', id: '123456789' }, { parentMessageId: '8888' });
  assert.ok(text2.includes('长ID命中: 首选成功'));
  assert.equal(calls2, 1);
});

test('expandForwardSegmentText：无可用接口返回失败占位，超时也快速返回不阻塞', async () => {
  clearForwardCache();
  const placeholder = await expandForwardSegmentText({ self_id: 9 }, { type: 'forward', data: { id: 'fw-none' } });
  assert.equal(placeholder, '[合并转发消息（内容读取失败）]');

  const slow = await expandForwardSegmentText({
    self_id: 10,
    bot: { sendApi: () => new Promise(() => {}) },
  }, { type: 'forward', data: { id: 'fw-timeout' } }, { timeoutMs: 30 });
  assert.equal(slow, '[合并转发消息（内容读取失败）]');
});

test('formatForwardNodesText：条数与字数截断、空列表占位', () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ nickname: `用户${i + 1}`, text: `消息内容${i + 1}` }));
  const text = formatForwardNodesText(many, { maxNodes: 5, maxTotalChars: 1000 });
  assert.ok(text.startsWith('[合并转发消息 共25条]\n'));
  assert.ok(text.includes('用户1: 消息内容1'));
  assert.ok(text.includes('用户5: 消息内容5'));
  assert.ok(!text.includes('用户6: 消息内容6'));
  assert.ok(text.includes('其余 20 条已省略'));
  assert.ok(text.endsWith('[合并转发结束]'));

  const longText = formatForwardNodesText([{ nickname: '甲', text: '一二三四五六七八九十'.repeat(5) }], { maxNodeChars: 20 });
  assert.ok(longText.includes('甲: 一二三四五六七八九十一二三四五六七八九十…'));
  assert.equal(formatForwardNodesText([]), '[合并转发消息（内容读取失败）]');
});

test('expandForwardSegmentText：预算只限制主动拉取，缓存命中不消耗预算', async () => {
  clearForwardCache();
  let apiCalls = 0;
  const e = {
    self_id: 30003,
    bot: {
      sendApi: async (api, { id }) => {
        apiCalls += 1;
        return { data: { messages: [{ sender: { nickname: '甲' }, message: [{ type: 'text', text: `来自${id}` }] }] } };
      },
    },
  };
  const budget = { remaining: 1 };
  const first = await expandForwardSegmentText(e, { type: 'forward', id: 'A' }, { budget });
  const second = await expandForwardSegmentText(e, { type: 'forward', id: 'B' }, { budget });
  assert.equal(apiCalls, 1, '预算耗尽后不再主动请求第二条转发');
  assert.ok(first.includes('来自A'));
  assert.equal(second, '[合并转发消息（未展开）]');
  // 缓存命中的 A 即使预算为 0 也能展开
  const cachedAgain = await expandForwardSegmentText(e, { type: 'forward', id: 'A' }, { budget: { remaining: 0 } });
  assert.ok(cachedAgain.includes('来自A'));
  assert.equal(apiCalls, 1);
});

test('buildGroupHistoryContextBlock：保持原格式并展开历史里的合并转发', async () => {
  clearForwardCache();
  const e = {
    self_id: 40004,
    bot: {
      uin: 40004,
      sendApi: async () => ({
        data: {
          messages: [
            { sender: { nickname: '小明' }, message: [{ type: 'text', text: '转发第一条' }] },
            { sender: { nickname: '小红' }, message: [{ type: 'text', text: '转发第二条' }] },
          ],
        },
      }),
    },
    group: {
      pickMember: (qq) => ({ nickname: `群友${qq}` }),
    },
  };
  const history = [
    { message_id: 1001, sender: { user_id: 50001, nickname: '小明' }, message: [{ type: 'text', text: '今天吃啥' }] },
    { message_id: 1002, sender: { user_id: 40004, nickname: '芙宁娜' }, message: [{ type: 'text', text: '我看看' }] },
    { message_id: 1003, sender: { user_id: 50002, nickname: '小红' }, message: [{ type: 'at', qq: 40004 }] },
    { message_id: 1004, sender: { user_id: 50001, nickname: '小明' }, message: [{ type: 'at', qq: 50003 }, { type: 'image', url: 'x' }] },
    { message_id: 1005, sender: { user_id: 50002, nickname: '小红' }, message: [{ type: 'forward', data: { id: 'fw-hist' } }] },
  ];
  const block = await buildGroupHistoryContextBlock(history, e, { maxMessageLength: 100 });
  assert.ok(block.startsWith('[群聊聊天记录(从旧到新)]\n'));
  assert.ok(block.includes('[小明,id:50001,seq:1001]之前说过:今天吃啥\n'));
  assert.ok(block.includes('[你,id:40004,seq:1002]之前说过:我看看\n'));
  assert.ok(block.includes('[小红,id:50002,seq:1003]之前@了你\n'));
  assert.ok(block.includes('[小明,id:50001,seq:1004]之前@了群友50003,id是50003\n'));
  assert.ok(block.includes('[小明,id:50001,seq:1004]之前发送了一张图片(你可能暂时无法查看)\n'));
  assert.ok(block.includes('[小红,id:50002,seq:1005]之前转发了合并转发消息:\n[合并转发消息 共2条]\n小明: 转发第一条\n小红: 转发第二条\n[合并转发结束]\n'));
  assert.equal(await buildGroupHistoryContextBlock([], e), '');
});

test('expandForwardSegment：收集转发内图片 URL（去重）并支持 imageGroups 回传', async () => {
  clearForwardCache();
  const e = { self_id: 60001 };
  const segment = {
    type: 'forward',
    id: 'fw-img',
    content: [
      {
        sender: { nickname: '发布者' },
        message: [
          { type: 'text', data: { text: '爆料图' } },
          { type: 'image', data: { url: 'https://img.example/1.jpg' } },
          { type: 'image', data: { url: 'https://img.example/2.jpg' } },
          { type: 'image', data: { url: 'https://img.example/1.jpg' } },
        ],
      },
      { sender: { nickname: '发布者' }, message: [{ type: 'video', data: { url: 'https://video.example/v.mp4' } }] },
    ],
  };
  const result = await expandForwardSegment(e, segment, { maxNodes: 10 });
  assert.ok(result.text.includes('发布者: 爆料图[图片][图片][图片]'));
  assert.ok(result.text.includes('发布者: [视频]'));
  assert.deepEqual(result.images, ['https://img.example/1.jpg', 'https://img.example/2.jpg']);

  const imageGroups = [];
  const block = await buildGroupHistoryContextBlock([
    { message_id: 7001, sender: { user_id: 1, nickname: '甲' }, message: [segment] },
    { message_id: 7002, sender: { user_id: 2, nickname: '乙' }, message: [{ type: 'text', text: '纯文字' }] },
  ], e, { maxMessageLength: 100, imageGroups });
  assert.ok(block.includes('甲,id:1,seq:7001]之前转发了合并转发消息:'));
  assert.equal(imageGroups.length, 1);
  assert.equal(imageGroups[0].messageId, 7001);
  assert.deepEqual(imageGroups[0].images, ['https://img.example/1.jpg', 'https://img.example/2.jpg']);
});
