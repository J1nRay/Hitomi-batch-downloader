/* 下载面板 UI 逻辑 */
(function () {
  'use strict';

  const HB = window.HB;
  const util = HB.util;
  const $ = (s) => document.querySelector(s);

  const K_SETTINGS = 'hb.settings';
  const K_DONE = 'hb.done'; // { [gid]: { t, base, at } }  已成功下载过的作品
  const K_FAILED = 'hb.failed'; // [{ gid, title, artist, reason, at, forceDownload }]
  const LIST_CAP = 2000;
  const REPORT_NAME = '_下载结果.txt';

  const state = {
    items: [], // { gid, title, url, pages, artist, lang, type, checked, order, dupCount, downloaded }
    rows: new Map(), // gid -> row element
    metaToken: 0,
    scanning: false,
    lastError: '',
    jobEls: new Map(),
    sort: 'default',
    dupOnly: false,
    doneOnly: false,
    dupGroups: new Map(),
    dupTimer: null,
    done: {}, // 下载历史
    failed: [], // 失败清单（持久化，重开面板也能重试）
    existingNames: new Set(), // 磁盘上已有的 zip 文件名（小写）
    existingKeys: new Set(), // 同上，去掉扩展名并归一化后的 key
    sourceUrl: '',
    resumeMeta: false,
    stopTimer: null
  };

  let toastTimer = null;
  let staleTicks = 0; // 引擎 running 但没有任何任务在跑的连续秒数

  function isHitomiUrl(u) {
    return HB.hitomi.classifyUrl(u).kind !== 'invalid';
  }

  function toast(msg, isErr) {
    const el = $('#toast');
    el.textContent = msg;
    el.className = 'toast show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(
      () => {
        el.className = 'toast';
      },
      isErr ? 5200 : 2600
    );
  }

  /* ------------------------------------------------------------ 设置存取 */

  const DEFAULT_SETTINGS = {
    folder: 'Hitomi',
    concurrency: 6,
    retries: 3,
    format: 'auto',
    subfolderPerArtist: true,
    saveMode: 'downloads',
    skipDone: true
  };
  let settings = Object.assign({}, DEFAULT_SETTINGS);

  async function loadSettings() {
    const saved = await util.storageGet(K_SETTINGS, null);
    if (saved) settings = Object.assign({}, DEFAULT_SETTINGS, saved);

    if (settings.saveMode === 'fs' && HB.saver.mode !== 'fs') {
      settings.saveMode = 'downloads';
      toast('原自定义目录未授权，当前使用浏览器下载。请先确认保存位置。', true);
    }
    delete settings.skipExisting; // 旧版重复存储的开关可能与界面不一致。

    $('#setFolder').value = settings.folder;
    $('#setFormat').value = settings.format || 'auto';
    $('#setConc').value = settings.concurrency;
    $('#setRetry').value = settings.retries;
    $('#setSub').checked = !!settings.subfolderPerArtist;
    $('#setSkipDone').checked = !!settings.skipDone;
    if (settings.setOpen === false) $('#setBox').open = false;

    const done = await util.storageGet(K_DONE, {});
    state.done = done && typeof done === 'object' ? done : {};

    const failed = await util.storageGet(K_FAILED, []);
    state.failed = Array.isArray(failed) ? failed : [];

    applySettings();
    syncMode();
    syncRetryButton();
  }

  function applySettings() {
    const s = HB.engine.settings;
    s.concurrency = Math.max(1, Math.min(16, Math.trunc(settings.concurrency) || 6));
    s.retries = Math.max(0, Math.min(6, Math.trunc(settings.retries) || 0));
    s.folder = settings.folder;
    s.format = settings.format === 'original' ? 'original' : 'auto';
    s.subfolderPerArtist = !!settings.subfolderPerArtist;
    s.skipExisting = !!settings.skipDone;
    if (HB.saver) HB.saver.mode = settings.saveMode === 'fs' ? 'fs' : 'downloads';
  }

  function saveSettings() {
    applySettings();
    util.storageSet(K_SETTINGS, settings);
  }

  /* ---------------------------------------------------------- 保存位置显示 */

  function renderPathText() {
    const segs = [];
    if (settings.saveMode === 'fs' && HB.saver.dirName) segs.push(HB.saver.dirName);
    else segs.push('浏览器下载目录');
    const folders = util.folderParts(settings.folder);
    segs.push(...folders);
    if (settings.subfolderPerArtist) segs.push('<作者>');
    segs.push('<标题>.zip');
    $('#pathText').textContent = segs.join(' / ');

    const sum = $('#setSummary');
    if (sum) {
      const root = settings.saveMode === 'fs' ? HB.saver.dirName || '自定义目录' : '浏览器下载';
      sum.textContent = root + ' · ' + (folders.join('/') || '根目录');
    }
  }

  function syncMode() {
    const fsOk = HB.saver.supportsFS();
    document.querySelectorAll('#saveMode button').forEach((b) => {
      b.classList.toggle('on', b.dataset.mode === settings.saveMode);
      b.setAttribute('aria-pressed', String(b.dataset.mode === settings.saveMode));
      if (b.dataset.mode === 'fs') b.disabled = !fsOk;
    });

    $('#btnPickDir').textContent = settings.saveMode === 'fs' ? '更换目录…' : '选择目录…';

    const hint = $('#saveHint');
    if (settings.saveMode === 'fs') {
      hint.textContent = HB.saver.dirName
        ? '写入「' + HB.saver.dirName + '」，全程静默，不会再弹保存框。'
        : '还没有选择目录，点下面「选择目录…」。';
    } else {
      hint.textContent =
        '若 Chrome 开着「每次询问保存位置」，这里每部都会弹框；换「自定义目录」可彻底免弹窗。';
    }
    renderPathText();
  }

  async function switchMode(mode) {
    if (mode === settings.saveMode) return;
    if (mode === 'fs') {
      if (!HB.saver.supportsFS()) {
        toast('当前浏览器不支持目录选择，请用 Chrome 110+', true);
        return;
      }
      if (!HB.saver.handle || !(await HB.saver.ready())) {
        return pickDir();
      }
    }
    settings.saveMode = mode;
    saveSettings();
    syncMode();
    await refreshExisting(true);
    applyDoneFlags();
  }

  async function pickDir() {
    try {
      const r = await HB.saver.pick();
      if (!r.granted) {
        toast('目录授权被拒绝，保留原保存位置', true);
        return false;
      }
      settings.saveMode = 'fs';
      saveSettings();
      syncMode();
      await refreshExisting(true);
      applyDoneFlags();
      toast('已选择目录：' + r.name);
      return true;
    } catch (e) {
      if (e && (e.name === 'AbortError' || /abort/i.test(String(e.message || '')))) return false;
      toast('选择目录失败：' + (e && e.message ? e.message : e), true);
      return false;
    }
  }

  /* ---------------------------------------------------------------- 列表 */

  function artistFromUrl(u) {
    try {
      const p = new URL(u).pathname;
      const m = p.match(/^\/(?:artist|group|tag|series|character|language|type)\/(.+)\.html$/);
      if (!m) return '';
      return decodeURIComponent(m[1]).replace(/-(all|chinese|english|japanese|korean)$/i, '');
    } catch (e) {
      return '';
    }
  }

  function makeRow(item) {
    const row = document.createElement('label');
    row.className = 'row';
    row.dataset.gid = String(item.gid);

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = !!item.checked;
    chk.addEventListener('change', () => {
      setChecked(item, chk.checked);
      updateStats();
    });

    const main = document.createElement('div');
    main.className = 'row-main';

    const title = document.createElement('div');
    title.className = 'row-title';
    title.textContent = item.title || '#' + item.gid;

    const meta = document.createElement('div');
    meta.className = 'row-meta';

    const done = document.createElement('span');
    done.className = 'done-badge';
    done.textContent = '已下载';
    done.hidden = true;
    meta.appendChild(done);

    const dup = document.createElement('span');
    dup.className = 'dup-badge';
    dup.hidden = true;
    meta.appendChild(dup);

    const idTag = document.createElement('span');
    idTag.textContent = '#' + item.gid;
    meta.appendChild(idTag);

    const infoTag = document.createElement('span');
    infoTag.className = 'js-info';
    infoTag.textContent = '读取中…';
    meta.appendChild(infoTag);

    main.appendChild(title);
    main.appendChild(meta);
    row.appendChild(chk);
    row.appendChild(main);

    item._el = { row, chk, title, info: infoTag, dup, done };
    updateRow(item); // 重建行时要用已有数据回填，否则会退回「读取中…」
    return row;
  }

  function updateRow(item) {
    const ref = item._el;
    if (!ref) return;
    ref.title.textContent = item.title || '#' + item.gid;
    const bits = [];
    if (item.pages) bits.push(item.pages + ' 页');
    if (item.type) bits.push(item.type);
    if (item.lang) bits.push(item.lang);
    ref.info.textContent = bits.length
      ? bits.join(' · ')
      : item.metaError
      ? '信息读取失败'
      : item.loaded
      ? '—'
      : '读取中…';

    ref.done.hidden = !item.downloaded;
    if (ref.row) ref.row.classList.toggle('is-done', !!item.downloaded);
  }

  function setChecked(item, on, manual = true) {
    item.checked = !!on;
    if (manual) {
      item.manual = true;
      item.forceDownload = on && item.downloaded;
    }
    if (item._el) item._el.chk.checked = item.checked;
  }

  /* ------------------------------------------------------------ 重复识别 */

  // 忽略标题大小写、空白和标点，保留字母与数字。
  function titleKey(title) {
    const t = String(title || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, '');
    return t.length >= 2 ? t : '';
  }

  function recomputeDuplicates() {
    const n = state.items.length;
    for (const it of state.items) it.dupCount = 0;
    if (n < 2) {
      state.dupGroups = new Map();
      return;
    }

    // 并查集：标题相似 或 内容指纹相同，任一命中就算同一组
    const parent = new Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (x) => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]];
        x = parent[x];
      }
      return x;
    };
    const union = (a, b) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const byTitle = new Map();
    const bySig = new Map();

    state.items.forEach((it, i) => {
      const key = titleKey(it.title);
      if (key) {
        if (byTitle.has(key)) union(i, byTitle.get(key));
        else byTitle.set(key, i);
      }
      if (it.sig) {
        if (bySig.has(it.sig)) union(i, bySig.get(it.sig));
        else bySig.set(it.sig, i);
      }
    });

    const groups = new Map();
    for (let i = 0; i < n; i++) {
      const root = find(i);
      let arr = groups.get(root);
      if (!arr) groups.set(root, (arr = []));
      arr.push(state.items[i]);
    }

    state.dupGroups = new Map();
    for (const [root, arr] of groups) {
      if (arr.length < 2) continue;
      state.dupGroups.set(root, arr);
      for (const it of arr) it.dupCount = arr.length;
    }
  }

  function refreshDupBadges() {
    recomputeDuplicates();
    for (const it of state.items) {
      const row = state.rows.get(it.gid);
      if (!row || !it._el) continue;
      const isDup = it.dupCount > 1;
      row.classList.toggle('is-dup', isDup);
      it._el.dup.hidden = !isDup;
      if (isDup) it._el.dup.textContent = '重复 ×' + it.dupCount;
    }
    applyFilter(); // 「只看重复」时可见性要跟着重算，内部会刷新统计
  }

  // 元数据是陆续到达的，标注重算做个防抖，避免每来一部就整表重刷
  function scheduleDupRefresh() {
    if (state.dupTimer) return;
    state.dupTimer = setTimeout(() => {
      state.dupTimer = null;
      refreshDupBadges();
    }, 250);
  }

  const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' }).compare;

  function sortItems() {
    const arr = state.items;
    // 先按「归一化名称」排，同名的一定相邻；再按原始标题、ID 兜底保证顺序稳定
    const ck = (t) => titleKey(t) || '\uffff'; // 标题还没读到的排到最后
    // 分段：数字开头 → 拉丁开头 → 其它（中日文）。跟资源管理器的习惯一致
    const rank = (s) => (/^[0-9]/.test(s) ? 0 : /^[a-z]/i.test(s) ? 1 : 2);
    const byTitle = (a, b) => {
      const ka = ck(a.title);
      const kb = ck(b.title);
      const ba = ka === '\uffff' ? 1 : 0;
      const bb = kb === '\uffff' ? 1 : 0;
      if (ba !== bb) return ba - bb;
      return (
        rank(ka) - rank(kb) ||
        collator(ka, kb) ||
        collator(a.title || '', b.title || '') ||
        a.gid - b.gid
      );
    };

    if (state.sort === 'title') arr.sort(byTitle);
    else if (state.sort === 'title-desc') arr.sort((a, b) => byTitle(b, a));
    else if (state.sort === 'pages') arr.sort((a, b) => (b.pages || 0) - (a.pages || 0) || byTitle(a, b));
    else if (state.sort === 'id') arr.sort((a, b) => b.gid - a.gid);
    else arr.sort((a, b) => (a.order || 0) - (b.order || 0));
  }

  /**
   * 每组重复只留一份。
   * 保留页数「最少」的那部——同一份漫画的不同上传，页数多出来的
   * 通常是上传者插的广告页/尾页，不是正文。
   */
  function keepOnePerGroup() {
    if (!state.dupGroups.size) {
      toast('当前没有检测到重复');
      return;
    }
    let groups = 0;
    let unchecked = 0;

    for (const arr of state.dupGroups.values()) {
      const selected = arr.filter((it) => it.checked);
      if (selected.length < 2) continue;
      groups++;
      const best = selected.reduce((a, b) => (b.pages || Infinity) < (a.pages || Infinity) ? b : a);
      for (const it of selected) {
        if (it === best) continue;
        setChecked(it, false);
        unchecked++;
      }
    }

    updateStats();
    toast('已处理 ' + groups + ' 组重复作品，取消勾选 ' + unchecked + ' 部');
  }

  /* ---------------------------------------------------------- 已下载识别 */

  /** 从磁盘上已有的 zip 文件名重建匹配用的索引 */
  async function refreshExisting(force) {
    const mode = HB.saver.mode;
    const root = HB.saver.handle;
    let names;
    try {
      names = await HB.saver.listNames(!!force);
    } catch (e) {
      names = new Set();
    }
    if (HB.saver.mode !== mode || HB.saver.handle !== root) return;
    state.existingNames = names;
    const keys = new Set();
    for (const n of names) {
      const stem = n.replace(/\.zip$/i, '').replace(/\s*\(\d+\)$/, '');
      const k = titleKey(stem);
      if (k) keys.add(k);
    }
    state.existingKeys = keys;
  }

  function isDownloaded(it) {
    const base = state.done[it.gid]?.base;
    if (base && state.existingNames.has(base.toLowerCase())) return true;
    const k = titleKey(it.title);
    return !!(k && state.existingKeys.has(k));
  }

  // 目录或开关变更只恢复自动取消的勾选，保留用户手动选择。
  function applyDoneFlag(it) {
    it.downloaded = isDownloaded(it);
    if (!it.manual) setChecked(it, !(it.downloaded && settings.skipDone), false);
    updateRow(it);
  }

  function applyDoneFlags() {
    for (const it of state.items) applyDoneFlag(it);
    applyFilter();
  }

  /* ------------------------------------------------------------ 渲染/筛选 */

  function renderList(items) {
    const list = $('#list');
    list.textContent = '';
    state.rows.clear();
    const frag = document.createDocumentFragment();
    for (const it of items) {
      const row = makeRow(it);
      state.rows.set(it.gid, row);
      frag.appendChild(row);
    }
    list.appendChild(frag);
    $('#empty').classList.toggle('hidden', items.length > 0);
    refreshDupBadges();
  }

  function applyFilter() {
    const q = $('#filter').value.trim().toLowerCase();
    const dupOnly = state.dupOnly;
    const doneOnly = state.doneOnly;
    for (const it of state.items) {
      const row = state.rows.get(it.gid);
      if (!row) continue;
      const hit =
        (!q || String(it.gid).indexOf(q) >= 0 || (it.title || '').toLowerCase().indexOf(q) >= 0) &&
        (!dupOnly || it.dupCount > 1) &&
        (!doneOnly || !it.downloaded);
      row.classList.toggle('is-hidden', !hit);
    }
    updateStats();
  }

  function visibleItems() {
    return state.items.filter((it) => {
      const row = state.rows.get(it.gid);
      return row && !row.classList.contains('is-hidden');
    });
  }

  function updateStats() {
    const sel = state.items.filter((i) => i.checked).length;
    const total = state.items.length;
    $('#listStat').textContent = total
      ? '共 ' + total + ' 部，已选 ' + sel + ' 部'
      : state.scanning
      ? '抓取中…'
      : '尚未抓取';

    const dupGroups = state.dupGroups ? state.dupGroups.size : 0;
    const dupItems = state.items.filter((i) => i.dupCount > 1).length;
    const dupStat = $('#dupStat');
    if (dupGroups > 0) {
      dupStat.hidden = false;
      dupStat.textContent = '重复 ' + dupGroups + ' 组 / ' + dupItems + ' 部';
    } else {
      dupStat.hidden = true;
    }
    $('#btnDedup').disabled = dupGroups === 0;

    const doneItems = state.items.filter((i) => i.downloaded).length;
    const doneStat = $('#doneStat');
    const disk = state.existingNames.size;
    if (total || disk) {
      doneStat.hidden = false;
      // 只在「磁盘上的 zip 比识别出来的多」时才补这个数字 —— 这正是用户最困惑的场景；
      // 反之（多个重复作品对上同一个文件）不展示，免得看着像算错了
      doneStat.textContent = '已下载 ' + doneItems + ' 部' + (disk > doneItems ? ' · 索引 ' + disk + ' 个' : '');
      doneStat.title =
        '只统计「当前列表里」能对上磁盘文件的作品。\n' +
        '索引来源：' +
        (settings.saveMode === 'fs' ? '自定义目录 + 浏览器下载记录' : '浏览器下载记录（不含历史被清掉的文件）') +
        '\n索引中共 ' +
        disk +
        ' 个不同的 zip 文件名，本列表命中 ' +
        doneItems +
        ' 部（一个文件可能对上多条重复作品）。点这里可重新扫描。';
    } else {
      doneStat.hidden = true;
    }

    const chkAll = $('#chkAll');
    const vis = visibleItems();
    const visSel = vis.filter((i) => i.checked).length;
    chkAll.checked = vis.length > 0 && visSel === vis.length;
    chkAll.indeterminate = visSel > 0 && visSel < vis.length;
  }

  /* -------------------------------------------------------------- 抓取流程 */

  async function scan(url) {
    if (state.scanning) return;
    url = (url || '').trim();
    if (!url) {
      toast('请先填写列表页地址', true);
      return;
    }
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;

    state.scanning = true;
    state.metaToken++;
    state.lastError = '';
    $('#btnScan').disabled = true;
    $('#listStat').textContent = '抓取中…';
    $('#empty').classList.add('hidden');

    try {
      const res = await HB.hitomi.listGalleries(url, (p, max) => {
        $('#listStat').textContent = '抓取第 ' + p + '/' + max + ' 页…';
      });

      if (!res.items.length) throw new Error('这个页面没有找到任何作品');

      await refreshExisting(true);

      state.sourceUrl = url;
      const artist = artistFromUrl(url);
      let raw = res.items;
      let truncated = 0;
      if (raw.length > LIST_CAP) {
        truncated = raw.length - LIST_CAP;
        raw = raw.slice(0, LIST_CAP);
      }
      state.items = raw.map((it, idx) => ({
        gid: it.gid,
        title: it.title || '',
        url: it.url || '',
        artist: artist,
        pages: 0,
        checked: true,
        order: idx
      }));

      renderList(state.items);
      applyDoneFlags();

      const dl = state.items.filter((i) => i.downloaded).length;
      if (res.missed?.length) state.lastError = '部分列表页读取失败，页码 ' + res.missed.join('、');
      toast(
        '抓到 ' +
          state.items.length +
          ' 部（' +
          (res.source === 'nozomi' ? '索引直读' : res.source === 'single' ? '单部作品' : '页面解析') +
          '）' +
          (dl && settings.skipDone ? '，其中 ' + dl + ' 部本地已有 zip，已自动取消勾选' : '') +
          (truncated ? '，另有 ' + truncated + ' 部超出上限未列出' : '') +
          (state.lastError ? '，' + state.lastError : ''),
        !!state.lastError
      );
      loadMeta(state.metaToken);
    } catch (e) {
      state.lastError = e && e.message ? e.message : String(e);
      $('#listStat').textContent = '抓取失败';
      if (!state.items.length) $('#empty').classList.remove('hidden');
      toast(state.lastError, true);
      updateDiag();
    } finally {
      state.scanning = false;
      $('#btnScan').disabled = false;
      updateStats();
    }
  }

  async function loadMeta(token) {
    const queue = state.items.filter((it) => !it.loaded && !it.metaError);
    let next = 0;
    const workers = Array.from({ length: 3 }, async () => {
      while (next < queue.length && token === state.metaToken) {
        const it = queue[next++];
        try {
          const info = await HB.hitomi.getGallery(it.gid);
          if (token !== state.metaToken) return;
          it.title = info.title || it.title;
          const files = info.files || [];
          it.pages = files.length;
          // 内容指纹：页数 + 首尾图 hash。用来抓「改了名字的同一份上传」
          it.sig = files[0]?.hash && files.at(-1)?.hash
            ? files.length + '|' + files[0].hash + '|' + files.at(-1).hash
            : '';
          it.type = info.type || '';
          it.lang = info.language || '';
          it.loaded = true;
          if (!it.artist && info.artists && info.artists[0]) it.artist = info.artists[0].artist || '';
        } catch (e) {
          if (token !== state.metaToken) return;
          it.metaError = e && e.message;
        }
        applyDoneFlag(it);
        scheduleDupRefresh();
      }
    });
    await Promise.all(workers);
    if (token !== state.metaToken) return;

    // 元数据齐了再按当前选择排一次，这样重复项一定是相邻的
    if (state.sort !== 'default') {
      sortItems();
      renderList(state.items);
      applyDoneFlags();
    } else {
      refreshDupBadges();
    }
    updateStats();
  }

  /* ---------------------------------------------------------------- 任务 */

  const STATUS_TEXT = {
    waiting: '排队中',
    meta: '读取信息',
    download: '下载中',
    pack: '打包中',
    save: '保存中',
    done: '完成',
    skipped: '已存在',
    error: '失败',
    canceled: '已取消'
  };

  function ensureJobEl(job) {
    let el = state.jobEls.get(job.id);
    if (el) return el;

    el = document.createElement('div');
    el.className = 'job';

    const top = document.createElement('div');
    top.className = 'job-top';

    const title = document.createElement('span');
    title.className = 'job-title';
    title.textContent = job.title;

    const badge = document.createElement('span');
    badge.className = 'job-badge';

    top.appendChild(title);
    top.appendChild(badge);

    const bar = document.createElement('div');
    bar.className = 'bar';
    const fill = document.createElement('i');
    bar.appendChild(fill);

    const err = document.createElement('div');
    err.className = 'job-err';
    err.style.display = 'none';

    const note = document.createElement('div');
    note.className = 'job-note';
    note.style.display = 'none';

    const actions = document.createElement('div');
    actions.className = 'job-actions';
    actions.style.display = 'none';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'link';
    retry.textContent = '重试这一部';
    retry.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (HB.engine.running && !unwedgeIfStale()) {
        toast('等当前任务跑完再重试');
        return;
      }
      clearTimeout(state.stopTimer);
      if (HB.engine.retryJob(job.id)) {
        updateRunButtons();
        toast('已重新排队：' + job.title);
      }
    });
    actions.appendChild(retry);

    // 放弃这一部：从队列和失败记录里一起去掉，免得「重试失败」的计数
    // 永远挂着这几部，想不管它们都不行。
    const ignore = document.createElement('button');
    ignore.type = 'button';
    ignore.className = 'link';
    ignore.textContent = '忽略';
    ignore.title = '从队列和失败记录里去掉这部，不再提示重试';
    ignore.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      HB.engine.jobs = HB.engine.jobs.filter((j) => j.id !== job.id);
      state.jobEls.delete(job.id);
      const before = state.failed.length;
      state.failed = state.failed.filter((f) => Number(f.gid) !== Number(job.gid));
      if (state.failed.length !== before) persistFailed();
      renderJobs();
      updateRunButtons();
      toast('已忽略：' + job.title);
    });
    actions.appendChild(ignore);

    el.appendChild(top);
    el.appendChild(bar);
    el.appendChild(err);
    el.appendChild(note);
    el.appendChild(actions);

    el._refs = { title, badge, bar, fill, err, note, actions };
    state.jobEls.set(job.id, el);
    return el;
  }

  function renderJob(job) {
    const el = ensureJobEl(job);
    const r = el._refs;
    r.title.textContent = job.title;

    const pct = job.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;

    if (job.status === 'download' || job.status === 'waiting') {
      r.badge.textContent = job.status === 'waiting' ? '排队中' : job.done + '/' + job.total;
      r.badge.className = 'job-badge';
      r.bar.classList.remove('indeterminate');
      r.fill.style.width = pct + '%';
    } else if (job.status === 'pack' || job.status === 'save' || job.status === 'meta') {
      r.badge.textContent = STATUS_TEXT[job.status];
      r.badge.className = 'job-badge';
      r.bar.classList.add('indeterminate');
    } else if (job.status === 'done') {
      r.badge.textContent = '完成 · ' + util.bytes(job.bytes);
      r.badge.className = 'job-badge ok';
      r.bar.classList.remove('indeterminate');
      r.fill.style.width = '100%';
    } else if (job.status === 'skipped') {
      r.badge.textContent = '已存在 · 跳过';
      r.badge.className = 'job-badge ok';
      r.bar.classList.remove('indeterminate');
      r.fill.style.width = '100%';
    } else if (job.status === 'error') {
      r.badge.textContent = job.retried ? '失败 · 已重试 ' + job.retried : '失败';
      r.badge.className = 'job-badge err';
      r.bar.classList.remove('indeterminate');
    } else if (job.status === 'canceled') {
      r.badge.textContent = '已取消';
      r.badge.className = 'job-badge';
      r.bar.classList.remove('indeterminate');
    }

    if (job.error && job.status === 'error') {
      r.err.textContent = job.error;
      r.err.style.display = '';
      r.actions.style.display = '';
    } else {
      r.err.style.display = 'none';
      r.actions.style.display = 'none';
    }

    if (job.note) {
      r.note.textContent = job.note;
      r.note.style.display = '';
    } else {
      r.note.style.display = 'none';
    }

    return el;
  }

  const changedJobs = new Set();
  let jobRenderScheduled = false;
  function scheduleJobRender(job) {
    changedJobs.add(job);
    if (jobRenderScheduled) return;
    jobRenderScheduled = true;
    requestAnimationFrame(() => {
      jobRenderScheduled = false;
      for (const j of changedJobs) {
        if (state.jobEls.has(j.id)) renderJob(j);
      }
      changedJobs.clear();
    });
  }

  function renderJobs() {
    const wrap = $('#jobs');
    const jobs = HB.engine.jobs;

    if (!jobs.length) {
      wrap.textContent = '';
      const empty = document.createElement('div');
      empty.className = 'jobs-empty';
      empty.textContent = '队列为空';
      wrap.appendChild(empty);
      state.jobEls.clear();
      $('#jobStat').textContent = '';
      return;
    }

    // 只在数量变化时整体重建，其余情况原地更新
    if (wrap.children.length !== jobs.length || wrap.querySelector('.jobs-empty')) {
      wrap.textContent = '';
      state.jobEls.clear();
      for (const job of jobs) wrap.appendChild(renderJob(job));
    } else {
      for (const job of jobs) {
        const el = renderJob(job);
        if (el.parentNode !== wrap) wrap.appendChild(el);
      }
    }

    renderJobStats();
  }

  function renderJobStats() {
    const s = HB.engine.stats();
    $('#jobStat').textContent =
      s.done + '/' + s.total + (s.skipped ? ' · 跳过 ' + s.skipped : '') + (s.error ? ' · 失败 ' + s.error : '') + (s.canceled ? ' · 取消 ' + s.canceled : '');
    syncRetryButton();
  }

  /* -------------------------------------------------------- 失败清单/结果 */

  function persistDone() {
    // 只留最近 3000 条，避免无限膨胀
    const entries = Object.keys(state.done);
    if (entries.length > 3000) {
      entries
        .sort((a, b) => (state.done[b].at || 0) - (state.done[a].at || 0))
        .slice(3000)
        .forEach((k) => delete state.done[k]);
    }
    util.storageSet(K_DONE, state.done);
  }

  function persistFailed() {
    if (state.failed.length > 500) state.failed = state.failed.slice(0, 500);
    util.storageSet(K_FAILED, state.failed);
  }

  function onJobOk(job) {
    // 记进下载历史
    const base = String(job.savedPath || job.zipName || '').split('/').pop();
    state.done[job.gid] = { t: job.title, base: base, at: Date.now() };
    persistDone();

    // 磁盘索引同步更新，免得「已下载」判定要等下次刷新
    if (base) {
      state.existingNames.add(base.toLowerCase());
      const k = titleKey(base.replace(/\.zip$/i, ''));
      if (k) state.existingKeys.add(k);
    }

    // 清出失败清单
    if (state.failed.length) {
      const before = state.failed.length;
      state.failed = state.failed.filter((f) => Number(f.gid) !== Number(job.gid));
      if (state.failed.length !== before) persistFailed();
    }

    const it = state.items.find((i) => Number(i.gid) === Number(job.gid));
    if (it) {
      it.downloaded = true;
      it.title = job.title;
      it.pages = job.total;
      it.forceDownload = false;
      updateRow(it);
      if (state.doneOnly) applyFilter();
      else updateStats();
    }
  }

  function onJobFail(job) {
    const rec = state.failed.find((f) => Number(f.gid) === Number(job.gid));
    if (rec) {
      rec.reason = job.error || '';
      rec.forceDownload = job.forceDownload;
      rec.at = Date.now();
    } else {
      state.failed.unshift({
        gid: job.gid,
        title: job.title,
        artist: job.artist || '',
        reason: job.error || '',
        forceDownload: job.forceDownload,
        at: Date.now()
      });
    }
    persistFailed();
  }

  function failedCount() {
    const set = new Set();
    for (const j of HB.engine.failedJobs()) set.add(String(j.gid));
    for (const f of state.failed) set.add(String(f.gid));
    return set.size;
  }

  function syncRetryButton() {
    const btn = $('#btnRetryFailed');
    if (!btn) return;
    const n = failedCount();
    btn.textContent = '重试失败 (' + n + ')';
    btn.disabled = n === 0 || HB.engine.running;
  }

  function updateRunButtons() {
    $('#btnStart').disabled = HB.engine.running;
    $('#btnStop').disabled = !HB.engine.running;
    syncRetryButton();
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function fmtTime(d) {
    return (
      d.getFullYear() +
      '-' +
      pad2(d.getMonth() + 1) +
      '-' +
      pad2(d.getDate()) +
      ' ' +
      pad2(d.getHours()) +
      ':' +
      pad2(d.getMinutes()) +
      ':' +
      pad2(d.getSeconds())
    );
  }

  function reportPath() {
    const segs = util.folderParts(settings.folder);
    segs.push(REPORT_NAME);
    return segs.join('/');
  }

  /** 生成结果报告文本：成功/跳过/失败三张清单，失败项带可直接打开的地址 */
  function buildReport() {
    const jobs = HB.engine.jobs;
    const s = HB.engine.stats();
    const ok = jobs.filter((j) => j.status === 'done');
    const skipped = jobs.filter((j) => j.status === 'skipped');
    const bad = jobs.filter((j) => j.status === 'error');

    const lines = [];
    lines.push('Hitomi 批量下载结果');
    lines.push('时间  : ' + fmtTime(new Date()));
    if (state.sourceUrl) lines.push('来源  : ' + state.sourceUrl);
    lines.push('位置  : ' + ($('#pathText').textContent || '').replace(/\s*\/\s*/g, '/'));
    lines.push('');
    lines.push('合计 ' + s.total + ' 部 — 成功 ' + ok.length + ' · 跳过(已存在) ' + skipped.length + ' · 失败 ' + bad.length +
      (s.canceled ? ' · 取消 ' + s.canceled : '') +
      (s.running + s.waiting ? ' · 未结束 ' + (s.running + s.waiting) : ''));
    lines.push('');

    if (bad.length) {
      lines.push('===== 下载失败（' + bad.length + ' 部，可在面板里点「重试失败」）=====');
      bad.forEach((j, i) => {
        lines.push(pad2(i + 1) + '. ' + j.title);
        lines.push('    原因: ' + (j.error || '未知'));
        lines.push('    地址: https://hitomi.la/galleries/' + j.gid + '.html');
      });
      lines.push('');
    }

    if (skipped.length) {
      lines.push('===== 已存在，跳过（' + skipped.length + ' 部）=====');
      skipped.forEach((j, i) => {
        lines.push(pad2(i + 1) + '. ' + j.title + '  →  ' + (j.savedPath || j.zipName || ''));
      });
      lines.push('');
    }

    if (ok.length) {
      lines.push('===== 下载成功（' + ok.length + ' 部）=====');
      ok.forEach((j, i) => {
        lines.push(pad2(i + 1) + '. ' + j.title + '  →  ' + (j.savedPath || j.zipName || ''));
      });
      lines.push('');
    }

    return lines.join('\r\n');
  }

  async function writeReport() {
    if (!HB.engine.jobs.length) return false;
    const text = buildReport();
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    await HB.saver.saveFile(reportPath(), blob, {
      conflictAction: 'overwrite',
      keepForReveal: true
    });
    return true;
  }

  /* --------------------------------------------------------------- 事件 */

  // running 为 true 但队列里没有任何一部在真正跑（meta/download/pack/save），
  // 说明上一轮循环卡死或异常退出了。不清掉这个标记，后面所有「开始下载」
  // 都会被「任务正在进行中」挡回去，面板看起来就是被锁住了。
  function unwedgeIfStale() {
    if (!HB.engine.running) return false;
    if (HB.engine.busy()) return false;
    HB.engine.abandon();
    return true;
  }

  function selectedItems() {
    return state.items.filter((it) => {
      const box = it._el?.chk;
      if (box && box.checked !== it.checked) setChecked(it, box.checked);
      return it.checked;
    });
  }

  function startDownload() {
    try {
      if (HB.engine.running && !unwedgeIfStale()) {
        toast('任务正在进行中；若已卡住，点「停止」或「清空任务」强制结束', true);
        return;
      }
      // 上一次点「停止」留下的强杀计时器不能再作用于这一轮
      clearTimeout(state.stopTimer);

      const picked = selectedItems();
      if (!picked.length) {
        toast(state.items.length ? '请先勾选要下载的作品（当前已选 0 部）' : '还没有列表，请先抓取', true);
        return;
      }
      if (picked.length > 1000) {
        toast('一次最多 1000 部，请分批下载', true);
        return;
      }

      // 开始下载后停止后台预读元数据，把请求让给真正的下载
      state.resumeMeta = state.items.some((it) => !it.loaded && !it.metaError);
      state.metaToken++;

      state.jobEls.clear();
      $('#jobs').textContent = '';
      HB.engine.jobs = [];

      HB.engine.enqueue(picked);

      // 先把队列画出来再启动：万一启动阶段出异常，也不会显示成「队列为空」
      renderJobs();
      updateRunButtons();

      // 收起设置，让队列占满侧栏
      settings.setOpen = false;
      util.storageSet(K_SETTINGS, settings);
      $('#setBox').open = false;

      if (!HB.engine.start()) {
        // 还有一轮卡死的旧循环占着锁，直接作废它再起
        HB.engine.abandon();
        updateRunButtons();
        toast('检测到上一轮任务没有真正结束，已强制复位，请再点一次「开始下载」', true);
        renderJobs();
        return;
      }

      updateRunButtons();
      toast('已加入队列：' + picked.length + ' 部');
    } catch (e) {
      toast('开始下载失败：' + (e && e.message ? e.message : e), true);
      try {
        renderJobs();
        updateRunButtons();
      } catch (e2) {
        /* 忽略 */
      }
    }
  }

  function retryFailed() {
    const engine = HB.engine;
    if (engine.running && !unwedgeIfStale()) {
      toast('等当前任务跑完再重试，若已卡住可点「停止」或「清空任务」', true);
      return;
    }
    clearTimeout(state.stopTimer);
    // 按按钮显示的并集重试，保留本批成功行，补上之前批次留下的失败项。
    const current = new Set(engine.failedJobs().map((j) => Number(j.gid)));
    const extra = state.failed.filter((f) => !current.has(Number(f.gid)));
    if (extra.length) {
      const extraIds = new Set(extra.map((f) => Number(f.gid)));
      engine.jobs = engine.jobs.filter((j) => !extraIds.has(Number(j.gid)));
      engine.enqueue(extra);
      state.jobEls.clear();
      $('#jobs').textContent = '';
    }
    const n = engine.retryFailed() + extra.length;
    if (!n) {
      toast('没有失败的任务');
      syncRetryButton();
      return;
    }
    if (!engine.running) engine.start();
    renderJobs();
    updateRunButtons();
    toast('已重新排队 ' + n + ' 部失败作品');
  }

  async function openResults() {
    if (!HB.engine.jobs.length) {
      toast('还没有执行记录', true);
      return;
    }
    try {
      await writeReport();
    } catch (e) {
      toast('写报告失败：' + (e && e.message ? e.message : e), true);
      return;
    }

    if (settings.saveMode === 'fs') {
      toast(
        '报告已写入「' +
          (HB.saver.dirName || '自定义目录') +
          '」。浏览器不允许扩展直接打开自定义目录，请在文件管理器里查看。',
        true
      );
      return;
    }

    const res = await HB.saver.openFolder();
    if (!res.ok) toast('打不开目录：浏览器没有可用的下载记录', true);
  }

  async function checkUpdate() {
    const button = $('#btnUpdate');
    const status = $('#updateStatus');
    const dialog = $('#updateDialog');
    button.disabled = true;
    $('#updateSteps').hidden = $('#updateZip').hidden = true;
    status.textContent = '正在读取 GitHub 上的版本信息…';
    dialog.showModal();
    try {
      const local = chrome.runtime.getManifest();
      const result = await HB.checkUpdate(local);
      status.textContent = (result.newer ? '发现新版本' : '没有更高版本') +
        '。当前 v' + local.version + '，GitHub v' + result.version + '。';
      $('#updateSteps').hidden = $('#updateZip').hidden = !result.newer;
    } catch (e) {
      status.textContent = '检查失败，请检查网络或稍后重试。' + (e.name === 'TimeoutError' ? '连接超时' : e.message);
    } finally {
      button.disabled = false;
    }
  }

  function wireEvents() {
    $('#btnUpdate').addEventListener('click', checkUpdate);
    chrome.runtime?.onMessage?.addListener((msg, sender, reply) => {
      if (msg?.type !== 'hb-source' || sender.id !== chrome.runtime.id) return;
      chrome.tabs.getCurrent().then((tab) => {
        if (!tab) return reply(null);
        reply({ id: tab.id, windowId: tab.windowId });
        if (!isHitomiUrl(msg.url)) return;
        $('#srcUrl').value = msg.url;
        if (msg.url === state.sourceUrl) return;
        if (HB.engine.running || state.scanning) {
          toast('当前任务仍在进行，新地址已填入，稍后可点「抓取列表」');
          return;
        }
        history.replaceState(null, '', '?src=' + encodeURIComponent(msg.url));
        scan(msg.url);
      });
      return true;
    });

    $('#scanForm').addEventListener('submit', (e) => {
      e.preventDefault();
      scan($('#srcUrl').value);
    });

    $('#filter').addEventListener('input', applyFilter);

    $('#sortSel').addEventListener('change', (e) => {
      state.sort = e.target.value;
      sortItems();
      renderList(state.items);
      applyDoneFlags();
    });

    $('#chkDupOnly').addEventListener('change', (e) => {
      state.dupOnly = e.target.checked;
      applyFilter();
    });

    $('#chkUndoneOnly').addEventListener('change', (e) => {
      state.doneOnly = e.target.checked;
      applyFilter();
    });

    $('#btnDedup').addEventListener('click', keepOnePerGroup);

    // 点「已下载 N 部」重新扫一遍磁盘：文件是刚手动放进去/删掉的也能立刻反映
    $('#doneStat').addEventListener('click', async () => {
      const el = $('#doneStat');
      el.classList.add('busy');
      try {
        await refreshExisting(true);
        applyDoneFlags();
        const hit = state.items.filter((i) => i.downloaded).length;
        updateDiag();
        toast('重新扫描完成，索引中有 ' + state.existingNames.size + ' 个 zip，本列表命中 ' + hit + ' 部');
      } catch (e) {
        toast('扫描失败：' + (e && e.message ? e.message : e), true);
      } finally {
        el.classList.remove('busy');
      }
    });

    $('#chkAll').addEventListener('change', (e) => {
      const on = e.target.checked;
      for (const it of visibleItems()) {
        setChecked(it, on);
      }
      updateStats();
    });

    $('#btnStart').addEventListener('click', startDownload);

    $('#btnStop').addEventListener('click', () => {
      HB.engine.stop();
      toast('正在停止…');

      // 底层 API 没有响应取消请求时，仍需释放队列。
      clearTimeout(state.stopTimer);
      state.stopTimer = setTimeout(() => {
        if (!HB.engine.running) return;
        const n = HB.engine.abandon();
        state.jobEls.clear();
        $('#jobs').textContent = '';
        renderJobs();
        updateRunButtons();
        toast('任务卡住了，已强制结束（放弃 ' + n + ' 部）');
      }, 6000);
    });

    $('#btnRetryFailed').addEventListener('click', retryFailed);
    $('#btnReport').addEventListener('click', openResults);

    $('#setBox').addEventListener('toggle', () => {
      const open = $('#setBox').open;
      if (settings.setOpen === open) return;
      settings.setOpen = open;
      util.storageSet(K_SETTINGS, settings);
    });

    $('#btnClear').addEventListener('click', () => {
      const wasRunning = HB.engine.running;
      const n = wasRunning ? HB.engine.abandon() : HB.engine.clearFinished();

      // 失败记录也在「清空」的范围里 —— 否则重试按钮永远归不了零，
      // 想放弃这几部失败的作品都做不到。
      const hadFailed = state.failed.length;
      state.failed = [];
      if (hadFailed) persistFailed();

      state.jobEls.clear();
      $('#jobs').textContent = '';
      clearTimeout(state.stopTimer);

      renderJobs();
      updateRunButtons();
      toast(
        wasRunning
          ? '已强制结束并清空（放弃 ' + n + ' 部）'
          : hadFailed
            ? '已清空任务列表与 ' + hadFailed + ' 条失败记录'
            : '已清空任务列表'
      );
    });

    /* 保存方式 */
    document.querySelectorAll('#saveMode button').forEach((b) => {
      b.addEventListener('click', () => switchMode(b.dataset.mode));
    });
    $('#btnPickDir').addEventListener('click', () => pickDir());
    $('#btnOpenDir').addEventListener('click', async () => {
      if (settings.saveMode === 'fs') {
        toast('自定义目录无法由浏览器直接打开（安全限制）：可用文件管理器打开「' + (HB.saver.dirName || '所选目录') + '」', true);
        return;
      }
      const res = await HB.saver.openFolder();
      if (!res.ok) toast('打不开目录：浏览器没有可用的下载记录', true);
    });

    const bind = (id, key, isNum, isCheck) => {
      $(id).addEventListener('change', (e) => {
        const input = e.target;
        if (isNum) {
          const value = input.value === '' ? DEFAULT_SETTINGS[key] : Math.trunc(input.valueAsNumber);
          input.value = Math.max(Number(input.min), Math.min(Number(input.max), value));
        }
        settings[key] = isCheck ? input.checked : isNum ? input.valueAsNumber : input.value;
        saveSettings();
        if (key === 'skipDone') applyDoneFlags();
        renderPathText();
      });
    };
    bind('#setFolder', 'folder', false, false);
    bind('#setFormat', 'format', false, false);
    bind('#setConc', 'concurrency', true, false);
    bind('#setRetry', 'retries', true, false);
    bind('#setSub', 'subfolderPerArtist', false, true);
    bind('#setSkipDone', 'skipDone', false, true);

    // 手动粘贴
    $('#btnPaste').addEventListener('click', () => {
      $('#pasteModal').classList.remove('hidden');
      $('#pasteArea').focus();
    });
    $('#btnPasteCancel').addEventListener('click', () => $('#pasteModal').classList.add('hidden'));
    $('#btnPasteOk').addEventListener('click', async () => {
      const lines = $('#pasteArea').value.split(/[\s,;]+/).filter(Boolean);
      const seen = new Set(state.items.map((it) => it.gid));
      let added = 0;
      let overflow = false;
      for (const line of lines) {
        const gid = /^\d+$/.test(line) ? Number(line) : HB.hitomi.classifyUrl(line).gid;
        if (!Number.isSafeInteger(gid) || gid <= 0 || seen.has(gid)) continue;
        if (state.items.length >= LIST_CAP) {
          overflow = true;
          break;
        }
        seen.add(gid);
        state.items.push({ gid, title: '', url: '', artist: '', pages: 0, checked: true, order: state.items.length });
        added++;
      }
      if (!added) {
        toast(overflow ? '列表已满（最多 ' + LIST_CAP + ' 部）' : '没有可添加的作品，请检查地址或重复 ID', true);
        return;
      }
      $('#pasteModal').classList.add('hidden');
      $('#pasteArea').value = '';
      renderList(state.items);
      await refreshExisting(true);
      applyDoneFlags();
      loadMeta(++state.metaToken);
      toast('已添加 ' + added + ' 部' + (overflow ? '，其余超出列表上限' : ''));
    });

    $('#btnReset').addEventListener('click', async () => {
      try {
        await HB.hitomi.resetSession();
        toast('站点缓存已重置');
        updateDiag();
      } catch (e) {
        toast('重置失败：' + e.message, true);
      }
    });

    document.querySelector('.diag').addEventListener('toggle', (e) => {
      if (e.target.open) updateDiag();
    });

    window.addEventListener('beforeunload', (e) => {
      if (HB.engine.running) {
        e.preventDefault();
        e.returnValue = '下载任务还在进行，关闭页面会中断。';
        return e.returnValue;
      }
    });
  }

  function updateDiag() {
    const s = HB.hitomi.sessionInfo();
    const lines = [];
    lines.push('ltn    : ' + (s.ltn || '未初始化'));
    lines.push(
      'gg.b   : ' +
        (s.gg ? s.gg.b : '—') +
        (s.gg && s.gg.cases && s.gg.cases.length ? '（case 表 ' + s.gg.cases.length + ' 条，决定分片）' : '')
    );
    lines.push('CDN    : ' + ((s.tmpl && s.tmpl.host) || '下载首张图时自动选定'));
    lines.push('地址   : avif→a1|a2  webp→w1|w2  原图→1|2，路径 /<b>/<inum>/<hash>.<ext>');
    lines.push('保存   : ' + settings.saveMode + (HB.saver.dirName ? ' (' + HB.saver.dirName + ')' : ''));
    const hit = state.items.filter((i) => i.downloaded).length;
    lines.push(
      '索引   : ' +
        (settings.saveMode === 'fs' ? '自定义目录 + 浏览器下载记录' : '浏览器下载记录') +
        '，不同的 zip 文件名 ' +
        state.existingNames.size +
        ' 个'
    );
    lines.push(
      '识别   : 本列表 ' +
        state.items.length +
        ' 部，命中已下载 ' +
        hit +
        ' 部；历史成功记录 ' +
        Object.keys(state.done).length +
        ' 条'
    );
    const miss = state.items.filter((i) => !i.downloaded).slice(0, 3);
    if (state.items.length && hit < state.items.length) {
      lines.push('未命中示例: ' + miss.map((i) => i.title || '#' + i.gid).join(' | '));
    }
    lines.push('失败   : ' + state.failed.length + ' 条待重试');
    if (state.lastError) lines.push('最近错误: ' + state.lastError);
    $('#diag').textContent = lines.join('\n');
  }

  /* ---------------------------------------------------------------- 启动 */

  /**
   * 图床（gold-usergeneratedcontent.net）强制校验 Referer：不带就一律 404。
   * 规则由后台 SW 安装，这里再确认一次 —— 装不上就当场说清楚，
   * 而不是等整批任务全失败后让用户猜「是不是网络被拦」。
   */
  function ensureRefererRule() {
    try {
      if (!chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return;
      chrome.runtime.sendMessage({ type: 'hb-ensure-referer' }, (res) => {
        if (chrome.runtime.lastError) return;
        if (res && res.ok === false) {
          toast('图片请求的 Referer 规则没装上，图床会返回 404；请到扩展页重新加载本扩展', true);
        }
      });
    } catch (e) {
      /* 预览页没有 chrome.runtime.sendMessage，忽略 */
    }
  }

  async function init() {
    // 版本号放标题旁：排查问题时先确认面板是不是最新构建
    try {
      const mf = chrome.runtime && chrome.runtime.getManifest ? chrome.runtime.getManifest() : null;
      if (mf && mf.version) $('#ver').textContent = 'v' + mf.version;
    } catch (e) {
      /* 非扩展环境（预览页）忽略 */
    }

    await HB.saver.init();
    await loadSettings();
    wireEvents();
    ensureRefererRule();

    HB.engine.onUpdate = (job, eng) => {
      if (job) {
        if (job.status === 'done' || job.status === 'skipped') onJobOk(job);
        else if (job.status === 'error') onJobFail(job);
        scheduleJobRender(job);
        if (['done', 'skipped', 'error', 'canceled'].includes(job.status)) renderJobStats();
        return;
      }
      updateRunButtons();
      if (eng.running) {
        renderJobs();
        return;
      }
      clearTimeout(state.stopTimer);
      const s = eng.stats();
      if (s.waiting) return;
      if (state.resumeMeta) {
        state.resumeMeta = false;
        loadMeta(++state.metaToken);
      }
      if (s.total && !s.canceled && !s.running) {
        writeReport().catch((e) => toast('写报告失败：' + e.message, true));
        toast('全部结束：成功 ' + s.done + ' 部' + (s.skipped ? '，跳过 ' + s.skipped + ' 部' : '') +
          (s.error ? '，失败 ' + s.error + ' 部' : ''));
      }
    };

    /* 面板状态自愈
     * 按钮和队列原来只在事件里被动更新，一旦某条链路抛异常，界面就会停在
     * 「按钮点不动、队列一直空」的假死状态。这里每秒跟引擎对一次账：
     * 1) 按钮可用性始终等于引擎真实状态；
     * 2) running 但没有任何任务在跑（僵尸态）→ 自动作废；
     * 3) 有任务在跑但 2 分钟毫无进展 → 强制结束，别让整队陪等。 */
    setInterval(() => {
      try {
        updateRunButtons();
        const e = HB.engine;
        if (!e.running) {
          staleTicks = 0;
          return;
        }
        if (!e.busy()) {
          if (++staleTicks >= 2) {
            staleTicks = 0;
            e.abandon();
            renderJobs();
            updateRunButtons();
            toast('队列卡住了，已自动结束旧任务，可以重新开始', true);
          }
          return;
        }
        staleTicks = 0;
        if (e._beat && Date.now() - e._beat > 120000) {
          e.abandon();
          renderJobs();
          updateRunButtons();
          toast('任务 2 分钟没有进展，已强制结束，可以重新开始', true);
        }
      } catch (err) {
        /* 自愈逻辑本身不能再抛 */
      }
    }, 1000);

    // 未捕获的异常必须看得见，否则表现就是「点了没反应」
    window.addEventListener('error', (ev) => {
      const m = ev && ev.message ? ev.message : '未知脚本错误';
      toast('脚本异常：' + m, true);
    });
    window.addEventListener('unhandledrejection', (ev) => {
      const r = ev && ev.reason;
      const m = r && r.message ? r.message : r ? String(r) : '';
      if (m) toast('操作异常：' + m, true);
    });

    // 地址来源：?src= 参数 > 当前标签页
    const qs = new URL(location.href).searchParams.get('src');
    let target = qs && isHitomiUrl(qs) ? qs : '';

    if (!target) {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab && tab.url && isHitomiUrl(tab.url)) {
          target = tab.url;
        } else {
          // 面板自己就是当前标签时，退一步找任意一个 Hitomi 标签页
          const all = await chrome.tabs.query({});
          const hit = all.find((t) => t.url && isHitomiUrl(t.url));
          if (hit) target = hit.url;
        }
      } catch (e) {
        /* 忽略 */
      }
    }

    if (target) {
      $('#srcUrl').value = target;
      scan(target);
    }
    updateDiag();
  }

  init();
})();
