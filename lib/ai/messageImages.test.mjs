import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getSegmentImageCandidates,
  collectImageCandidateGroups,
  parseMessageForTextAndImages,
  materializeImageCandidates,
  extractCqText,
} from './messageImages.js';

const PNG_HEADER = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png-body-for-test-0123456789'),
]);

test('getSegmentImageCandidates：兼容顶层 url、嵌套 data.url、http file 与纯文件名忽略', () => {
  assert.deepEqual(
    getSegmentImageCandidates({ type: 'image', url: 'https://a.example/1.png' }),
    ['https://a.example/1.png'],
  );
  assert.deepEqual(
    getSegmentImageCandidates({ type: 'image', data: { url: 'https://gchat.qpic.cn/download?k=1', file: 'abc.image' } }),
    ['https://gchat.qpic.cn/download?k=1'],
  );
  assert.deepEqual(
    getSegmentImageCandidates({ type: 'image', data: { file: 'https://multimedia.nt.qq.com.cn/download?appid=1' } }),
    ['https://multimedia.nt.qq.com.cn/download?appid=1'],
  );
  assert.deepEqual(
    getSegmentImageCandidates({ type: 'image', data: { url: 'https://a.example/u', file: 'C:\\cache\\a.png' } }),
    ['https://a.example/u', 'C:\\cache\\a.png'],
  );
  assert.deepEqual(getSegmentImageCandidates({ type: 'text', text: '普通文字' }), []);
});

test('getSegmentImageCandidates：解析字符串 CQ:image 段并反转义参数', () => {
  const raw = '[CQ:image,file=abc.image,url=https://gchat.qpic.cn/a?a=1&#44;b=2&amp;c=3]';
  assert.deepEqual(getSegmentImageCandidates(raw), ['https://gchat.qpic.cn/a?a=1,b=2&c=3']);
  assert.deepEqual(
    getSegmentImageCandidates({ type: 'text', text: '看图 [CQ:image,file=x.jpg,url=https://gchat.qpic.cn/b]' }),
    ['https://gchat.qpic.cn/b'],
  );
});

test('parseMessageForTextAndImages：兼容 reply.message / content 数组 / 纯字符串，提取文字与图片组并去重', () => {
  const reply = {
    user_id: 123,
    message: [
      { type: 'text', text: '看这张' },
      { type: 'image', data: { file: 'x.image', url: 'https://gchat.qpic.cn/pic1' } },
    ],
  };
  const r1 = parseMessageForTextAndImages(reply);
  assert.ok(r1.texts.includes('看这张'));
  assert.deepEqual(r1.imageGroups, [['https://gchat.qpic.cn/pic1']]);

  const r2 = parseMessageForTextAndImages([
    '[CQ:at,qq=999] 识别下这张图',
    '[CQ:image,file=a.image,url=https://gchat.qpic.cn/pic1]',
    { type: 'image', url: 'https://gchat.qpic.cn/pic1' },
  ]);
  assert.deepEqual(r2.imageGroups, [['https://gchat.qpic.cn/pic1']]);
  assert.ok(r2.texts.some(t => t.includes('识别下这张图')));

  const textOnly = parseMessageForTextAndImages({ message: [{ type: 'text', text: '纯文本引用' }] });
  assert.deepEqual(textOnly.imageGroups, []);
  assert.ok(collectImageCandidateGroups(textOnly).length === 0);
});

test('materializeImageCandidates：QQ 图片下载转 base64，首候选失败自动尝试次候选', async () => {
  const calls = [];
  const result = await materializeImageCandidates(
    ['https://gchat.qpic.cn/expired', 'https://multimedia.nt.qq.com.cn/good'],
    {
      downloadImage: async (url) => {
        calls.push(url);
        if (url.includes('expired')) throw new Error('403');
        return { buffer: PNG_HEADER, contentType: 'application/octet-stream' };
      },
    },
  );
  assert.ok(result.startsWith('data:image/png;base64,'));
  assert.deepEqual(calls, ['https://gchat.qpic.cn/expired', 'https://multimedia.nt.qq.com.cn/good']);
});

test('materializeImageCandidates：本地缓存路径与 base64:// 直接转 data URI', async () => {
  const local = await materializeImageCandidates('file:///root/cache/pic.png', {
    readLocalFile: async () => PNG_HEADER,
  });
  assert.ok(local.startsWith('data:image/png;base64,'));

  const b64 = await materializeImageCandidates('base64://AAAABBBB');
  assert.equal(b64, 'data:image/jpeg;base64,AAAABBBB');

  const dataUrl = await materializeImageCandidates('data:image/webp;base64,AAAA');
  assert.equal(dataUrl, 'data:image/webp;base64,AAAA');
});

test('materializeImageCandidates：非 QQ http 图下载失败时保留原 URL，全失败返回空串', async () => {
  const nonQq = await materializeImageCandidates('https://cdn.other.example/x.png', {
    downloadImage: async () => { throw new Error('timeout'); },
  });
  assert.equal(nonQq, 'https://cdn.other.example/x.png');

  const failedQq = await materializeImageCandidates(['https://gchat.qpic.cn/dead'], {
    downloadImage: async () => { throw new Error('403'); },
  });
  // QQ 图下载失败时不返回防盗链 URL 当可靠附件（仍可回退给上层决定是否给模型）
  assert.equal(failedQq, 'https://gchat.qpic.cn/dead');

  assert.equal(await materializeImageCandidates([]), '');
  assert.equal(await materializeImageCandidates(undefined), '');
});

test('extractCqText：把 at 转成可读文本并清掉其它 CQ 码', () => {
  assert.equal(extractCqText('[CQ:at,qq=123456] 识别下这张图[CQ:face,id=1]'), '@123456 识别下这张图');
});
