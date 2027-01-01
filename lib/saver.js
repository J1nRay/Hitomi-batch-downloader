/*
 * 保存层：把 zip / 报告写到磁盘。
 *
 * 两种模式：
 *   downloads —— 走 chrome.downloads，路径相对浏览器下载目录。
 *               问题：Chrome 有一个长期未修的 bug——用户在设置里打开
 *               「每次询问保存位置」后，saveAs:false 会被忽略，每部作品
 *               都弹一次保存框，批量下载根本没法用。
 *   fs        —— File System Access 直写。用户选一次目录并授权，之后
 *                完全静默；路径任意（含其它盘符）；而且能直接列目录，
 *                正好用来识别「已经下载过的 zip」。
 *
 * 目录句柄存在 IndexedDB 里，重开面板仍然有效。
 */
(function () {
  'use strict';

  const HB = (window.HB = window.HB || {});
  const util = HB.util;

  const DB_NAME = 'hb-fs';
  const DB_STORE = 'kv';
  const KEY_DIR = 'dir';

  /* -------------------------------------------------------------- IndexedDB */

  function openDB() {
    return new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, 1);
      } catch (e) {
        reject(e);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
    });
  }

  async function idbRun(mode, fn) {
    const db = await openDB();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(DB_STORE, mode);
        const req = fn(tx.objectStore(DB_STORE));
        tx.onabort = () => reject(tx.error || new Error('事务中止'));
        tx.oncomplete = () => resolve(req.result);
      });
    } finally {
      try {
        db.close();
      } catch (e) {
        /* 忽略 */
      }
    }
  }

  /**
   * IndexedDB 在某些环境下会既不 resolve 也不 reject（存储被策略禁用、
   * 或者页面处于受限状态）。加个上限，别让一个拿不到的句柄把整个面板卡死。
   */
  async function withTimeout(promise, ms, fallback) {
    let timer;
    try {
      return await Promise.race([
        promise.catch(() => fallback),
        new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); })
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const idbGet = (k) => withTimeout(idbRun('readonly', (s) => s.get(k)), 2500, null);
  const idbSet = (k, v) => withTimeout(idbRun('readwrite', (s) => s.put(v, k)), 2500, null);
  const idbDel = (k) => withTimeout(idbRun('readwrite', (s) => s.delete(k)), 2500, null);

  /* ------------------------------------------------------------- 权限工具 */

  async function permState(handle, ask) {
    const fn = ask ? 'requestPermission' : 'queryPermission';
    try {
      const request = handle[fn]({ mode: 'readwrite' });
      return await withTimeout(request, ask ? 60000 : 4000, ask ? 'denied' : 'prompt');
    } catch {
      return 'denied';
    }
  }

  // getFileHandle(create: true) 会直接返回同名文件，再写入就会覆盖原件。
  async function uniqueName(dir, name, signal) {
    const stem = name.replace(/\.[^.]+$/, '');
    const ext = name.slice(stem.length);
    for (let n = 0; ; n++) {
      signal.throwIfAborted();
      const candidate = n ? stem + ' (' + n + ')' + ext : name;
      try {
        await dir.getFileHandle(candidate);
      } catch (e) {
        if (e.name === 'NotFoundError') return candidate;
        if (e.name !== 'TypeMismatchError') throw e;
      }
    }
  }

  /* ------------------------------------------------------------------- 主体 */

  const saver = {
    mode: 'downloads', // 'downloads' | 'fs'
    handle: null,
    dirName: '',
    perm: 'unknown',

    _names: null, // Set<小写文件名>：磁盘上已有的 zip
    _namesAt: 0,
    _lastReveal: 0, // 最近一次通过 downloads 写入的文件 id，用于「打开目录」

    async init() {
      const h = await idbGet(KEY_DIR);
      if (h && h.kind === 'directory') {
        this.handle = h;
        this.dirName = h.name || '';
        this.perm = await permState(h, false);
        if (this.perm === 'granted') this.mode = 'fs';
      }
      return this.mode;
    },

    /** 目录是否可用（握在手里且有写权限） */
    async ready() {
      if (!this.handle) return false;
      const st = await permState(this.handle, false);
      this.perm = st;
      return st === 'granted';
    },

    /** 需要用户手势时调用；返回是否授权成功 */
    async ensure() {
      if (!this.handle) throw new Error('还没有选择保存目录');
      if (await this.ready()) return true;
      const st = await permState(this.handle, true);
      this.perm = st;
      if (st !== 'granted') throw new Error('目录未授权（需要你点一下「允许」）');
      return true;
    },

    supportsFS() {
      return typeof window.showDirectoryPicker === 'function';
    },

    /** 弹目录选择器，成功后持久化句柄 */
    async pick() {
      if (!this.supportsFS()) {
        throw new Error('当前浏览器不支持目录选择，请用 Chrome 110 及以上版本');
      }
      const h = await window.showDirectoryPicker({ id: 'hitomi-out', mode: 'readwrite', startIn: 'downloads' });
      if (!h) throw new Error('没有选择目录');
      let st = await permState(h, false);
      if (st !== 'granted') st = await permState(h, true);
      if (st !== 'granted') return { granted: false };
      this.handle = h;
      this.dirName = h.name || '所选目录';
      this.perm = st;
      await idbSet(KEY_DIR, h);
      this._names = null;
      this.mode = 'fs';
      return { name: this.dirName, granted: true };
    },

    async forget() {
      this.handle = null;
      this.dirName = '';
      this.perm = 'unknown';
      this.mode = 'downloads';
      this._names = null;
      await idbDel(KEY_DIR);
    },

    /* ------------------------------------------------------------ 写文件 */

    /** 统一等待实际落盘，超时或清空队列时也要停止后台写入。 */
    async saveFile(relPath, blob, opts = {}) {
      const controller = opts.controller || new AbortController();
      const { signal } = controller;
      signal.throwIfAborted();
      const timer = setTimeout(() => controller.abort(new Error('保存超时（90 秒），请检查保存对话框或目录权限')), 90000);
      let cancel;
      try {
        const canceled = new Promise((_, reject) => {
          cancel = () => reject(signal.reason);
          signal.addEventListener('abort', cancel, { once: true });
        });
        return await Promise.race([this._save(relPath, blob, opts, signal), canceled]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
      }
    },

    async _save(relPath, blob, opts, signal) {
      const segs = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean);
      if (!segs.length || segs.some((s) => s === '.' || s === '..')) throw new Error('无效的保存路径');
      const path = segs.join('/');
      if (this.mode === 'fs') {
        const name = segs.pop();
        let dir = this.handle;
        await this.ensure();
        for (const seg of segs) {
          signal.throwIfAborted();
          dir = await dir.getDirectoryHandle(seg, { create: true });
        }
        const file = opts.conflictAction === 'overwrite' ? name : await uniqueName(dir, name, signal);
        signal.throwIfAborted();
        const fh = await dir.getFileHandle(file, { create: true });
        signal.throwIfAborted();
        const w = await fh.createWritable();
        try {
          signal.throwIfAborted();
          await w.write(blob);
          signal.throwIfAborted();
          await w.close();
        } catch (e) {
          try { await w.abort(); } catch { /* 保留原始写入错误 */ }
          throw e;
        }
        this._names = null;
        return { mode: 'fs', path: [...segs, file].join('/'), downloadId: null };
      }

      const url = URL.createObjectURL(blob);
      const release = () => URL.revokeObjectURL(url);
      signal.addEventListener('abort', release, { once: true });
      let downloadId;
      try {
        downloadId = await chrome.downloads.download({
          url, filename: path, saveAs: false, conflictAction: opts.conflictAction || 'uniquify'
        });
        if (downloadId == null) throw new Error('浏览器拒绝了下载请求');
        const item = await this.waitDownload(downloadId, signal);
        const actual = item.filename?.split(/[\\/]/).pop() || segs.at(-1);
        if (/\.zip$/i.test(actual)) this._names?.add(actual.toLowerCase());
        if (opts.keepForReveal) this._lastReveal = downloadId;
        segs[segs.length - 1] = actual;
        return { mode: 'downloads', path: segs.join('/'), downloadId };
      } catch (e) {
        if (signal.aborted && downloadId != null) {
          try { await chrome.downloads.cancel(downloadId); } catch { /* 任务可能已结束 */ }
        }
        throw e;
      } finally {
        signal.removeEventListener('abort', release);
        if (!signal.aborted) release();
      }
    },

    async waitDownload(downloadId, signal) {
      for (;;) {
        signal.throwIfAborted();
        let items;
        try {
          items = await chrome.downloads.search({ id: downloadId });
        } catch {
          // 临时查询错误交给保存超时兜底。
        }
        if (items) {
          const [item] = items;
          if (!item) throw new Error('下载任务丢失');
          if (item.state === 'complete') return item;
          if (item.state === 'interrupted') throw new Error('浏览器保存失败：' + (item.error || 'interrupted'));
        }
        await util.sleep(500, signal);
      }
    },

    /** 文件是否已经存在（下载前用来跳过） */
    async exists(relPath) {
      const path = String(relPath).replace(/\\/g, '/');
      if (this.mode === 'fs' && this.handle) {
        try {
          await this.ensure();
          const segs = path.split('/').filter(Boolean);
          const name = segs.pop();
          let dir = this.handle;
          for (const seg of segs) dir = await dir.getDirectoryHandle(seg);
          const fh = await dir.getFileHandle(name);
          return (await fh.getFile()).size > 0;
        } catch (e) {
          return false;
        }
      }
      const names = await this.listNames();
      const base = path.split('/').pop().toLowerCase();
      return names.has(base);
    },

    /* -------------------------------------------------------- 列举已有文件 */

    async _walk(dir, depth, out) {
      try {
        for await (const [name, h] of dir.entries()) {
          if (h.kind === 'directory') {
            if (depth < 3) await this._walk(h, depth + 1, out);
          } else if (/\.zip$/i.test(name)) {
            // 创建文件后取消写入可能留下空文件，不能当成下载成功。
            try {
              if ((await h.getFile()).size > 0) out.add(name.toLowerCase());
            } catch { /* 文件可能已被移动 */ }
          }
        }
      } catch (e) {
        /* 某个子目录读不了就跳过，不影响整体 */
      }
    },

    /** 已知的所有 zip 文件名（小写），结果缓存 10 秒 */
    async listNames(force) {
      const now = Date.now();
      const root = this.mode === 'fs' ? this.handle : null;
      if (!force && this._names && this._namesRoot === root && now - this._namesAt < 10000) return this._names;

      const set = new Set();

      if (this.mode === 'fs' && this.handle) {
        try {
          await this.ensure();
          await this._walk(root, 0, set);
        } catch (e) {
          /* 目录权限没了，退回只看浏览器记录 */
        }
      }

      try {
        const items = await chrome.downloads.search({
          state: 'complete', exists: true, filenameRegex: '\\.[zZ][iI][pP]$', limit: 20000
        });
        for (const it of items) {
          const base = String(it.filename || '')
            .replace(/\\/g, '/')
            .split('/')
            .pop();
          if (base && it.fileSize !== 0 && /\.zip$/i.test(base)) set.add(base.toLowerCase());
        }
      } catch (e) {
        /* 忽略 */
      }

      if (root === (this.mode === 'fs' ? this.handle : null)) {
        this._names = set;
        this._namesRoot = root;
        this._namesAt = now;
      }
      return set;
    },

    /* ------------------------------------------------------------ 打开目录 */

    /**
     * 在系统文件管理器里打开保存位置。
     * 优先 show(下载 id)：能精确跳到子目录并选中文件；
     * 退而求其次用 showDefaultFolder()。
     */
    async openFolder() {
      const id = this._lastReveal;
      if (id) {
        try {
          const [item] = await chrome.downloads.search({ id });
          if (item && item.exists) {
            await chrome.downloads.show(id);
            return { ok: true, via: 'show' };
          }
        } catch { /* 退回默认目录 */ }
      }
      if (typeof chrome.downloads.showDefaultFolder === 'function') {
        try {
          chrome.downloads.showDefaultFolder();
          return { ok: true, via: 'default' };
        } catch (e) {
          /* 继续 */
        }
      }
      return { ok: false, via: 'none' };
    }
  };

  HB.saver = saver;
})();
