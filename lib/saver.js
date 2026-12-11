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
        if (req) {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        } else {
          tx.oncomplete = () => resolve();
        }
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
  function withTimeout(promise, ms, fallback) {
    return Promise.race([
      promise.catch(() => fallback),
      new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
    ]);
  }

  const idbGet = (k) => withTimeout(idbRun('readonly', (s) => s.get(k)), 2500, null);
  const idbSet = (k, v) => withTimeout(idbRun('readwrite', (s) => s.put(v, k)), 2500, null);
  const idbDel = (k) => withTimeout(idbRun('readwrite', (s) => s.delete(k)), 2500, null);

  /* ------------------------------------------------------------- 权限工具 */

  /**
   * queryPermission / requestPermission 在不同 Chrome 版本里
   * 有回调和 Promise 两种写法，这里统一成 Promise。
   */
  function permState(handle, ask) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (!settled) {
          settled = true;
          resolve(typeof v === 'string' ? v : 'denied');
        }
      };
      const fn = ask ? handle.requestPermission : handle.queryPermission;
      if (typeof fn !== 'function') {
        done('denied');
        return;
      }
      try {
        const ret = fn.call(handle, { mode: 'readwrite' }, done);
        if (ret && typeof ret.then === 'function') ret.then(done, () => done('denied'));
      } catch (e) {
        done('denied');
      }
      // 极端情况下两个回调都不来，别把流程挂死
      setTimeout(() => done(ask ? 'denied' : 'prompt'), 4000);
    });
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
        throw new Error('当前浏览器不支持目录选择，请用 Chrome 86 及以上版本');
      }
      const h = await window.showDirectoryPicker({ id: 'hitomi-out', mode: 'readwrite', startIn: 'downloads' });
      if (!h) throw new Error('没有选择目录');
      const st = await permState(h, false);
      this.handle = h;
      this.dirName = h.name || '所选目录';
      this.perm = st === 'granted' ? st : await permState(h, true);
      await idbSet(KEY_DIR, h);
      this._names = null;
      this.mode = this.perm === 'granted' ? 'fs' : 'downloads';
      return { name: this.dirName, granted: this.perm === 'granted' };
    },

    async forget() {
      this.handle = null;
      this.dirName = '';
      this.perm = 'unknown';
      await idbDel(KEY_DIR);
    },

    /* ------------------------------------------------------------ 写文件 */

    /**
     * @param {string} relPath 相对路径，形如 "Hitomi/作者/标题.zip"
     * @param {Blob}   blob
     * @param {object} opts    { conflictAction, keepForReveal }
     * @returns {{mode:string, path:string, downloadId:number|null}}
     */
    async saveFile(relPath, blob, opts) {
      const path = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
      const segs = path.split('/').filter(Boolean);
      const name = segs.pop();

      if (this.mode === 'fs') {
        await this.ensure();
        let dir = this.handle;
        for (const seg of segs) dir = await dir.getDirectoryHandle(seg, { create: true });
        const fh = await dir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        try {
          await w.write(blob);
        } finally {
          await w.close();
        }
        this._names = null; // 目录内容变了，下次重新列
        return { mode: 'fs', path: path, downloadId: null };
      }

      /* 浏览器下载模式 */
      const url = URL.createObjectURL(blob);
      try {
        const downloadId = await chrome.downloads.download({
          url: url,
          filename: path,
          saveAs: false,
          conflictAction: (opts && opts.conflictAction) || 'uniquify'
        });
        if (downloadId == null) throw new Error('浏览器拒绝了下载请求');
        // blob 要等浏览器真正接手后才能释放
        setTimeout(() => {
          try {
            URL.revokeObjectURL(url);
          } catch (e) {
            /* 忽略 */
          }
        }, 60000);
        if (opts && opts.keepForReveal) this._lastReveal = downloadId;
        return { mode: 'downloads', path: path, downloadId: downloadId };
      } catch (e) {
        try {
          URL.revokeObjectURL(url);
        } catch (e2) {
          /* 忽略 */
        }
        throw e;
      }
    },

    /** 等下载真正落盘（仅 downloads 模式） */
    waitDownload(downloadId) {
      return new Promise((resolve, reject) => {
        let ticks = 0;
        const timer = setInterval(async () => {
          ticks++;
          try {
            const [item] = await chrome.downloads.search({ id: downloadId });
            if (!item) {
              clearInterval(timer);
              reject(new Error('下载任务丢失'));
              return;
            }
            if (item.state === 'complete') {
              clearInterval(timer);
              resolve(item);
            } else if (item.state === 'interrupted') {
              clearInterval(timer);
              reject(new Error('浏览器保存失败：' + (item.error || 'interrupted')));
            }
          } catch (e) {
            /* 瞬时错误忽略 */
          }
          if (ticks > 2400) {
            clearInterval(timer);
            reject(new Error('保存超时'));
          }
        }, 500);
      });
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
          await dir.getFileHandle(name);
          return true;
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
            out.add(name.toLowerCase());
          }
        }
      } catch (e) {
        /* 某个子目录读不了就跳过，不影响整体 */
      }
    },

    /** 已知的所有 zip 文件名（小写），结果缓存 10 秒 */
    async listNames(force) {
      const now = Date.now();
      if (!force && this._names && now - this._namesAt < 10000) return this._names;

      const set = new Set();

      if (this.mode === 'fs' && this.handle) {
        try {
          await this.ensure();
          await this._walk(this.handle, 0, set);
        } catch (e) {
          /* 目录权限没了，退回只看浏览器记录 */
        }
      }

      try {
        const items = await new Promise((resolve) => {
          chrome.downloads.search({ state: 'complete', exists: true, limit: 20000 }, (list) =>
            resolve(list || [])
          );
        });
        for (const it of items) {
          const base = String(it.filename || '')
            .replace(/\\/g, '/')
            .split('/')
            .pop();
          if (base && /\.zip$/i.test(base)) set.add(base.toLowerCase());
        }
      } catch (e) {
        /* 忽略 */
      }

      this._names = set;
      this._namesAt = now;
      return set;
    },

    /* ------------------------------------------------------------ 打开目录 */

    /**
     * 在系统文件管理器里打开保存位置。
     * 优先 show(下载 id)：能精确跳到子目录并选中文件；
     * 退而求其次用 showDefaultFolder()。
     */
    async openFolder() {
      for (const id of [this._lastReveal]) {
        if (!id) continue;
        try {
          const [item] = await chrome.downloads.search({ id: id });
          if (item && item.exists) {
            chrome.downloads.show(id);
            return { ok: true, via: 'show' };
          }
        } catch (e) {
          /* 继续尝试下一种 */
        }
      }
      if (typeof chrome.downloads.showDefaultFolder === 'function') {
        try {
          chrome.downloads.showDefaultFolder();
          return { ok: true, via: 'default' };
        } catch (e) {
          /* 继续 */
        }
      }
      // 最后兜底：随便找一个本扩展下载过的、还存在的文件让浏览器打开它所在目录
      try {
        const items = await new Promise((resolve) => {
          chrome.downloads.search({ state: 'complete', exists: true, limit: 200 }, (l) =>
            resolve(l || [])
          );
        });
        const mine = items.filter((i) => i.byExtensionId).sort((a, b) => b.startTime - a.startTime)[0];
        if (mine) {
          chrome.downloads.show(mine.id);
          return { ok: true, via: 'show-last' };
        }
      } catch (e) {
        /* 忽略 */
      }
      return { ok: false, via: 'none' };
    },

    /** 记录一个可用来定位目录的文件（报告文件等） */
    remember(downloadId) {
      if (downloadId) this._lastReveal = downloadId;
    }
  };

  HB.saver = saver;
})();
