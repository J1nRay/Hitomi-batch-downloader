/*
 * 极简 ZIP 写入器（仅 store 模式 / 不压缩）。
 *
 * 为什么自己写而不用 JSZip：
 *   - 漫画图片是 JPEG/WebP/PNG，本身已经压缩过，deflate 基本没有收益（通常 <1%）
 *   - 不引入第三方依赖，扩展完全离线可用，也便于过审
 *
 * 图片转为 Blob 交给浏览器管理，最终拼接时无需把整本重新读入 JS 数组。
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
    this.entries = [];
    this.offset = 0;
    this.cdSize = 0;
    this.now = new Date();
  }

  ZipWriter.prototype.add = function (name, u8, index = this.entries.length) {
    const nameBytes = new TextEncoder().encode(name);
    const size = u8.length;
    if (nameBytes.length > 0xffff || !Number.isInteger(index) || index < 0 || index >= 0xffff) {
      throw new Error('ZIP 文件名或文件数量超出 ZIP32 上限');
    }
    if (this.entries[index]) throw new Error('ZIP 页码重复');
    if (this.size() + 30 + 46 + 2 * nameBytes.length + size > MAX32) {
      throw new Error('单部作品超过 ZIP32 的 4 GiB 上限，请尝试体积更小的图片格式');
    }
    const crc = crc32(u8);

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

    // 请求可能乱序返回，文件内容和中央目录都按原页码写入。
    this.entries[index] = { data: new Blob([lh, nameBytes, u8]), nameBytes, crc, size, dosTime, dosDate };
    this.offset += 30 + nameBytes.length + size;
    this.cdSize += 46 + nameBytes.length;
    return this;
  };

  ZipWriter.prototype.finish = function () {
    const cdStart = this.offset;
    const parts = [];
    const directory = [];
    let offset = 0;
    for (const e of this.entries) {
      if (!e) throw new Error('ZIP 存在缺页，已停止打包');
      parts.push(e.data);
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
      dv.setUint32(42, offset, true);
      offset += e.data.size;
      directory.push(cd, e.nameBytes);
    }

    const eocd = new Uint8Array(22);
    const dv = new DataView(eocd.buffer);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(8, this.entries.length, true);
    dv.setUint16(10, this.entries.length, true);
    dv.setUint32(12, this.cdSize, true);
    dv.setUint32(16, cdStart, true);
    return new Blob([...parts, ...directory, eocd], { type: 'application/zip' });
  };

  ZipWriter.prototype.size = function () {
    return this.offset + this.cdSize + 22;
  };

  HB.ZipWriter = ZipWriter;
  HB.crc32 = crc32;
})();
