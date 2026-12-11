/*
 * 下载引擎：队列调度 → 每部作品并发拉图 → 打包 ZIP → 交给保存层落盘
 * 同一时间只处理一部作品（避免把带宽和内存打满），作品内部按并发数拉图。
 */
(function () {
  'use strict';

  const HB = (window.HB = window.HB || {});
  const util = HB.util;

  /** 单个文件落盘的上限（毫秒）。超了就判失败，别让整个队列挂在这一部上 */
  const SAVE_TIMEOUT = 90000;

  function withTimeout(promise, ms, message) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(new Error(message));
      }, ms);
      promise.then(
        (v) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(v);
        },
        (e) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(e);
        }
      );
    });
  }

  const engine = {
    jobs: [],
    running: false,
    stopFlag: false,
    onUpdate: null,
    settings: {
      concurrency: 6,
      folder: 'Hitomi',
      retries: 3,
      format: 'auto',
      subfolderPerArtist: true,
      skipExisting: true
    },

    _seq: 0,

    /** 最近一次有进度的时间戳。面板用它判断队列是不是「活着但不动」 */
    _beat: 0,

    /**
     * 轮次标记。每次 start() / abandon() 都会 +1，旧的那条 _loop 收尾时
     * 发现对不上就不再动 running —— 否则一个卡死的旧循环会把面板永久锁住。
     */
    _token: 0,

    enqueue(items, extra) {
      const created = [];
      for (const it of items) {
        const job = {
          id: ++this._seq,
          gid: it.gid,
          title: it.title || '#' + it.gid,
          artist: it.artist || (extra && extra.artist) || '',
          status: 'waiting',
          total: it.pages || 0,
          done: 0,
          bytes: 0,
          error: '',
          note: '',
          canceled: false,
          abandoned: false,
          downloadId: null,
          zipName: '',
          saveMode: '',
          retried: 0
        };
        this.jobs.push(job);
        created.push(job);
      }
      this._emit(null);
      return created;
    },

    start() {
      if (this.running) return false;
      this.running = true;
      this.stopFlag = false;
      this._beat = Date.now();
      const token = ++this._token;
      this._loop(token);
      return true;
    },

    stop() {
      this.stopFlag = true;
      for (const j of this.jobs) {
        if (j.status === 'waiting') {
          j.status = 'canceled';
          j.error = '未开始';
        } else if (j.status === 'meta' || j.status === 'download') {
          j.canceled = true;
        }
      }
      this._emit(null);
    },

    /** 队列里还有真正在跑的任务吗（卡住时用来判断是僵尸状态还是真忙） */
    busy() {
      return this.jobs.some(
        (j) => j.status === 'meta' || j.status === 'download' || j.status === 'pack' || j.status === 'save'
      );
    },

    /**
     * 强制结束：放弃当前所有任务，把 running 复位，队列清空。
     *
     * 常规的 stop() 只是「不再取下一个」，如果当前这部作品卡在一个永远
     * 不 resolve 的 await 上（例如浏览器弹了保存框没人点、目标文件被别的
     * 程序占着），循环就再也走不出来 —— running 一直是 true，面板彻底锁死，
     * 连「开始下载」都点不动。abandon() 直接把这一轮作废：旧循环收尾时
     * 发现 token 变了就不会再碰 running，队列也能立刻重建。
     */
    abandon() {
      this._token++;
      this.stopFlag = true;

      let n = 0;
      for (const j of this.jobs) {
        const active = j.status !== 'done' && j.status !== 'error' && j.status !== 'skipped';
        if (!active) continue;
        j.abandoned = true;
        j.status = 'canceled';
        j.error = '已放弃';
        n++;
        if (j.downloadId) {
          try {
            chrome.downloads.cancel(j.downloadId);
          } catch (e) {
            /* 取消失败不影响解锁 */
          }
        }
      }

      this.jobs = [];
      this.running = false;
      this._beat = 0;
      this._emit(null);
      return n;
    },

    /* ------------------------------------------------------------ 失败重试 */

    /** 把失败的 job 重置成排队状态。返回重置的数量 */
    retryFailed() {
      let n = 0;
      for (const j of this.jobs) {
        if (j.status !== 'error') continue;
        this._reset(j);
        n++;
      }
      if (n) this.start();
      return n;
    },

    retryJob(id) {
      const job = this.jobs.find((j) => j.id === id);
      if (!job || job.status !== 'error') return false;
      this._reset(job);
      this.start();
      return true;
    },

    _reset(job) {
      job.status = 'waiting';
      job.done = 0;
      job.bytes = 0;
      job.error = '';
      job.note = '';
      job.canceled = false;
      job.abandoned = false;
      job.downloadId = null;
      job.retried = (job.retried || 0) + 1;
      this._emit(job);
    },

    async _loop(token) {
      try {
        while (!this.stopFlag && token === this._token) {
          const job = this.jobs.find((j) => j.status === 'waiting');
          if (!job) break;
          try {
            await this._run(job);
          } catch (e) {
            job.status = job.canceled || job.abandoned ? 'canceled' : 'error';
            job.error = job.abandoned ? '已放弃' : job.canceled ? '已取消' : e && e.message ? e.message : String(e);
          }
          this._emit(job);
        }
      } finally {
        // 无论是正常结束、抛异常还是被 abandon 作废，都要把锁放掉；
        // 但只有「当前这一轮」才有资格改 running。
        if (token === this._token) {
          this.running = false;
          this._emit(null);
        }
      }
    },

    _emit(job) {
      if (job) this._beat = Date.now();
      if (typeof this.onUpdate === 'function') {
        try {
          this.onUpdate(job, this);
        } catch (e) {
          /* UI 异常不影响下载 */
        }
      }
    },

    /** 目标文件名（相对保存根目录） */
    targetPath(title, artist) {
      const s = this.settings;
      const parts = [];
      const folder = String(s.folder || '')
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .trim();
      if (folder) {
        for (const seg of folder.split('/')) {
          const c = seg.trim();
          if (c) parts.push(util.sanitize(c, 60));
        }
      }
      if (s.subfolderPerArtist && artist) parts.push(util.sanitize(artist, 40));
      parts.push(util.sanitize(title, 110) + '.zip');
      return parts.join('/');
    },

    async _run(job) {
      const s = this.settings;
      const saver = HB.saver;

      /* 1. 取作品信息 */
      job.status = 'meta';
      this._emit(job);
      const info = await HB.hitomi.getGallery(job.gid);
      if (info.title) job.title = info.title;
      if (info.artists && info.artists[0] && info.artists[0].artist) {
        job.artist = info.artists[0].artist;
      }
      const files = (info.files || []).filter((f) => f && f.hash);
      if (!files.length) throw new Error('这部作品没有图片');
      job.total = files.length;

      const filename = this.targetPath(job.title, job.artist);
      job.zipName = filename;

      /* 1.5 已经下过就直接跳过，别白跑一遍流量 */
      if (s.skipExisting && saver) {
        try {
          if (await saver.exists(filename)) {
            job.status = 'skipped';
            job.note = '文件已存在';
            this._emit(job);
            return;
          }
        } catch (e) {
          /* 判断不了就照常下载 */
        }
      }

      // 格式逐页判断：haswebp/hasavif 是逐文件标记，混合格式的作品（含动图、
      // 个别页转换失败）不能套用同一个扩展名，否则那一页的地址必然 404。
      const width = Math.max(3, String(files.length).length);
      const zip = new HB.ZipWriter();

      /* 2. 并发拉图并直接写进 zip */
      job.status = 'download';
      job.done = 0;
      job.bytes = 0;
      this._emit(job);

      let cursor = 0;
      let failErr = null;
      const workerCount = Math.max(1, Math.min(s.concurrency, files.length));

      const worker = async () => {
        for (;;) {
          if (job.canceled || job.abandoned || failErr) return;
          const i = cursor++;
          if (i >= files.length) return;
          const f = files[i];
          try {
            const fmts = HB.hitomi.formatsFor(info, i, s.format);
            // fetchImage 返回 Uint8Array，命中格式挂在 .ext 上
            const bytes = await HB.hitomi.fetchImage(f.hash, fmts, { retries: s.retries });
            const ext = bytes.ext || fmts[0].ext;
            const name = String(i + 1).padStart(width, '0') + '.' + ext;
            zip.add(name, bytes);
            job.done += 1;
            job.bytes += bytes.byteLength;
            this._emit(job);
          } catch (e) {
            const idx = String(i + 1).padStart(width, '0');
            const label = f && f.name ? '（' + f.name + '）' : '';
            const err = new Error('第 ' + idx + ' 页' + label + ' ' + ((e && e.message) || e));
            err.cause = e;
            failErr = err;
            return;
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, worker));

      if (job.abandoned) throw new Error('已放弃');
      if (job.canceled) throw new Error('已取消');
      if (failErr) throw new Error('图片下载失败：' + (failErr.message || failErr));

      /* 3. 打包 */
      job.status = 'pack';
      this._emit(job);
      const blob = zip.finish();

      /* 4. 落盘 */
      if (job.abandoned) throw new Error('已放弃');
      job.status = 'save';
      this._emit(job);

      if (!saver) throw new Error('保存模块未加载');

      // 这一步是最容易「无响应」的地方：浏览器弹了保存框没人点、目标文件被
      // 别的程序独占、或者自定义目录的权限失效，Promise 可能一直不返回。
      // 卡住会让整个队列停在这一部上，所以给它一个上限。
      const res = await withTimeout(
        saver.saveFile(filename, blob, { conflictAction: 'uniquify' }),
        SAVE_TIMEOUT,
        '保存超时：' +
          Math.round(SAVE_TIMEOUT / 1000) +
          ' 秒内没写成功。多半是浏览器弹了「保存位置」对话框没人点，或目标文件被其它程序占用；' +
          '换「自定义目录」保存方式可以彻底避开。'
      );
      job.saveMode = res.mode;
      job.downloadId = res.downloadId || null;

      if (res.mode === 'downloads' && res.downloadId) {
        await withTimeout(
          saver.waitDownload(res.downloadId),
          SAVE_TIMEOUT,
          '浏览器没在 ' +
            Math.round(SAVE_TIMEOUT / 1000) +
            ' 秒内把这个文件写完，可能被暂停或取消了。'
        );
      }

      if (job.abandoned) throw new Error('已放弃');

      job.status = 'done';
      job.savedPath = res.path;
      this._emit(job);
    },

    stats() {
      const out = { total: this.jobs.length, waiting: 0, running: 0, done: 0, error: 0, skipped: 0 };
      for (const j of this.jobs) {
        if (j.status === 'waiting') out.waiting++;
        else if (j.status === 'done') out.done++;
        else if (j.status === 'error') out.error++;
        else if (j.status === 'skipped') out.skipped++;
        else if (j.status !== 'canceled') out.running++;
      }
      return out;
    },

    /** 已经结束（成功/失败/跳过）的数量 */
    settled() {
      const s = this.stats();
      return s.done + s.error + s.skipped;
    },

    /** 当前失败的 job（用于重试） */
    failedJobs() {
      return this.jobs.filter((j) => j.status === 'error');
    },

    clearFinished() {
      this.jobs = this.jobs.filter(
        (j) =>
          j.status === 'waiting' ||
          j.status === 'meta' ||
          j.status === 'download' ||
          j.status === 'pack' ||
          j.status === 'save'
      );
      this._emit(null);
    }
  };

  HB.engine = engine;
})();
