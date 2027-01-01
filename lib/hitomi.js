/*
 * Hitomi 站点逻辑
 *
 * Hitomi 的图片地址不是静态路径，需要三步拼出来：
 *   1) 取 gg.js  → { b: 10位数字基准路径, cases: [case N 集合] }
 *   2) 由图片 hash 推出 inum：inum = parseInt(hash[-1] + hash[-3:-1], 16)
 *   3) 拼成 https://<子域名>.<CDN域名>/<前缀><b>/<inum>/<hash>.<ext>
 *
 * 分片按页计算，仅缓存上次成功的 CDN 域名。
 */
(function () {
  'use strict';

  const HB = (window.HB = window.HB || {});

  /* ---------------------------------------------------------------- 工具 */

  const util = (HB.util = {
    sleep(ms, signal) {
      signal?.throwIfAborted();
      return new Promise((resolve, reject) => {
        const cancel = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        }, ms);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    },

    bytes(n) {
      if (!n) return '0 B';
      const u = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.floor(Math.log(n) / Math.log(1024));
      return (n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + u[i];
    },

    // 文件名安全化：去掉 Windows/macOS 不允许的字符，限制长度
    sanitize(name, maxLen = 120) {
      let s = String(name || '')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+/, '')
        .trimStart();
      // 给扩展名及重名序号预留空间，截断时保留完整的 Unicode 字符。
      const bytes = new TextEncoder().encode(s.slice(0, maxLen).replace(/[\uD800-\uDBFF]$/, ''));
      s = new TextDecoder().decode(bytes.subarray(0, 240), { stream: true }).replace(/[. ]+$/, '');
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)) s = '_' + s;
      return s || 'untitled';
    },

    folderParts(folder) {
      return String(folder || '').split(/[\\/]/).map((p) => p.trim()).filter(Boolean)
        .map((p) => util.sanitize(p, 60));
    },

    async storageGet(key, fallback) {
      try {
        const o = await chrome.storage.local.get(key);
        return o[key] === undefined ? fallback : o[key];
      } catch (e) {
        return fallback;
      }
    },
    async storageSet(key, value) {
      try {
        await chrome.storage.local.set({ [key]: value });
      } catch (e) {
        /* 配额问题忽略 */
      }
    }
  });

  /* ------------------------------------------------------------ 常量/状态 */

  // ltn 是放 js/nozomi 的静态源，CDN 是放图片的，两者域名会一起变
  const LTN_BASES = ['https://ltn.hitomi.la', 'https://ltn.gold-usergeneratedcontent.net'];
  const CDN_HOSTS = ['gold-usergeneratedcontent.net', 'hitomi.la'];

  const K_SESSION = 'hb.session'; // { ltn, gg, at }
  const K_TPL = 'hb.tmpl'; // { host, at }
  const K_GAL = (gid) => 'hb.g.' + gid;

  const GG_TTL = 6 * 3600 * 1000;
  const TPL_TTL = 14 * 24 * 3600 * 1000;
  const GAL_TTL = 7 * 24 * 3600 * 1000;
  const PAGE_LIMIT = 40; // HTML 分页最多翻 40 页，避免误判出几百页

  const state = { ltn: null, gg: null, ggAt: 0, tmpl: null, memGal: new Map(), forcedAt: 0 };

  /* ---------------------------------------------------------------- 请求 */

  async function req(url, opts, timeoutMs = 25000, type = 'text') {
    const signal = opts.signal;
    signal?.throwIfAborted();
    const ac = new AbortController();
    const cancel = () => ac.abort(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => ac.abort(new Error('请求超时')), timeoutMs);
    try {
      const res = await fetch(url, { ...opts, signal: ac.signal });
      if (type === 'binary' && /text\/html/i.test(res.headers.get('content-type'))) {
        ac.abort();
        throw new Error('索引返回 HTML');
      }
      if (!res.ok || (type === 'image' && !isImageResponse(res))) {
        ac.abort();
        const err = new Error(res.ok ? '返回内容不是图片' : 'HTTP ' + res.status);
        err.status = res.status;
        throw err;
      }
      // fetch 收到响应头就返回，计时器必须覆盖正文读取。
      return await (type === 'text' ? res.text() : res.arrayBuffer());
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  function isImageResponse(res) {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    // 少数作品里混有动图 / 短视频页，命中后同样要收进 zip；
    // 这里只用来排除「返回的是 HTML 错误页」这类假成功。
    return (
      ct.indexOf('image/') === 0 ||
      ct.indexOf('video/') === 0 ||
      ct.indexOf('application/octet-stream') === 0
    );
  }

  /* --------------------------------------------------- gg.js（会话参数） */

  function parseGG(text) {
    let b = null;
    const mB = text.match(/["']?b["']?\s*[:=]\s*["']?(\d{8,})/);
    if (mB) b = mB[1];
    if (!b) {
      const m2 = text.match(/(\d{10})/);
      if (m2) b = m2[1];
    }
    if (!b) return null;

    const cases = [];
    for (const m of text.matchAll(/case\s+(\d+)\s*:/g)) cases.push(parseInt(m[1], 10));
    // 老版本 gg.js 是 {下标: 值} 映射表，这里兼容一下
    const map = {};
    for (const m of text.matchAll(/(\d{1,4})\s*:\s*(\d)\s*(?=[,}])/g)) map[m[1]] = parseInt(m[2], 10);

    return { b: b, cases: cases, map: map };
  }

  let sessionRequest;
  function ensureSession(force) {
    if (sessionRequest) return sessionRequest;
    if (!force && state.gg && Date.now() - state.ggAt < GG_TTL) return state;
    sessionRequest = loadSession(force).finally(() => { sessionRequest = null; });
    return sessionRequest;
  }

  async function loadSession(force) {
    const now = Date.now();
    if (!force) {
      const cached = await util.storageGet(K_SESSION, null);
      if (cached && cached.gg && LTN_BASES.includes(cached.ltn) && now - cached.at < GG_TTL) {
        state.ltn = cached.ltn;
        state.gg = cached.gg;
        state.ggAt = cached.at;
        return state;
      }
    }

    let lastErr = null;
    for (const base of LTN_BASES) {
      try {
        const text = await req(base + '/gg.js', { cache: 'no-store' }, 15000);
        const gg = parseGG(text);
        if (!gg) {
          lastErr = new Error(base + ' → gg.js 内容无法解析');
          continue;
        }
        state.ltn = base;
        state.gg = gg;
        state.ggAt = Date.now();
        await util.storageSet(K_SESSION, { ltn: base, gg: gg, at: state.ggAt });
        return state;
      } catch (e) {
        lastErr = e;
      }
    }
    throw new Error('无法读取 gg.js（网络不通或站点域名已更换）：' + (lastErr ? lastErr.message : '未知错误'));
  }

  /* ------------------------------------------- 图片 URL（照站点算法现算） */

  // gg.s(hash)：hash 末 3 位（最后一位 + 倒数二三）按 16 进制拼成十进制
  function inumOf(hash) {
    return parseInt(hash.slice(-1) + hash.slice(-3, -1), 16);
  }

  // gg.m(inum)：官方是 `var o = 1; switch (g) { case ...: o = 0; } return o;`
  // 即「命中 case 列表 → 0，否则 → 1」。旧实现把 0/1 判反了。
  function ggM(gg, inum) {
    if (!gg) return 1;
    if (gg.cases && gg.cases.length) return gg.cases.indexOf(inum) >= 0 ? 0 : 1;
    if (gg.map && Object.keys(gg.map).length) {
      const v = gg.map[inum];
      return v === undefined ? 1 : v ? 1 : 0;
    }
    return 1;
  }

  function candidateUrls(gg, hash, dir, ext) {
    const inum = inumOf(hash);
    const shard = ggM(gg, inum);
    const prefix = dir === 'webp' ? 'w' : dir === 'avif' ? 'a' : '';
    const sub = prefix + (1 + shard);
    const host = state.tmpl?.host || CDN_HOSTS[0];
    const path = (prefix ? '' : 'images/') + String(gg.b).replace(/\/+$/, '') + '/' + inum + '/' + hash + '.' + ext;
    const out = [];
    const add = (s, h) => out.push({ host: h, url: 'https://' + s + '.' + h + '/' + path });
    add(sub, host);
    add(prefix + (2 - shard), host);
    for (const h of CDN_HOSTS) if (h !== host) add(sub, h);
    if (prefix) {
      add('b1', CDN_HOSTS[0]);
      add('b2', CDN_HOSTS[0]);
    }
    return out;
  }

  // 只记「哪个 CDN 域名上次成功」，省一次试错；不再缓存子域
  async function ensureTemplate() {
    if (state.tmpl && state.tmpl.host) return state.tmpl;
    const cached = await util.storageGet(K_TPL, null);
    if (state.tmpl) return state.tmpl;
    if (cached && CDN_HOSTS.includes(cached.host) && Date.now() - (cached.at || 0) < TPL_TTL) {
      state.tmpl = cached;
    } else {
      state.tmpl = { host: CDN_HOSTS[0], at: Date.now() };
    }
    return state.tmpl;
  }

  async function noteHost(host) {
    if (state.tmpl?.host === host) return;
    state.tmpl = { host: host, at: Date.now() };
    await util.storageSet(K_TPL, state.tmpl);
  }

  /* ------------------------------------------------------------ 作品信息 */

  function extOfName(name) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  // 格式标记按页生效，个别页可能只有原始格式。
  function formatsFor(info, index, prefer) {
    const files = (info && info.files) || [];
    const f = files[index] || {};
    const orig = extOfName(f.name) || 'jpg';
    const out = [];
    const push = (dir, ext) => {
      if (!ext) return;
      if (!out.some((x) => x.dir === dir && x.ext === ext)) out.push({ dir: dir, ext: ext });
    };

    if (prefer === 'original') push('images', orig);
    if (f.haswebp) push('webp', 'webp');
    if (f.hasavif) push('avif', 'avif');
    push('images', orig);
    push('images', 'jpg');
    push('images', 'png');
    return out;
  }

  /**
   * 整部作品的主格式（取第 1 页），只用于展示/兼容旧调用。
   * 真正的下载请用 formatsFor()，逐页判断。
   */
  function pickFormat(info, prefer) {
    return formatsFor(info, 0, prefer)[0] || { dir: 'images', ext: 'jpg' };
  }

  function validateGallery(gid, data) {
    if (!Array.isArray(data?.files) || !data.files.length || (data.id != null && Number(data.id) !== gid)) {
      throw new Error('作品 ' + gid + ' 的图片列表无效');
    }
    const missing = data.files.findIndex((f) => typeof f?.hash !== 'string' || !/^[a-f0-9]+$/i.test(f.hash));
    if (missing !== -1) throw new Error('第 ' + (missing + 1) + ' 页图片信息无效，已停止打包');
  }

  async function getGallery(gid, force, signal) {
    gid = Number(gid);
    if (!Number.isSafeInteger(gid) || gid <= 0) throw new Error('无效的作品 ID');
    if (!force && state.memGal.has(gid)) return state.memGal.get(gid);

    const cacheKey = K_GAL(gid);
    if (!force) {
      const cached = await util.storageGet(cacheKey, null);
      if (cached && cached.data && Date.now() - cached.at < GAL_TTL) {
        try {
          validateGallery(gid, cached.data);
          state.memGal.set(gid, cached.data);
          return cached.data;
        } catch { /* 重新获取旧版缓存中缺页的作品 */ }
      }
    }

    signal?.throwIfAborted();
    const s = await ensureSession();
    let text;
    try {
      text = await req(s.ltn + '/galleries/' + gid + '.js', { cache: force ? 'no-store' : 'default', signal });
    } catch (e) {
      throw new Error('读取作品 ' + gid + ' 信息失败：' + e.message);
    }
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    if (a < 0 || b < a) throw new Error('作品 ' + gid + ' 的 galleryinfo 格式异常');

    let data;
    try {
      data = JSON.parse(text.slice(a, b + 1));
    } catch (e) {
      throw new Error('作品 ' + gid + ' 的 galleryinfo 解析失败');
    }
    validateGallery(gid, data);
    state.memGal.set(gid, data);
    await util.storageSet(cacheKey, { at: Date.now(), data: data });
    return data;
  }

  /* ------------------------------------------------------------ 图片获取 */

  async function fetchImageOnce(url, signal, timeout) {
    const buf = await req(url, { credentials: 'omit', signal }, timeout, 'image');
    if (!buf.byteLength) throw new Error('空响应');
    return new Uint8Array(buf);
  }

  /**
   * gg.b 会轮换，失效时所有地址一起 404。这时刷一次会话就够了，
   * 但要限流：一分钟内只刷一次，别让每张失败的图都去抓 gg.js。
   */
  async function refreshSessionThrottled(previous) {
    if (state.gg !== previous) return true;
    if (sessionRequest) return sessionRequest.then(() => true, () => false);
    const now = Date.now();
    if (now - state.forcedAt < 60000) return false;
    state.forcedAt = now;
    try {
      await ensureSession(true);
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * 下载一张图。
   *
   * @param hash    图片 hash
   * @param formats [{dir, ext}] 候选格式链（用 formatsFor 生成），也兼容旧的 (dir 字符串)
   * @param opts    { retries }
   * @returns Uint8Array（图片字节），并挂了 dir / ext 两个属性表示实际命中的格式，
   *          调用方据此决定 zip 里的扩展名。返回值仍是 Uint8Array，旧调用方不受影响。
   *
   * 现在地址是按官方算法算出来的，一张图正常只发 1 个请求：
   *   - 404/403 → 立刻换下一个候选（另一个分片 / 另一个域名 / 旧方案），不重试
   *   - 429 / 5xx / 网络 → 退避重试同一个候选
   *   - 全部候选失败 → 刷一次会话（限流）再算一遍，可能是 gg.b 轮换了
   */
  async function fetchImage(hash, formats, opts) {
    // 兼容旧签名 fetchImage(hash, dir, ext, opts)
    if (typeof formats === 'string') {
      const legacy = arguments[3] || {};
      formats = [{ dir: formats, ext: arguments[2] }];
      opts = legacy;
    }
    opts = opts || {};
    const retries = Math.max(0, Math.min(6, Math.trunc(opts.retries ?? 3) || 0));
    const signal = opts.signal;
    signal?.throwIfAborted();
    let list = Array.isArray(formats) ? formats.filter((x) => x && x.ext) : [];
    if (!list.length) list = [{ dir: 'images', ext: 'jpg' }];

    const deadline = Date.now() + (opts.budget || 90000);
    const stat = { notFound: 0, forbidden: 0, net: 0, limited: 0, server: 0 };
    let lastErr = null;
    let lastUrl = '';

    if (!state.tmpl) await ensureTemplate();
    for (let fi = 0; fi < list.length; fi++) {
      const fmt = list[fi];
      let s = await ensureSession();
      let serverTrouble = false; // 非 404：地址是对的，换候选/换格式都没意义

      for (let round = 0; round < 2; round++) {
        const gg = s.gg;
        const cands = candidateUrls(gg, hash, fmt.dir, fmt.ext);

        for (const c of cands) {
          for (let attempt = 0; attempt <= retries; attempt++) {
            signal?.throwIfAborted();
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw new Error('图片请求超时');
            lastUrl = c.url;
            try {
              const bytes = await fetchImageOnce(c.url, signal, Math.min(60000, remaining));
              bytes.dir = fmt.dir;
              bytes.ext = fmt.ext;
              await noteHost(c.host);
              return bytes;
            } catch (e) {
              signal?.throwIfAborted();
              lastErr = e;
              const st = e.status || 0;
              if (st === 404 || st === 403) {
                serverTrouble = false;
                stat[st === 403 ? 'forbidden' : 'notFound']++;
                break; // 这个候选没戏，换下一个
              }
              // 5xx / 429 / 网络中断：URL 本身大概率是对的，重试同一个就好，
              // 别把 5 个候选各打一遍 —— 那会让失败一页发十几枪、还拖慢整队。
              serverTrouble = true;
              stat[st === 429 ? 'limited' : st >= 500 ? 'server' : 'net']++;
              const delay = (st === 429 ? 1200 : st >= 500 ? 500 : 300) * (attempt + 1);
              if (attempt === retries || Date.now() + delay >= deadline) break;
              await util.sleep(delay, signal);
            }
          }
          if (serverTrouble) break;
        }

        // 这一轮候选全挂：刷一次会话再试一轮（gg.b 可能变了）
        if (!serverTrouble && round === 0 && (await refreshSessionThrottled(gg))) {
          s = await ensureSession();
          continue;
        }
        break;
      }

      // 服务器/网络问题：换下一种格式也是同样的下场，直接认输
      if (serverTrouble) break;
    }

    const tried = list.map((x) => x.dir + '/' + x.ext).join('、');
    const sum = stat.notFound + stat.forbidden + stat.net + stat.limited + stat.server || 1;
    const ranked = [
      ['图片地址不存在（HTTP 404）', stat.notFound],
      ['访问被拒绝（HTTP 403）', stat.forbidden],
      ['图床限流（HTTP 429）', stat.limited],
      ['图床服务端错误（HTTP 5xx）', stat.server],
      ['网络中断或被拦截', stat.net]
    ].sort((a, b) => b[1] - a[1]);
    const dom = ranked[0];
    let msg = dom[0] + '，' + dom[1] + '/' + sum + ' 次请求失败';
    if (stat.notFound >= sum * 0.8) {
      msg += '；若整部作品每页都这样，先重载扩展——图床要求带 Referer，后台规则可能没生效';
    } else if (stat.limited > 0) {
      msg += '；把「并发图片数」调到 2~3 再试';
    }

    const err = new Error(msg + '（试过 ' + tried + '）');
    err.status = lastErr ? lastErr.status : 0;
    err.hash = hash;
    err.url = lastUrl;
    err.stat = stat;
    throw err;
  }

  /* ------------------------------------------------------------ 列表解析 */

  function classifyUrl(raw) {
    let u;
    try {
      u = new URL(raw.trim());
    } catch (e) {
      return { kind: 'invalid' };
    }
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || !/(^|\.)hitomi\.la$/i.test(u.hostname)) {
      return { kind: 'invalid' };
    }

    const p = u.pathname;
    const gallery = p.match(/^\/(?:(?:manga|doujinshi|cg|imageset|gamecg|artistcg)\/(?:.+?-)?|(?:reader|galleries)\/)(\d+)\.html$/i);
    if (gallery) {
      const gid = Number(gallery[1]);
      return Number.isSafeInteger(gid) && gid > 0 ? { kind: 'gallery', gid, url: u.href } : { kind: 'invalid' };
    }

    const index = p.match(/^\/(artist|tag|series|character|group|language|type)\/(.+)\.html$/);
    if (index) {
      try {
        return { kind: 'index', category: index[1], slug: decodeURIComponent(index[2]), base: u.origin + p, url: u.href };
      } catch {
        return { kind: 'invalid' };
      }
    }

    if (/\/search\.html$/i.test(p)) return { kind: 'search', url: u.href };

    return { kind: 'other', url: u.href };
  }

  function parseNozomi(buffer) {
    const dv = new DataView(buffer);
    const n = Math.floor(buffer.byteLength / 4);
    const ids = new Set();
    for (let i = 0; i < n; i++) {
      const id = dv.getInt32(i * 4, false);
      if (id > 0) ids.add(id);
    }
    return [...ids];
  }

  async function idsFromNozomi(category, slug) {
    const s = await ensureSession();
    // 冒号（tag:xxx）在路径里是合法字符，保留原文更贴近站点自己的请求
    const seg = encodeURIComponent(slug).replace(/%3A/gi, ':');
    const url = s.ltn + '/' + category + '/' + seg + '.nozomi';
    const buf = await req(url, { cache: 'no-store' }, 25000, 'binary');
    if (!buf.byteLength || buf.byteLength % 4 !== 0) return null;
    const ids = parseNozomi(buf);
    return ids.length ? ids : null;
  }

  function parseListingHtml(html, pageUrl) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const base = new URL(pageUrl);
    const items = [];
    let maxPage = 1;
    for (const a of doc.querySelectorAll('a[href]')) {
      let url;
      try {
        url = new URL(a.getAttribute('href'), base);
      } catch {
        continue;
      }
      const info = classifyUrl(url.href);
      if (info.kind === 'gallery') {
        const node = a.querySelector('h1,h2,h3,.dj-title,.lillie') || a;
        const title = (node.textContent || '').replace(/\s+/g, ' ').trim();
        items.push({ gid: info.gid, title, url: url.href });
      } else if (url.origin === base.origin && url.pathname === base.pathname) {
        const label = a.textContent.trim();
        const page = Number(url.searchParams.get('page') || (/^\d{1,3}$/.test(label) ? label : ''));
        if (Number.isSafeInteger(page) && page > maxPage) maxPage = Math.min(page, PAGE_LIMIT);
      }
    }
    return { items, maxPage };
  }

  async function fetchHtml(url) {
    return req(url, { credentials: 'include', cache: 'no-store' });
  }

  async function galleriesFromHtml(startUrl, onProgress) {
    const url = new URL(startUrl);
    const page = Number(url.searchParams.get('page'));
    const initial = Number.isSafeInteger(page) && page >= 1 ? page : 1;
    const first = parseListingHtml(await fetchHtml(startUrl), startUrl);
    const limit = initial > PAGE_LIMIT ? PAGE_LIMIT - 1 : PAGE_LIMIT;
    let maxPage = Math.min(limit, Math.max(initial, first.maxPage));
    const pages = new Map([[initial, first.items]]);
    const missed = [];
    for (let p = 1; p <= maxPage; p++) {
      if (p === initial) continue;
      url.searchParams.set('page', String(p));
      if (onProgress) onProgress(p, maxPage);
      try {
        const result = parseListingHtml(await fetchHtml(url.href), url.href);
        maxPage = Math.min(limit, Math.max(maxPage, result.maxPage));
        pages.set(p, result.items);
      } catch {
        missed.push(p);
      }
    }
    const unique = new Map();
    for (const page of [...pages.keys()].sort((a, b) => a - b)) {
      for (const it of pages.get(page)) if (!unique.has(it.gid)) unique.set(it.gid, it);
    }
    return { items: [...unique.values()], pages: pages.size + missed.length, missed, source: 'html' };
  }

  /**
   * 入口：给一个 Hitomi 页面地址，返回作品列表
   * @returns {Promise<{items:Array<{gid:number,title?:string,url?:string}>, pages:number, source:string}>}
   */
  async function listGalleries(rawUrl, onProgress) {
    const info = classifyUrl(rawUrl);
    if (info.kind === 'invalid') throw new Error('这不是 Hitomi 的网址');
    if (info.kind === 'gallery') {
      return { items: [{ gid: info.gid, url: info.url }], pages: 1, source: 'single' };
    }

    // 作者/标签等索引页：优先用 nozomi（站点自己就是用它分页的，比解析 HTML 稳）
    if (info.kind === 'index') {
      try {
        const ids = await idsFromNozomi(info.category, info.slug);
        if (ids && ids.length) {
          const origin = new URL(rawUrl).origin;
          return {
            items: ids.map((gid) => ({ gid: gid, url: origin + '/reader/' + gid + '.html' })),
            pages: Math.ceil(ids.length / 100),
            source: 'nozomi'
          };
        }
      } catch (e) {
        /* 落到 HTML 解析 */
      }
    }

    return galleriesFromHtml(rawUrl, onProgress);
  }

  HB.hitomi = {
    classifyUrl: classifyUrl,
    listGalleries: listGalleries,
    getGallery: getGallery,
    pickFormat: pickFormat,
    formatsFor: formatsFor,
    fetchImage: fetchImage,
    inumOf: inumOf,
    resetSession: async function () {
      state.tmpl = null;
      state.gg = null;
      state.forcedAt = 0;
      await util.storageSet(K_TPL, {});
      await util.storageSet(K_SESSION, null);
      await ensureSession(true);
    },
    sessionInfo: function () {
      return { ltn: state.ltn, gg: state.gg, tmpl: state.tmpl };
    }
  };
})();
