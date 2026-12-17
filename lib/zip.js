// 纯 JavaScript 的 ZIP 写入器（store 模式，不压缩），不依赖任何外部库。
// 支持 UTF-8 文件名（general purpose bit 11），每个文件都写入正确的 CRC32。
// 以传统 script 加载（content script），结果挂在 globalThis.XVDZip；Node 测试可用 require 读取。

(function (global) {
  "use strict";

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  const encoder = new TextEncoder();

  function toBytes(data) {
    if (data == null) return new Uint8Array(0);
    if (typeof data === "string") return encoder.encode(data);
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    throw new TypeError("ZIP：不支持的文件内容类型");
  }

  function dosDateTime(date) {
    const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
    const year = Math.max(1980, d.getFullYear());
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const day = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return { time: time & 0xffff, date: day & 0xffff };
  }

  function safeName(name) {
    let n = String(name || "").replace(/\\/g, "/").replace(/^\/+/, "");
    n = n.split("/").filter((part) => part && part !== "." && part !== "..").join("/");
    if (!n) throw new Error("ZIP：文件名不可为空");
    return n;
  }

  /**
   * entries: [{ name: "folder/file.md", data: string | Uint8Array | ArrayBuffer, date?: Date }]
   * 返回 Uint8Array（完整 ZIP 文件）。
   */
  function createZip(entries, options = {}) {
    if (!Array.isArray(entries) || !entries.length) throw new Error("ZIP：没有文件");
    if (entries.length > 0xffff) throw new Error("ZIP：文件数量超过上限");
    const stamp = dosDateTime(options.date);
    const locals = [];
    const centrals = [];
    const seen = new Set();
    let offset = 0;

    for (const entry of entries) {
      const name = safeName(entry && entry.name);
      if (seen.has(name)) throw new Error("ZIP：文件名重复 " + name);
      seen.add(name);
      const nameBytes = encoder.encode(name);
      if (nameBytes.length > 0xffff) throw new Error("ZIP：文件名过长");
      const data = toBytes(entry.data);
      if (data.length > 0xffffffff) throw new Error("ZIP：单一文件超过 4GB");
      const crc = crc32(data);
      const dt = entry.date ? dosDateTime(entry.date) : stamp;

      const local = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true); // version needed
      lv.setUint16(6, 0x0800, true); // UTF-8 文件名
      lv.setUint16(8, 0, true); // store
      lv.setUint16(10, dt.time, true);
      lv.setUint16(12, dt.date, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      local.set(nameBytes, 30);

      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true); // version made by
      cv.setUint16(6, 20, true); // version needed
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dt.time, true);
      cv.setUint16(14, dt.date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true); // extra
      cv.setUint16(32, 0, true); // comment
      cv.setUint16(34, 0, true); // disk
      cv.setUint16(36, 0, true); // internal attrs
      cv.setUint32(38, 0, true); // external attrs
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);

      locals.push(local, data);
      centrals.push(central);
      offset += local.length + data.length;
      if (offset > 0xffffffff) throw new Error("ZIP：总大小超过 4GB");
    }

    const centralSize = centrals.reduce((sum, c) => sum + c.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    const out = new Uint8Array(offset + centralSize + eocd.length);
    let p = 0;
    for (const part of locals) {
      out.set(part, p);
      p += part.length;
    }
    for (const part of centrals) {
      out.set(part, p);
      p += part.length;
    }
    out.set(eocd, p);
    return out;
  }

  const api = { crc32, createZip };
  global.XVDZip = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
