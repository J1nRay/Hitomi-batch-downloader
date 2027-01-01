// 在扩展目录执行 node --test。所有网络请求和保存目标都使用内存数据。
const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate: tick } = require('node:timers/promises');

global.window = global;
const storage = {};
global.chrome = {
  storage: { local: {
    get: async (k) => ({ [k]: storage[k] }),
    set: async (v) => Object.assign(storage, v)
  } },
  downloads: { search: async () => [], download() {}, cancel() {} }
};
for (const file of ['zip', 'hitomi', 'saver', 'engine']) require('../lib/' + file);
const { hitomi, engine, saver, util, ZipWriter } = HB;
const hash = 'a'.repeat(64);
const formats = [{ dir: 'webp', ext: 'webp' }];
const gg = () => new Response("gg = { b: '1730000000/' }");

test('并发读取只初始化一次，过滤重复 ID 和不合法的链接', async (t) => {
  let sessions = 0;
  t.mock.method(global, 'fetch', async (url) => {
    if (url.endsWith('/gg.js')) {
      sessions++;
      return gg();
    }
    return new Response(Uint8Array.of(0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 2));
  });
  const list = () => hitomi.listGalleries('https://hitomi.la/artist/sample-all.html');
  const [result] = await Promise.all([list(), list(), list()]);
  assert.equal(sessions, 1);
  assert.deepEqual(result.items.map((i) => i.gid), [1, 2]);
  for (const url of ['ftp://hitomi.la/', 'https://hitomi.la.example/', 'https://hitomi.la/artist/%xx.html',
    'https://hitomi.la/reader/0.html', 'https://hitomi.la/galleries/999999999999999999.html']) {
    assert.equal(hitomi.classifyUrl(url).kind, 'invalid');
  }
});

test('中间页缺失时整部失败，不缓存残缺数据', async (t) => {
  const body = { files: [{ hash }, {}, { hash }] };
  t.mock.method(global, 'fetch', async (url) => url.endsWith('/gg.js') ? gg() : Response.json(body));
  await assert.rejects(hitomi.getGallery(123), /第 2 页/);
  assert.equal(storage['hb.g.123'], undefined);
  body.files[1] = { hash };
  assert.equal((await hitomi.getGallery(123)).files.length, 3);
});

test('瞬时错误按设置追加重试，末次失败不再等待', async (t) => {
  let requests = 0;
  const sleep = t.mock.method(util, 'sleep', async () => {});
  t.mock.method(global, 'fetch', async (url) => {
    if (url.endsWith('/gg.js')) return gg();
    requests++;
    return new Response('', { status: 429 });
  });
  for (const retries of [0, 1, 3]) {
    requests = 0;
    sleep.mock.resetCalls();
    await assert.rejects(hitomi.fetchImage(hash, formats, { retries }), /429/);
    assert.equal(requests, 1 + retries);
    assert.equal(sleep.mock.callCount(), retries);
  }
});

test('响应头已到但正文卡住，仍能超时退出', { timeout: 2000 }, async (t) => {
  let aborted = false;
  t.mock.method(global, 'fetch', async (url, { signal }) => url.endsWith('/gg.js') ? gg() : {
    ok: true, headers: new Headers({ 'content-type': 'image/png' }),
    arrayBuffer: () => new Promise((_, reject) => signal.addEventListener('abort', () => {
      aborted = true;
      reject(signal.reason);
    }))
  });
  await assert.rejects(hitomi.fetchImage(hash, formats, { retries: 0, budget: 50 }));
  assert.ok(aborted);
});

test('清空后取消正在拉取的图片，下一轮只通知成功一次', async (t) => {
  let canceled = false;
  t.mock.method(hitomi, 'getGallery', async () => ({ files: [{ hash }] }));
  const image = t.mock.method(hitomi, 'fetchImage', async (_, __, { signal }) =>
    new Promise((_, reject) => signal.addEventListener('abort', () => {
      canceled = true;
      reject(signal.reason);
    })));
  const save = t.mock.method(saver, 'saveFile', async (path) => ({ path, mode: 'fs' }));
  const completed = [];
  engine.onUpdate = (job) => { if (job?.status === 'done') completed.push(job.gid); };
  engine.enqueue([{ gid: 1 }, { gid: 2 }]);
  engine.start();
  await tick();
  engine.abandon();
  assert.ok(canceled);
  image.mock.mockImplementation(async () => new Uint8Array([1]));
  engine.enqueue([{ gid: 3 }]);
  engine.start();
  await tick();
  assert.deepEqual(completed, [3]);
  assert.equal(save.mock.callCount(), 1);
  assert.equal(engine.running, false);
  engine.clearFinished();
  engine.onUpdate = null;
});

test('自定义目录重名保留原件，写入错误不会提交，空文件可以重试', async () => {
  const saved = new Map([['a.zip', 'original'], ['a (1).zip', 'copy'], ['empty.zip', '']]);
  let aborted = false;
  saver.mode = 'fs';
  saver.handle = {
    queryPermission: async () => 'granted',
    async getFileHandle(name, opts) {
      if (!saved.has(name) && !opts?.create) throw new DOMException('missing', 'NotFoundError');
      return {
        getFile: async () => ({ size: saved.get(name).length }),
        createWritable: async () => {
          let data;
          return {
            async write(blob) {
              data = await blob.text();
              if (data === 'fail') throw new Error('disk full');
            },
            async close() { saved.set(name, data); },
            async abort() { aborted = true; }
          };
        }
      };
    }
  };
  try {
    const out = await saver.saveFile('a.zip', new Blob(['new']));
    assert.equal(out.path, 'a (2).zip');
    assert.equal(saved.get(out.path), 'new');
    assert.equal(saved.get('a.zip'), 'original');
    await assert.rejects(saver.saveFile('a.zip', new Blob(['fail']), { conflictAction: 'overwrite' }), /disk full/);
    assert.ok(aborted);
    assert.equal(saved.get('a.zip'), 'original');
    assert.equal(await saver.exists('empty.zip'), false);
    await assert.rejects(saver.saveFile('../a.zip', new Blob()), /保存路径/);
  } finally {
    saver.handle = null;
    saver.mode = 'downloads';
  }
});

test('保存对话框迟到的下载 ID 会被取消，不能写回新队列', async (t) => {
  let accept;
  const canceled = [];
  t.mock.method(chrome.downloads, 'download', () => new Promise((resolve) => { accept = resolve; }));
  t.mock.method(chrome.downloads, 'cancel', async (id) => canceled.push(id));
  const controller = new AbortController();
  const pending = saver.saveFile('a.zip', new Blob(['a']), { controller });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  accept(123);
  await tick();
  assert.deepEqual(canceled, [123]);
});

test('后页先到也按原页序写 ZIP，拒绝重复页和缺页', async () => {
  const zip = new ZipWriter();
  zip.add('002.png', new Uint8Array([2]), 1);
  assert.throws(() => zip.finish(), /缺页/);
  assert.throws(() => zip.add('002.png', new Uint8Array([2]), 1), /重复/);
  zip.add('001.png', new Uint8Array([1]), 0);
  const bytes = Buffer.from(await zip.finish().arrayBuffer());
  assert.ok(bytes.indexOf('001.png') < bytes.indexOf('002.png'));
  assert.ok(bytes.lastIndexOf('001.png') < bytes.lastIndexOf('002.png'));
});

test('Windows 文件名和 ZIP32 限制包含文件名、中央目录和结尾', () => {
  assert.deepEqual(util.folderParts('A\\ CON / .. / B. '), ['A', '_CON', 'untitled', 'B']);
  assert.equal(util.sanitize('书'.repeat(110), 110), '书'.repeat(80));
  assert.equal(util.sanitize('a😀', 2), 'a');
  const zip = new ZipWriter();
  zip.add('中文.png', new Uint8Array([1]));
  assert.equal(zip.finish().size, zip.size());
  assert.equal(zip.finish().size, zip.size());
  zip.offset = 0xffffffff - 100;
  assert.throws(() => zip.add('x', new Uint8Array()), /4 GiB/);
  const full = new ZipWriter();
  full.entries.length = 0xffff;
  assert.throws(() => full.add('x', new Uint8Array()), /ZIP32/);
});
