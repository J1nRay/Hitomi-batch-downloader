/*
 * 下载引擎：队列调度 → 每部作品并发拉图 → 打包 ZIP → 交给保存层落盘
 * 同一时间只处理一部作品（避免把带宽和内存打满），作品内部按并发数拉图。
 */
(function () {
  'use strict';

  const HB = (window.HB = window.HB || {});
  const util = HB.util;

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
    _controller: null,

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
          forceDownload: !!it.forceDownload,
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
        } else if (j.status === 'meta' || j.status === 'download' || j.status === 'pack' || j.status === 'save') {
          j.canceled = true;
        }
      }
      this._controller?.abort();
      this._emit(null);
    },

    /** 队列里还有真正在跑的任务吗（卡住时用来判断是僵尸状态还是真忙） */
    busy() {
      return this.jobs.some(
        (j) => j.status === 'meta' || j.status === 'download' || j.status === 'pack' || j.status === 'save'
      );
    },

    /** 使晚到的异步结果失效，立即释放队列供下一批使用。 */
    abandon() {
      this._token++;
      this.stopFlag = true;
      this._controller?.abort();
      this._controller = null;

      let n = 0;
      for (const j of this.jobs) {
        const active = j.status !== 'done' && j.status !== 'error' && j.status !== 'skipped';
        if (!active) continue;
        j.abandoned = true;
        j.status = 'canceled';
        j.error = '已放弃';
        n++;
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
            this._controller = new AbortController();
            await this._run(job, this._controller);
          } catch (e) {
            if (token !== this._token) return;
            job.status = job.canceled || job.abandoned ? 'canceled' : 'error';
            job.error = job.abandoned ? '已放弃' : job.canceled ? '已取消' : e && e.message ? e.message : String(e);
          }
          if (token !== this._token) return;
          this._controller = null;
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
      const parts = util.folderParts(s.folder);
      if (s.subfolderPerArtist && artist) parts.push(util.sanitize(artist, 40));
      parts.push(util.sanitize(title, 110) + '.zip');
      return parts.join('/');
    },

    async _run(job, controller) {
      const { signal } = controller;
      const s = this.settings;
      const saver = HB.saver;

      /* 1. 取作品信息 */
      job.status = 'meta';
      this._emit(job);
      const info = await HB.hitomi.getGallery(job.gid, false, signal);
      signal.throwIfAborted();
      if (info.title) job.title = info.title;
      if (info.artists && info.artists[0] && info.artists[0].artist) {
        job.artist = info.artists[0].artist;
      }
      const files = info.files;
      job.total = files.length;

      const filename = this.targetPath(job.title, job.artist);
      job.zipName = filename;

      /* 1.5 已经下过就直接跳过，别白跑一遍流量 */
      if (s.skipExisting && !job.forceDownload && saver) {
        try {
          const exists = await saver.exists(filename);
          signal.throwIfAborted();
          if (exists) {
            job.status = 'skipped';
            job.note = '文件已存在';
            return;
          }
        } catch (e) {
          signal.throwIfAborted();
          // 查不到记录时，保存层仍会为同名文件另取文件名。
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
            const bytes = await HB.hitomi.fetchImage(f.hash, fmts, { retries: s.retries, signal });
            signal.throwIfAborted();
            const ext = bytes.ext || fmts[0].ext;
            const name = String(i + 1).padStart(width, '0') + '.' + ext;
            zip.add(name, bytes, i);
            job.done += 1;
            job.bytes += bytes.byteLength;
            this._emit(job);
          } catch (e) {
            if (signal.aborted) return;
            const idx = String(i + 1).padStart(width, '0');
            const label = f && f.name ? '（' + f.name + '）' : '';
            const err = new Error('第 ' + idx + ' 页' + label + ' ' + ((e && e.message) || e));
            err.cause = e;
            failErr = err;
            controller.abort();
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

      const res = await saver.saveFile(filename, blob, { conflictAction: 'uniquify', controller });
      signal.throwIfAborted();
      job.saveMode = res.mode;
      job.downloadId = res.downloadId ?? null;
      job.status = 'done';
      job.savedPath = res.path;
    },

    stats() {
      const out = { total: this.jobs.length, waiting: 0, running: 0, done: 0, error: 0, skipped: 0, canceled: 0 };
      for (const j of this.jobs) {
        if (j.status === 'waiting') out.waiting++;
        else if (j.status === 'done') out.done++;
        else if (j.status === 'error') out.error++;
        else if (j.status === 'skipped') out.skipped++;
        else if (j.status === 'canceled') out.canceled++;
        else out.running++;
      }
      return out;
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
