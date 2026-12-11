/*
 * Hitomi 站点逻辑
 *
 * Hitomi 的图片地址不是静态路径，需要三步拼出来：
 *   1) 取 gg.js  → { b: 10位数字基准路径, cases: [case N 集合] }
 *   2) 由图片 hash 推出 inum：inum = parseInt(hash[-1] + hash[-3:-1], 16)
 *   3) 拼成 https://<子域名>.<CDN域名>/<前缀><b>/<inum>/<hash>.<ext>
 *
 * 麻烦的地方在于站点这几年换过两代域名/路径方案：
 *   旧: https://<a|b|c><a|b>.hitomi.la/<webp|avif|images>/<b>/<inum>/<hash>.<ext>
 *   新: https://<a|b><1|2>.gold-usergeneratedcontent.net/<b>/<inum>/<hash>.<webp|avif>
 * 而且 gg.js 里的常量会变。所以这里不写死任何一种，而是
 * 「生成候选 → 实测挑出真正可用的模板 → 缓存」，模板失效会自动重新探测。
 */
(function () {
  'use strict';

  const HB = (window.HB = window.HB || {});

  /* ---------------------------------------------------------------- 工具 */

  const util = (HB.util = {
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),

    bytes(n) {
      if (!n) return '0 B';
      const u = ['B', 'KB', 'MB', 'GB', 'TB'];
      const i = Math.floor(Math.log(n) / Math.log(1024));
      return (n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + u[i];
    },

    // 文件名安全化：去掉 Windows/macOS 不允许的字符，限制长度
    sanitize(name, maxLen) {
      let s = String(name || '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/^\.+/, '')
        .trim();
      const limit = maxLen || 120;
      if (s.length > limit) s = s.slice(0, limit).trim();
      return s || 'untitled';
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
  const K_TPL = 'hb.tmpl'; // { [fmt]: { host, sub, prefix, at } }
  const K_GAL = (gid) => 'hb.g.' + gid;

  const GG_TTL = 6 * 3600 * 1000;
  const TPL_TTL = 14 * 24 * 3600 * 1000;
  const GAL_TTL = 7 * 24 * 3600 * 1000;
  const PAGE_LIMIT = 40; // HTML 分页最多翻 40 页，避免误判出几百页

  const state = { ltn: null, gg: null, ggAt: 0, tmpl: null, memGal: new Map(), forcedAt: 0 };

  /* ---------------------------------------------------------------- 请求 */

  async function req(url, opts, timeoutMs) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs || 25000);
    try {
      return await fetch(url, Object.assign({ signal: ac.signal }, opts || {}));
    } finally {
      clearTimeout(timer);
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

  function ggIndex(gg, inum) {
    if (gg.cases && gg.cases.length) return gg.cases.indexOf(inum) >= 0 ? 1 : 0;
    if (gg.map && Object.keys(gg.map).length) return gg.map[inum] === undefined ? 0 : gg.map[inum];
    return 0;
  }

  async function ensureSession(force) {
    const now = Date.now();
    if (!force && state.gg && now - state.ggAt < GG_TTL) return state;
    if (!force) {
      const cached = await util.storageGet(K_SESSION, null);
      if (cached && cached.gg && now - cached.at < GG_TTL) {
        state.ltn = cached.ltn;
        state.gg = cached.gg;
        state.ggAt = cached.at;
        return state;
      }
    }

    let lastErr = null;
    for (const base of LTN_BASES) {
      try {
        const res = await req(base + '/gg.js', { cache: 'no-store' }, 15000);
        if (!res.ok) {
          lastErr = new Error(base + ' → HTTP ' + res.status);
          continue;
        }
        const text = await res.text();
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

  /*
   * 这里以前是「生成 20 多个候选 URL → 逐个试 → 缓存命中的模板」。
   * 但子域名是按**每张图自己的 inum** 算出来的（见站点 common.js），
   * 把 sub 当成整部作品共用的模板缓存下来，必然有一半页面 404，
   * 然后又要清缓存重新探测 —— 600 页的作品会来回翻车，最后报成「所有候选模板都不可用」。
   *
   * 站点真实算法：
   *   路径：{dir}/{b}{inum}/{hash}.{ext}   —— webp/avif 不带 dir；gg.b 自带尾部斜杠
   *   子域：avif → a1|a2   webp → w1|w2   原图 → 1|2   由 gg.m(inum) 决定
   */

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

  function subFor(gg, hash, dir) {
    const m = ggM(gg, inumOf(hash));
    if (dir === 'webp') return 'w' + (1 + m);
    if (dir === 'avif') return 'a' + (1 + m);
    return String(1 + m);
  }

  function pathFor(gg, hash, dir, ext) {
    const b = String(gg.b || '').replace(/\/+$/, '');
    const prefix = dir === 'webp' || dir === 'avif' ? '' : (dir || 'images') + '/';
    return prefix + b + '/' + inumOf(hash) + '/' + hash + '.' + ext;
  }

  function urlFor(gg, hash, dir, ext, sub, host) {
    return 'https://' + sub + '.' + host + '/' + pathFor(gg, hash, dir, ext);
  }

  /**
   * 一页的候选地址。正常情况第 1 个就命中，后面几个纯属容错：
   *   1) 算出来的子域 + 上次成功的域名
   *   2) 另一个分片（万一 gg.m 的映射表换了写法）
   *   3) 另一个 CDN 域名
   *   4) 旧方案（b1/b2 + 带格式目录），站点回滚时还有救
   */
  function candidateUrls(gg, hash, dir, ext) {
    const m = ggM(gg, inumOf(hash));
    const other = m === 0 ? 1 : 0;
    const sub = subFor(gg, hash, dir);
    const subAlt = dir === 'webp' ? 'w' + (1 + other) : dir === 'avif' ? 'a' + (1 + other) : String(1 + other);

    const host = (state.tmpl && state.tmpl.host) || CDN_HOSTS[0];
    const out = [];
    const seen = {};
    const add = (s, h) => {
      const url = urlFor(gg, hash, dir, ext, s, h);
      if (seen[url]) return;
      seen[url] = 1;
      out.push({ sub: s, host: h, url: url });
    };

    add(sub, host);
    add(subAlt, host);
    for (const h of CDN_HOSTS) if (h !== host) add(sub, h);

    if (dir !== 'images') {
      add('b1', CDN_HOSTS[0]);
      add('b2', CDN_HOSTS[0]);
    }
    return out;
  }

  // 只记「哪个 CDN 域名上次成功」，省一次试错；不再缓存子域
  async function ensureTemplate() {
    if (state.tmpl && state.tmpl.host) return state.tmpl;
    const cached = await util.storageGet(K_TPL, null);
    if (cached && cached.host && Date.now() - (cached.at || 0) < TPL_TTL) {
      state.tmpl = cached;
    } else {
      state.tmpl = { host: CDN_HOSTS[0], at: Date.now() };
    }
    return state.tmpl;
  }

  async function noteHost(host) {
    if (!state.tmpl) state.tmpl = { host: host, at: Date.now() };
    if (state.tmpl.host === host) return;
    state.tmpl = { host: host, at: Date.now() };
    await util.storageSet(K_TPL, state.tmpl);
  }

  /* ------------------------------------------------------------ 作品信息 */

  function extOfName(name) {
    const m = /\.([A-Za-z0-9]+)$/.exec(String(name || ''));
    return m ? m[1].toLowerCase() : '';
  }

  /**
   * 单页的格式候选，按优先级排列。
   *
   * 关键点：hitomi 的 haswebp / hasavif 是**逐文件**的标记，不是整部作品一个值。
   * 动图（gif）不会被转成 webp，个别页转换失败时也只保留原始扩展名。
   * 以前用 files.some(f => f.haswebp) 给整部作品定一种格式，碰到混合格式的作品，
   * 那一页就会拿错误的扩展名去拼地址 → 探测阶段 20 个候选全 404 →
   * 报成「所有候选模板都不可用（疑似站点改版）」，看起来像网络问题。
   *
   * 现在逐页给出候选链：主格式 → 其它已声明的格式 → 原始扩展名 → jpg/png 兜底。
   * 正常情况下第一项就命中，探测结果仍按 dir:ext 缓存，不会变慢。
   */
  function formatsFor(info, index, prefer) {
    const files = (info && info.files) || [];
    const f = files[index] || {};
    const orig = extOfName(f.name) || 'jpg';
    const out = [];
    const push = (dir, ext) => {
      if (!ext) return;
      if (!out.some((x) => x.dir === dir && x.ext === ext)) out.push({ dir: dir, ext: ext });
    };

    if (prefer === 'original') {
      push('images', orig);
      if (f.haswebp) push('webp', 'webp');
      if (f.hasavif) push('avif', 'avif');
      if (orig !== 'jpg') push('images', 'jpg');
      if (orig !== 'png') push('images', 'png');
    } else {
      if (f.haswebp) push('webp', 'webp');
      if (f.hasavif) push('avif', 'avif');
      push('images', orig);
      if (orig !== 'jpg') push('images', 'jpg');
      if (orig !== 'png') push('images', 'png');
    }
    if (!out.length) push('images', 'jpg');
    return out;
  }

  /**
   * 整部作品的主格式（取第 1 页），只用于展示/兼容旧调用。
   * 真正的下载请用 formatsFor()，逐页判断。
   */
  function pickFormat(info, prefer) {
    return formatsFor(info, 0, prefer)[0] || { dir: 'images', ext: 'jpg' };
  }

  async function getGallery(gid, force) {
    gid = Number(gid);
    if (!force && state.memGal.has(gid)) return state.memGal.get(gid);

    const cacheKey = K_GAL(gid);
    if (!force) {
      const cached = await util.storageGet(cacheKey, null);
      if (cached && cached.data && Date.now() - cached.at < GAL_TTL) {
        state.memGal.set(gid, cached.data);
        return cached.data;
      }
    }

    const s = await ensureSession();
    const res = await req(s.ltn + '/galleries/' + gid + '.js', { cache: 'force-cache' }, 25000);
    if (!res.ok) throw new Error('读取作品 ' + gid + ' 信息失败：HTTP ' + res.status);
    const text = await res.text();
    const a = text.indexOf('{');
    const b = text.lastIndexOf('}');
    if (a < 0 || b < a) throw new Error('作品 ' + gid + ' 的 galleryinfo 格式异常');

    let data;
    try {
      data = JSON.parse(text.slice(a, b + 1));
    } catch (e) {
      throw new Error('作品 ' + gid + ' 的 galleryinfo 解析失败');
    }
    state.memGal.set(gid, data);
    await util.storageSet(cacheKey, { at: Date.now(), data: data });
    return data;
  }

  /* ------------------------------------------------------------ 图片获取 */

  async function fetchImageOnce(url) {
    const res = await req(url, { credentials: 'omit' }, 60000);
    if (!res.ok) {
      const err = new Error('HTTP ' + res.status);
      err.status = res.status;
      throw err;
    }
    if (!isImageResponse(res)) {
      const err = new Error('返回内容不是图片');
      err.status = res.status;
      throw err;
    }
    const buf = await res.arrayBuffer();
    if (!buf.byteLength) throw new Error('空响应');
    return new Uint8Array(buf);
  }

  /**
   * gg.b 会轮换，失效时所有地址一起 404。这时刷一次会话就够了，
   * 但要限流：一分钟内只刷一次，别让每张失败的图都去抓 gg.js。
   */
  async function refreshSessionThrottled() {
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
    const retries = Math.max(1, opts.retries || 3);
    let list = Array.isArray(formats) ? formats.filter((x) => x && x.ext) : [];
    if (!list.length) list = [{ dir: 'images', ext: 'jpg' }];

    const deadline = Date.now() + (opts.budget || 90000);
    const stat = { notFound: 0, net: 0, limited: 0, server: 0 };
    let lastErr = null;
    let lastUrl = '';

    for (let fi = 0; fi < list.length; fi++) {
      const fmt = list[fi];
      let s = await ensureSession();
      let serverTrouble = false; // 非 404：地址是对的，换候选/换格式都没意义

      for (let round = 0; round < 2; round++) {
        const cands = candidateUrls(s.gg, hash, fmt.dir, fmt.ext);

        for (const c of cands) {
          for (let attempt = 0; attempt < retries; attempt++) {
            if (Date.now() > deadline) break;
            lastUrl = c.url;
            try {
              const bytes = await fetchImageOnce(c.url);
              bytes.dir = fmt.dir;
              bytes.ext = fmt.ext;
              await noteHost(c.host);
              return bytes;
            } catch (e) {
              lastErr = e;
              const st = e.status || 0;
              if (st === 404 || st === 403) {
                stat.notFound += 1;
                break; // 这个候选没戏，换下一个
              }
              // 5xx / 429 / 网络中断：URL 本身大概率是对的，重试同一个就好，
              // 别把 5 个候选各打一遍 —— 那会让失败一页发十几枪、还拖慢整队。
              serverTrouble = true;
              if (st === 429) {
                stat.limited += 1;
                await util.sleep(1200 * (attempt + 1));
              } else if (st >= 500) {
                stat.server += 1;
                await util.sleep(500 * (attempt + 1));
              } else {
                stat.net += 1;
                await util.sleep(300 * (attempt + 1));
              }
            }
          }
          if (serverTrouble) break;
        }

        // 这一轮候选全挂：刷一次会话再试一轮（gg.b 可能变了）
        if (!serverTrouble && round === 0 && (await refreshSessionThrottled())) {
          s = await ensureSession();
          continue;
        }
        break;
      }

      // 服务器/网络问题：换下一种格式也是同样的下场，直接认输
      if (serverTrouble) break;
    }

    const tried = list.map((x) => x.dir + '/' + x.ext).join('、');
    const sum = stat.notFound + stat.net + stat.limited + stat.server || 1;
    const ranked = [
      ['图片地址不存在（HTTP 404）', stat.notFound],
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
    if (!/(^|\.)hitomi\.la$/i.test(u.hostname)) return { kind: 'invalid' };

    const p = u.pathname;
    const gallery = p.match(/^\/(manga|doujinshi|cg|imageset|gamecg|artistcg)\/(?:.+?-)?(\d+)\.html$/);
    if (gallery) return { kind: 'gallery', gid: Number(gallery[2]), url: u.href };

    const short = p.match(/^\/(reader|galleries)\/(\d+)\.html$/);
    if (short) return { kind: 'gallery', gid: Number(short[2]), url: u.href };

    const index = p.match(/^\/(artist|tag|series|character|group|language|type)\/(.+)\.html$/);
    if (index) {
      return { kind: 'index', category: index[1], slug: decodeURIComponent(index[2]), base: u.origin + p, url: u.href };
    }

    if (/\/search\.html$/i.test(p)) return { kind: 'search', url: u.href };

    return { kind: 'other', url: u.href };
  }

  function parseNozomi(buffer) {
    const dv = new DataView(buffer);
    const n = Math.floor(buffer.byteLength / 4);
    const ids = [];
    for (let i = 0; i < n; i++) {
      const id = dv.getInt32(i * 4, false);
      if (id > 0) ids.push(id);
    }
    return ids;
  }

  async function idsFromNozomi(category, slug) {
    const s = await ensureSession();
    // 冒号（tag:xxx）在路径里是合法字符，保留原文更贴近站点自己的请求
    const seg = encodeURIComponent(slug).replace(/%3A/gi, ':');
    const url = s.ltn + '/' + category + '/' + seg + '.nozomi';
    const res = await req(url, { cache: 'no-store' }, 25000);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (!buf.byteLength || buf.byteLength % 4 !== 0) return null;
    const ids = parseNozomi(buf);
    return ids.length ? ids : null;
  }

  const GALLERY_HREF = /^\/(?:manga|doujinshi|cg|imageset|gamecg|artistcg)\/(.+?)-(\d+)\.html$/i;

  function parseListingHtml(html, pageUrl) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const found = [];
    const seen = new Set();

    doc.querySelectorAll('a[href]').forEach((a) => {
      let href = a.getAttribute('href') || '';
      let abs;
      try {
        abs = new URL(href, pageUrl);
      } catch (e) {
        return;
      }
      if (!/(^|\.)hitomi\.la$/i.test(abs.hostname)) return;
      const m = abs.pathname.match(GALLERY_HREF);
      if (!m) return;
      const gid = Number(m[2]);
      if (seen.has(gid)) return;
      seen.add(gid);
      const node = a.querySelector('h1,h2,h3,.dj-title,.lillie') || a;
      const title = (node.textContent || '').replace(/\s+/g, ' ').trim();
      found.push({ gid: gid, title: title || m[1], url: abs.origin + abs.pathname });
    });

    // 分页：抓 ?page=N / 数字链接
    let maxPage = 1;
    doc.querySelectorAll('a[href]').forEach((a) => {
      const href = a.getAttribute('href') || '';
      const m = href.match(/[?&]page=(\d+)/);
      if (m) {
        const n = Number(m[1]);
        if (n > maxPage && n < PAGE_LIMIT) maxPage = n;
        return;
      }
      const text = (a.textContent || '').trim();
      if (/^\d{1,3}$/.test(text)) {
        const n = Number(text);
        if (n > maxPage && n < PAGE_LIMIT) maxPage = n;
      }
    });

    return { items: found, maxPage: maxPage };
  }

  async function fetchHtml(url) {
    const res = await req(url, { credentials: 'include', cache: 'no-store' }, 25000);
    if (!res.ok) throw new Error('页面读取失败：HTTP ' + res.status);
    return res.text();
  }

  async function galleriesFromHtml(startUrl, onProgress) {
    const first = parseListingHtml(await fetchHtml(startUrl), startUrl);
    let all = first.items.slice();
    const maxPage = first.maxPage;

    for (let p = 2; p <= maxPage; p++) {
      const u = new URL(startUrl);
      u.searchParams.set('page', String(p));
      if (onProgress) onProgress(p, maxPage);
      try {
        const r = parseListingHtml(await fetchHtml(u.href), u.href);
        all = all.concat(r.items);
      } catch (e) {
        /* 单页失败不中断 */
      }
    }

    const seen = new Set();
    const out = [];
    for (const it of all) {
      if (seen.has(it.gid)) continue;
      seen.add(it.gid);
      out.push(it);
    }
    return { items: out, pages: maxPage, source: 'html' };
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
      await util.storageSet(K_TPL, {});
      await util.storageSet(K_SESSION, null);
      await ensureSession(true);
    },
    sessionInfo: function () {
      return { ltn: state.ltn, gg: state.gg, tmpl: state.tmpl };
    }
  };
})();
