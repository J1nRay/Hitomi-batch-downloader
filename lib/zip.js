/*
 * 极简 ZIP 写入器（仅 store 模式 / 不压缩）。
 *
 * 为什么自己写而不用 JSZip：
 *   - 漫画图片是 JPEG/WebP/PNG，本身已经压缩过，deflate 基本没有收益（通常 <1%）
 *   - 不引入第三方依赖，扩展完全离线可用，也便于过审
 *
 * 内存策略：add() 之后立刻把 Uint8Array 转成 Blob 存进 parts，
 * 由浏览器管理（大文件会落到磁盘），只有最后 new Blob(parts) 时做引用拼接，
 * 所以内存占用只和「同时下载的图片数」有关，不随整本体积增长。
 */
(function () {
  'use strict';

  const HB = (window.HB = window.HB || {});

  const CRC_TABLE = (function () {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(u8) {
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  const MAX32 = 0xffffffff;

  function ZipWriter() {
    this.parts = [];
    this.entries = [];
    this.offset = 0;
    this.now = new Date();
  }

  ZipWriter.prototype.add = function (name, u8) {
    const nameBytes = new TextEncoder().encode(name);
    const crc = crc32(u8);
    const size = u8.length;

    if (this.offset + 30 + nameBytes.length + size > MAX32) {
      throw new Error('ZIP 超过 4GB 上限，请改用更小的批次');
    }

    const d = this.now;
    const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
    const dosDate = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);

    const lh = new Uint8Array(30);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 0x0800, true); // bit 11: 文件名为 UTF-8
    dv.setUint16(8, 0, true); // 0 = store
    dv.setUint16(10, dosTime, true);
    dv.setUint16(12, dosDate, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, size, true);
    dv.setUint32(22, size, true);
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, 0, true);

    this.parts.push(lh, nameBytes, new Blob([u8]));
    this.entries.push({
      nameBytes: nameBytes,
      crc: crc,
      size: size,
      offset: this.offset,
      dosTime: dosTime,
      dosDate: dosDate
    });
    this.offset += 30 + nameBytes.length + size;
    return this;
  };

  ZipWriter.prototype.finish = function () {
    const cdStart = this.offset;
    let cdSize = 0;

    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      const cd = new Uint8Array(46);
      const dv = new DataView(cd.buffer);
      dv.setUint32(0, 0x02014b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 20, true);
      dv.setUint16(8, 0x0800, true);
      dv.setUint16(10, 0, true);
      dv.setUint16(12, e.dosTime, true);
      dv.setUint16(14, e.dosDate, true);
      dv.setUint32(16, e.crc, true);
      dv.setUint32(20, e.size, true);
      dv.setUint32(24, e.size, true);
      dv.setUint16(28, e.nameBytes.length, true);
      dv.setUint32(42, e.offset, true);
      this.parts.push(cd, e.nameBytes);
      cdSize += 46 + e.nameBytes.length;
    }

    const eocd = new Uint8Array(22);
    const dv = new DataView(eocd.buffer);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(8, this.entries.length, true);
    dv.setUint16(10, this.entries.length, true);
    dv.setUint32(12, cdSize, true);
    dv.setUint32(16, cdStart, true);
    this.parts.push(eocd);

    return new Blob(this.parts, { type: 'application/zip' });
  };

  ZipWriter.prototype.size = function () {
    return this.offset + this.entries.length * 60;
  };

  HB.ZipWriter = ZipWriter;
  HB.crc32 = crc32;
})();
