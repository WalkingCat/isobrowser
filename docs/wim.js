/*
 * WIM (Windows Imaging Format) archive reader.
 *
 * Supports single-part, non-pipable, non-solid WIMs with no compression,
 * XPRESS or LZX compression (chunked resources).
 *
 * All `read` callbacks have the signature read(offset, length) -> Promise<Uint8Array>
 * and address the raw WIM file.
 *
 * Public API:
 *   WIM.open(read)                       -> Promise<vol>   (parses header, blob table, XML)
 *   WIM.readTree(read, vol)              -> Promise<images> [{ index, name, description, totalBytes, root }]
 *   WIM.readBlob(read, vol, reshdr, start, end) -> Promise<Uint8Array>
 *   WIM.readFile(read, vol, node)        -> Promise<Uint8Array>
 *
 * Directory nodes: { name, isDir, size, date, reshdr, children, depth }
 */
(function (global) {
  'use strict';

  const TWO32 = 4294967296;

  const FLAG_COMPRESSION = 0x2;
  const FLAG_SPANNED = 0x8;
  const FLAG_COMPRESS_XPRESS = 0x20000;
  const FLAG_COMPRESS_LZX = 0x40000;
  const FLAG_COMPRESS_LZMS = 0x80000;
  const FLAG_COMPRESS_XPRESS_2 = 0x200000;

  const RESHDR_FLAG_METADATA = 0x02;
  const RESHDR_FLAG_COMPRESSED = 0x04;

  const ATTR_DIRECTORY = 0x10;
  const ATTR_REPARSE_POINT = 0x400;
  const ATTR_ENCRYPTED = 0x4000;

  const DENTRY_FIXED_SIZE = 102;
  const EXTRA_STREAM_FIXED_SIZE = 38;

  const EMPTY = new Uint8Array(0);

  function u16(b, o) { return b[o] | (b[o + 1] << 8); }
  function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
  function u64(b, o) { return u32(b, o) + u32(b, o + 4) * TWO32; }
  function putLe32(b, o, v) {
    b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff;
  }
  function align8(x) { return Math.ceil(x / 8) * 8; }
  function corrupt(msg) { return new Error('Corrupted WIM: ' + msg); }

  function hexOfRange(b, o, n) {
    let s = '';
    for (let i = 0; i < n; i++) {
      const v = b[o + i];
      s += (v < 16 ? '0' : '') + v.toString(16);
    }
    return s;
  }

  function isZeroRange(b, o, n) {
    for (let i = 0; i < n; i++) if (b[o + i] !== 0) return false;
    return true;
  }

  function decodeUtf16(b, o, nbytes) {
    let s = '';
    const end = o + nbytes;
    for (let i = o; i + 1 < end; i += 2) s += String.fromCharCode(b[i] | (b[i + 1] << 8));
    return s;
  }

  function formatFiletime(ft) {
    if (!ft) return '';
    const d = new Date(ft / 10000 - 11644473600000);
    if (isNaN(d.getTime())) return '';
    const pad = (n) => (n < 10 ? '0' : '') + n;
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + ' ' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
  }

  function readReshdr(b, o) {
    return {
      sizeInWim: u32(b, o) + (u32(b, o + 4) & 0x00ffffff) * TWO32,
      flags: b[o + 7],
      offsetInWim: u64(b, o + 8),
      uncompressedSize: u64(b, o + 16)
    };
  }

  function unescapeXml(s) {
    return s.replace(/&(amp|lt|gt|quot|apos);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[e]);
  }

  function xmlField(body, name) {
    const m = new RegExp('<' + name + '>([\\s\\S]*?)</' + name + '>').exec(body);
    return m ? unescapeXml(m[1]).trim() : '';
  }

  function parseXml(bytes) {
    let off = 0, encoding = 'utf-16le';
    if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) { off = 2; }
    else if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) { off = 3; encoding = 'utf-8'; }
    const text = new TextDecoder(encoding).decode(bytes.subarray(off)).replace(/^\uFEFF/, '');
    const images = [];
    const re = /<IMAGE\b[^>]*\bINDEX="(\d+)"[^>]*>([\s\S]*?)<\/IMAGE>/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      images.push({
        index: parseInt(m[1], 10),
        name: xmlField(m[2], 'NAME'),
        description: xmlField(m[2], 'DESCRIPTION'),
        totalBytes: parseInt(xmlField(m[2], 'TOTALBYTES'), 10) || 0
      });
    }
    images.sort((a, b) => a.index - b.index);
    return images;
  }

  async function readExact(read, offset, length) {
    if (length <= 0) return new Uint8Array(0);
    const first = await read(offset, length);
    if (first && first.length === length) return first;
    const out = new Uint8Array(length);
    let pos = 0;
    if (first && first.length) {
      const n = Math.min(first.length, length);
      out.set(first.subarray(0, n), 0);
      pos = n;
    }
    while (pos < length) {
      const chunk = await read(offset + pos, length - pos);
      if (!chunk || chunk.length === 0) throw corrupt('unexpected end of data');
      const n = Math.min(chunk.length, length - pos);
      out.set(chunk.subarray(0, n), pos);
      pos += n;
    }
    return out;
  }

  // Bitstream matching wimlib's struct bitstream (16-bit little-endian words,
  // MSB-first bit order, no support for pipable streams).
  class Bitstream {
    constructor(buf, pos, end) {
      this.buf = buf;
      this.next = pos;
      this.end = end;
      this.bitbuf = 0;
      this.bitsleft = 0;
    }
    ensureBits(n) {
      if (this.bitsleft >= n) return;
      if (this.end - this.next < 2) { this.bitsleft = 32; return; }
      let v = this.buf[this.next] | (this.buf[this.next + 1] << 8);
      this.bitbuf = (this.bitbuf | (v << (16 - this.bitsleft))) >>> 0;
      this.next += 2;
      this.bitsleft += 16;
      if (n === 17 && this.bitsleft === 16) {
        if (this.end - this.next < 2) { this.bitsleft = 32; return; }
        v = this.buf[this.next] | (this.buf[this.next + 1] << 8);
        this.bitbuf = (this.bitbuf | v) >>> 0;
        this.next += 2;
        this.bitsleft = 32;
      }
    }
    peekBits(n) {
      if (n === 0) return 0;
      return ((this.bitbuf >>> 1) >>> (31 - n)) >>> 0;
    }
    removeBits(n) {
      this.bitbuf = (this.bitbuf << n) >>> 0;
      this.bitsleft -= n;
    }
    popBits(n) {
      const v = this.peekBits(n);
      this.removeBits(n);
      return v;
    }
    readBits(n) {
      this.ensureBits(n);
      return this.popBits(n);
    }
    readByte() {
      if (this.end === this.next) return 0;
      return this.buf[this.next++];
    }
    readU16() {
      if (this.end - this.next < 2) return 0;
      const v = this.buf[this.next] | (this.buf[this.next + 1] << 8);
      this.next += 2;
      return v;
    }
    readU32() {
      if (this.end - this.next < 4) return 0;
      const v = u32(this.buf, this.next);
      this.next += 4;
      return v;
    }
    readBytes(dst, dstOff, count) {
      if (this.end - this.next < count) throw corrupt('truncated compressed stream');
      dst.set(this.buf.subarray(this.next, this.next + count), dstOff);
      this.next += count;
    }
    align() {
      this.bitsleft = 0;
      this.bitbuf = 0;
    }
  }

  const huffScratch = {
    sorted: new Int32Array(1024),
    lenCounts: new Int32Array(32),
    offsets: new Int32Array(32)
  };

  // Port of wimlib's make_huffman_table().
  function makeHuffmanTable(table, numSyms, tableBits, lens, maxLen) {
    const lenCounts = huffScratch.lenCounts;
    const offsets = huffScratch.offsets;
    const sorted = huffScratch.sorted;
    for (let i = 0; i <= maxLen; i++) lenCounts[i] = 0;
    for (let sym = 0; sym < numSyms; sym++) {
      const l = lens[sym];
      if (l > maxLen) return false;
      lenCounts[l]++;
    }
    let remainder = 1;
    for (let len = 1; len <= maxLen; len++) {
      remainder = (remainder << 1) - lenCounts[len];
      if (remainder < 0) return false;
    }
    if (remainder !== 0) {
      if (remainder !== (1 << maxLen)) return false;
      table.fill(0, 0, 1 << tableBits);
      return true;
    }
    offsets[0] = 0;
    for (let len = 0; len < maxLen; len++) offsets[len + 1] = offsets[len] + lenCounts[len];
    for (let sym = 0; sym < numSyms; sym++) sorted[offsets[lens[sym]]++] = sym;
    let symIdx = offsets[0];
    let entryPtr = 0;
    for (let codewordLen = 1; codewordLen <= tableBits; codewordLen++) {
      const stores = 1 << (tableBits - codewordLen);
      const end = symIdx + lenCounts[codewordLen];
      while (symIdx < end) {
        const v = ((sorted[symIdx] << 4) | codewordLen) & 0xffff;
        for (let n = 0; n < stores; n++) table[entryPtr++] = v;
        symIdx++;
      }
    }
    if (symIdx === numSyms) return true;
    let codeword = (entryPtr << 1) >>> 0;
    let subtablePos = 1 << tableBits;
    let subtableBits = tableBits;
    let subtablePrefix = -1;
    let codewordLen = tableBits + 1;
    do {
      while (codewordLen <= maxLen && lenCounts[codewordLen] === 0) {
        codewordLen++;
        codeword = (codeword << 1) >>> 0;
      }
      if (codewordLen > maxLen) return false;
      const prefix = codeword >>> (codewordLen - tableBits);
      if (prefix !== subtablePrefix) {
        subtablePrefix = prefix;
        if (prefix >= (1 << tableBits)) return false;
        subtableBits = codewordLen - tableBits;
        let rem = 1 << subtableBits;
        for (;;) {
          rem -= lenCounts[tableBits + subtableBits];
          if (rem <= 0) break;
          subtableBits++;
          rem <<= 1;
          if (tableBits + subtableBits > maxLen) return false;
        }
        table[prefix] = ((subtablePos << 4) | subtableBits) & 0xffff;
      }
      const entry = ((sorted[symIdx] << 4) | (codewordLen - tableBits)) & 0xffff;
      const n = 1 << (subtableBits - (codewordLen - tableBits));
      if (subtablePos + n > table.length) return false;
      for (let k = 0; k < n; k++) table[subtablePos++] = entry;
      lenCounts[codewordLen]--;
      codeword = (codeword + 1) >>> 0;
    } while (++symIdx < numSyms);
    return true;
  }

  function readHuffsym(bs, table, tableBits, maxLen) {
    bs.ensureBits(maxLen);
    let entry = table[bs.peekBits(tableBits)];
    let symbol = entry >>> 4;
    let length = entry & 0xf;
    if (maxLen > tableBits && entry >= (1 << (tableBits + 4))) {
      bs.removeBits(tableBits);
      entry = table[symbol + bs.peekBits(length)];
      symbol = entry >>> 4;
      length = entry & 0xf;
    }
    bs.removeBits(length);
    return symbol;
  }

  // ---- XPRESS ----

  const XPRESS_TABLEBITS = 11;

  function xpressDecompress(src, srcLen, out) {
    if (srcLen < 256) throw corrupt('XPRESS data too small');
    const lens = new Uint8Array(512);
    for (let i = 0; i < 256; i++) {
      const b = src[i];
      lens[2 * i] = b & 0xf;
      lens[2 * i + 1] = b >> 4;
    }
    const table = new Uint16Array(10240);
    if (!makeHuffmanTable(table, 512, XPRESS_TABLEBITS, lens, 15)) throw corrupt('invalid XPRESS Huffman table');
    const outEnd = out.length;
    let outPos = 0;
    const bs = new Bitstream(src, 256, srcLen);
    while (outPos !== outEnd) {
      const sym = readHuffsym(bs, table, XPRESS_TABLEBITS, 15);
      if (sym < 256) {
        out[outPos++] = sym;
        continue;
      }
      let length = sym & 0xf;
      const log2Offset = (sym >>> 4) & 0xf;
      bs.ensureBits(16);
      const offset = (((1 << log2Offset) >>> 0) | bs.popBits(log2Offset)) >>> 0;
      if (length === 0xf) {
        length += bs.readByte();
        if (length === 0xf + 0xff) length = bs.readU16();
      }
      length += 3;
      if (offset < 1 || offset > outPos || length > outEnd - outPos) throw corrupt('invalid XPRESS match');
      let srcPos = outPos - offset;
      for (let i = 0; i < length; i++) out[outPos++] = out[srcPos++];
    }
  }

  // ---- LZX ----

  const LZX_MAINCODE_TABLEBITS = 11;
  const LZX_LENCODE_TABLEBITS = 9;
  const LZX_PRECODE_TABLEBITS = 6;
  const LZX_ALIGNEDCODE_TABLEBITS = 7;
  const LZX_MAX_MAIN_CODEWORD_LEN = 16;
  const LZX_MAX_LEN_CODEWORD_LEN = 16;
  const LZX_MAX_PRE_CODEWORD_LEN = 15;
  const LZX_MAX_ALIGNED_CODEWORD_LEN = 7;
  const LZX_NUM_CHARS = 256;
  const LZX_NUM_LENS = 249;
  const LZX_PRECODE_NUM_SYMBOLS = 20;
  const LZX_ALIGNEDCODE_NUM_SYMBOLS = 8;
  const LZX_MIN_ALIGNED_OFFSET_SLOT = 8;
  const LZX_OFFSET_SLOT_BASE = new Int32Array([
    -2, -1, 0, 1, 2, 4, 6, 10, 14, 22, 30, 46, 62, 94, 126,
    190, 254, 382, 510, 766, 1022, 1534, 2046, 3070, 4094, 6142,
    8190, 12286, 16382, 24574, 32766, 49150, 65534, 98302, 131070, 196606,
    262142, 393214, 524286, 655358, 786430, 917502, 1048574, 1179646, 1310718, 1441790,
    1572862, 1703934, 1835006, 1966078, 2097150
  ]);
  const LZX_EXTRA_OFFSET_BITS = new Uint8Array([
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6,
    6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14,
    14, 15, 15, 16, 16, 17, 17, 17, 17, 17, 17, 17, 17, 17, 17,
    17, 17, 17, 17, 17
  ]);
  const LZX_WIM_MAGIC_FILESIZE = 12000000;

  function ilog2Ceil(n) { return n <= 1 ? 0 : 32 - Math.clz32(n - 1); }

  function lzxGetWindowOrder(maxBufsize) {
    if (maxBufsize === 0 || maxBufsize > 2097152) return 0;
    return Math.max(ilog2Ceil(maxBufsize), 15);
  }

  function lzxGetNumMainSyms(windowOrder) {
    const maxOffset = (1 << windowOrder) - 3;
    let numOffsetSlots = 30;
    while (maxOffset >= LZX_OFFSET_SLOT_BASE[numOffsetSlots]) numOffsetSlots++;
    return 256 + numOffsetSlots * 8;
  }

  const lzxStates = new Map();

  function getLzxState(windowOrder) {
    let st = lzxStates.get(windowOrder);
    if (st) return st;
    const numMainSyms = lzxGetNumMainSyms(windowOrder);
    const extraMinusAligned = new Int32Array(50);
    for (let i = 0; i < 50; i++) extraMinusAligned[i] = LZX_EXTRA_OFFSET_BITS[i] - (i >= LZX_MIN_ALIGNED_OFFSET_SLOT ? 3 : 0);
    st = {
      windowOrder,
      numMainSyms,
      maincodeLens: new Uint8Array(656 + 64),
      lencodeLens: new Uint8Array(249 + 64),
      alignedcodeLens: new Uint8Array(8),
      precodeLens: new Uint8Array(20),
      mainTable: new Uint16Array(23040),
      lenTable: new Uint16Array(32384),
      precodeTable: new Uint16Array(10304),
      alignedTable: new Uint16Array(128),
      extraMinusAligned
    };
    lzxStates.set(windowOrder, st);
    return st;
  }

  function lzxReadCodewordLens(st, bs, lens, start, numLens) {
    for (let i = 0; i < LZX_PRECODE_NUM_SYMBOLS; i++) st.precodeLens[i] = bs.readBits(4);
    if (!makeHuffmanTable(st.precodeTable, LZX_PRECODE_NUM_SYMBOLS, LZX_PRECODE_TABLEBITS, st.precodeLens, LZX_MAX_PRE_CODEWORD_LEN))
      throw corrupt('invalid LZX precode table');
    let lenPtr = start;
    const lensEnd = start + numLens;
    do {
      let presym = readHuffsym(bs, st.precodeTable, LZX_PRECODE_TABLEBITS, LZX_MAX_PRE_CODEWORD_LEN);
      if (presym < 17) {
        let len = (lens[lenPtr] - presym) & 0xff;
        if ((len << 24 >> 24) < 0) len += 17;
        lens[lenPtr++] = len;
      } else {
        let runLen;
        let len = 0;
        if (presym === 17) {
          runLen = 4 + bs.readBits(4);
        } else if (presym === 18) {
          runLen = 20 + bs.readBits(5);
        } else {
          runLen = 4 + bs.readBits(1);
          presym = readHuffsym(bs, st.precodeTable, LZX_PRECODE_TABLEBITS, LZX_MAX_PRE_CODEWORD_LEN);
          if (presym > 17) throw corrupt('invalid LZX precode symbol');
          len = (lens[lenPtr] - presym) & 0xff;
          if ((len << 24 >> 24) < 0) len += 17;
        }
        if (lenPtr + runLen > lens.length) throw corrupt('invalid LZX lens run');
        do { lens[lenPtr++] = len; } while (--runLen);
      }
    } while (lenPtr < lensEnd);
  }

  function lzxReadBlockHeader(st, bs, recent) {
    bs.ensureBits(4);
    const type = bs.popBits(3);
    let size;
    if (bs.popBits(1)) {
      size = 32768;
    } else {
      size = bs.readBits(16);
      if (st.windowOrder >= 16) size = (size << 8) | bs.readBits(8);
    }
    if (type === 2) {
      for (let i = 0; i < LZX_ALIGNEDCODE_NUM_SYMBOLS; i++) st.alignedcodeLens[i] = bs.readBits(3);
    }
    if (type === 1 || type === 2) {
      lzxReadCodewordLens(st, bs, st.maincodeLens, 0, LZX_NUM_CHARS);
      lzxReadCodewordLens(st, bs, st.maincodeLens, LZX_NUM_CHARS, st.numMainSyms - LZX_NUM_CHARS);
      lzxReadCodewordLens(st, bs, st.lencodeLens, 0, LZX_NUM_LENS);
    } else if (type === 3) {
      bs.ensureBits(1);
      bs.align();
      for (let i = 0; i < 3; i++) {
        recent[i] = bs.readU32();
        if (recent[i] === 0) throw corrupt('invalid LZX recent offset');
      }
    } else {
      throw corrupt('invalid LZX block type');
    }
    return { type, size };
  }

  function lzxDecompressBlock(st, bs, uncompressed, startPos, blockSize, recent, blockType) {
    if (!makeHuffmanTable(st.mainTable, st.numMainSyms, LZX_MAINCODE_TABLEBITS, st.maincodeLens, LZX_MAX_MAIN_CODEWORD_LEN))
      throw corrupt('invalid LZX main table');
    if (!makeHuffmanTable(st.lenTable, LZX_NUM_LENS, LZX_LENCODE_TABLEBITS, st.lencodeLens, LZX_MAX_LEN_CODEWORD_LEN))
      throw corrupt('invalid LZX length table');
    let minAlignedSlot = 50;
    let extraBits = LZX_EXTRA_OFFSET_BITS;
    if (blockType === 2) {
      if (!makeHuffmanTable(st.alignedTable, LZX_ALIGNEDCODE_NUM_SYMBOLS, LZX_ALIGNEDCODE_TABLEBITS, st.alignedcodeLens, LZX_MAX_ALIGNED_CODEWORD_LEN))
        throw corrupt('invalid LZX aligned table');
      minAlignedSlot = LZX_MIN_ALIGNED_OFFSET_SLOT;
      extraBits = st.extraMinusAligned;
    }
    let outPos = startPos;
    const blockEnd = startPos + blockSize;
    do {
      const mainsym = readHuffsym(bs, st.mainTable, LZX_MAINCODE_TABLEBITS, LZX_MAX_MAIN_CODEWORD_LEN);
      if (mainsym < 256) {
        if (outPos >= uncompressed.length) throw corrupt('LZX output overflow');
        uncompressed[outPos++] = mainsym;
        continue;
      }
      let length = mainsym & 7;
      const offsetSlot = (mainsym - 256) >>> 3;
      if (length === 7) length += readHuffsym(bs, st.lenTable, LZX_LENCODE_TABLEBITS, LZX_MAX_LEN_CODEWORD_LEN);
      length += 2;
      let offset;
      if (offsetSlot < 3) {
        offset = recent[offsetSlot];
        recent[offsetSlot] = recent[0];
      } else if (offsetSlot < 50) {
        offset = bs.readBits(extraBits[offsetSlot]);
        if (offsetSlot >= minAlignedSlot) offset = (offset << 3) | readHuffsym(bs, st.alignedTable, LZX_ALIGNEDCODE_TABLEBITS, LZX_MAX_ALIGNED_CODEWORD_LEN);
        offset += LZX_OFFSET_SLOT_BASE[offsetSlot];
        recent[2] = recent[1];
        recent[1] = recent[0];
      } else {
        throw corrupt('invalid LZX offset slot');
      }
      recent[0] = offset;
      if (offset < 1 || offset > outPos || length > blockEnd - outPos) throw corrupt('invalid LZX match');
      let srcPos = outPos - offset;
      for (let i = 0; i < length; i++) uncompressed[outPos++] = uncompressed[srcPos++];
    } while (outPos !== blockEnd);
    return outPos;
  }

  function undoTranslateTarget(data, off, inputPos) {
    const v = u32(data, off);
    if (v < 0x80000000) {
      if (v < LZX_WIM_MAGIC_FILESIZE) putLe32(data, off, (v - inputPos) >>> 0);
    } else {
      const s = v | 0;
      if (s >= -inputPos) putLe32(data, off, (s + LZX_WIM_MAGIC_FILESIZE) >>> 0);
    }
  }

  function lzxPostprocess(data, size) {
    if (size <= 10) return;
    const tail = size - 6;
    const saved = data.slice(tail, size);
    data.fill(0xE8, tail, size);
    let p = 0;
    for (;;) {
      while (p < size && data[p] !== 0xE8) p++;
      if (p >= tail) break;
      undoTranslateTarget(data, p + 1, p);
      p += 5;
    }
    data.set(saved, tail);
  }

  function lzxDecompress(src, srcLen, out, outSize, maxBlockSize) {
    const windowOrder = lzxGetWindowOrder(maxBlockSize);
    if (windowOrder === 0) throw corrupt('invalid LZX window size');
    const st = getLzxState(windowOrder);
    st.maincodeLens.fill(0, 0, st.numMainSyms);
    st.lencodeLens.fill(0, 0, LZX_NUM_LENS);
    const bs = new Bitstream(src, 0, srcLen);
    const recent = new Uint32Array([1, 1, 1]);
    let mayHaveE8 = false;
    let outPos = 0;
    while (outPos !== outSize) {
      const hdr = lzxReadBlockHeader(st, bs, recent);
      if (hdr.size < 1 || hdr.size > outSize - outPos) throw corrupt('invalid LZX block size');
      if (hdr.type !== 3) {
        outPos = lzxDecompressBlock(st, bs, out, outPos, hdr.size, recent, hdr.type);
        if (st.maincodeLens[0xE8] !== 0) mayHaveE8 = true;
      } else {
        bs.readBytes(out, outPos, hdr.size);
        if (hdr.size & 1) bs.readByte();
        mayHaveE8 = true;
        outPos += hdr.size;
      }
    }
    if (mayHaveE8) lzxPostprocess(out, outSize);
  }

  // ---- Resource / blob reading ----

  let chunkCache = new Map();
  let tableCache = new Map();
  let chunkCacheBytes = 0;
  const CHUNK_CACHE_MAX = 32 * 1024 * 1024;
  const TABLE_CACHE_MAX = 64;
  const READ_WINDOW = 8 * 1024 * 1024;

  function cacheKey(vol, reshdr) {
    return vol.guid + ':' + reshdr.offsetInWim + ':' + reshdr.sizeInWim;
  }

  async function readResource(read, vol, reshdr, start, end) {
    if (!reshdr) return new Uint8Array(0);
    const usize = reshdr.uncompressedSize;
    if (start === undefined) start = 0;
    if (end === undefined) end = usize;
    if (start < 0) start = 0;
    if (end > usize) end = usize;
    if (end <= start) return new Uint8Array(0);
    const want = end - start;
    if (!(reshdr.flags & RESHDR_FLAG_COMPRESSED)) {
      return await readExact(read, reshdr.offsetInWim + start, want);
    }
    const chunkSize = vol.chunkSize;
    if (!(chunkSize > 0)) throw corrupt('invalid chunk size');
    const numChunks = Math.ceil(usize / chunkSize);
    const entrySize = usize <= 0xffffffff ? 4 : 8;
    const tableBytes = numChunks > 1 ? entrySize * (numChunks - 1) : 0;
    const dataStart = reshdr.offsetInWim + tableBytes;
    const dataSize = reshdr.sizeInWim - tableBytes;
    if (dataSize < 0) throw corrupt('invalid chunk table');
    const tkey = cacheKey(vol, reshdr) + ':' + tableBytes;
    const firstChunk = Math.floor(start / chunkSize);
    const lastChunk = Math.floor((end - 1) / chunkSize);
    let table = tableCache.get(tkey);
    let dataBuf = null;
    let dataBufStart = 0;
    if (table) {
      tableCache.delete(tkey);
      tableCache.set(tkey, table);
    } else if (tableBytes > 0) {
      // The chunk table is followed directly by the chunk data, so when the
      // read starts at the resource head the table and data come in one request.
      const headLen = firstChunk === 0 ? Math.min(READ_WINDOW, dataSize) : 0;
      const buf = await readExact(read, reshdr.offsetInWim, tableBytes + headLen);
      table = buf.slice(0, tableBytes);
      tableCache.set(tkey, table);
      if (tableCache.size > TABLE_CACHE_MAX) tableCache.delete(tableCache.keys().next().value);
      if (headLen > 0) {
        dataBuf = buf.subarray(tableBytes);
        dataBufStart = 0;
      }
    } else {
      table = EMPTY;
    }
    const getEntry = entrySize === 4 ? (j) => u32(table, j * 4) : (j) => u64(table, j * 8);
    const out = new Uint8Array(want);
    const needEnd = lastChunk === numChunks - 1 ? dataSize : getEntry(lastChunk);
    for (let i = firstChunk; i <= lastChunk; i++) {
      const chunkUsize = i === numChunks - 1 ? usize - i * chunkSize : chunkSize;
      const chunkStart = i === 0 ? 0 : getEntry(i - 1);
      const chunkEnd = i === numChunks - 1 ? dataSize : getEntry(i);
      const csize = chunkEnd - chunkStart;
      if (chunkEnd > dataSize || chunkStart > chunkEnd || csize <= 0 || csize > chunkUsize) throw corrupt('invalid chunk size');
      const ckey = tkey + ':' + i + ':' + chunkStart + ':' + csize;
      let chunk = chunkCache.get(ckey);
      if (chunk) {
        chunkCache.delete(ckey);
        chunkCache.set(ckey, chunk);
      } else {
        if (!dataBuf || chunkStart < dataBufStart || chunkEnd > dataBufStart + dataBuf.length) {
          let winEnd = needEnd;
          if (!(winEnd > chunkStart)) winEnd = dataSize;
          const winLen = Math.min(winEnd - chunkStart, Math.max(READ_WINDOW, csize));
          dataBuf = await readExact(read, dataStart + chunkStart, winLen);
          dataBufStart = chunkStart;
        }
        const raw = dataBuf.subarray(chunkStart - dataBufStart, chunkEnd - dataBufStart);
        if (csize === chunkUsize) {
          chunk = raw.slice();
        } else {
          chunk = new Uint8Array(chunkUsize);
          if (vol.compression === 'lzx') lzxDecompress(raw, csize, chunk, chunkUsize, chunkSize);
          else if (vol.compression === 'xpress') xpressDecompress(raw, csize, chunk);
          else throw new Error('Unsupported WIM compression: ' + vol.compression);
        }
        chunkCache.set(ckey, chunk);
        chunkCacheBytes += chunk.length;
        while (chunkCacheBytes > CHUNK_CACHE_MAX && chunkCache.size > 1) {
          const oldestKey = chunkCache.keys().next().value;
          const oldest = chunkCache.get(oldestKey);
          chunkCache.delete(oldestKey);
          chunkCacheBytes -= oldest.length;
        }
      }
      const cBase = i * chunkSize;
      const from = Math.max(start - cBase, 0);
      const to = Math.min(end - cBase, chunkUsize);
      if (to > from) out.set(chunk.subarray(from, to), cBase + from - start);
    }
    return out;
  }

  // ---- WIM header / blob table / XML ----

  async function open(read) {
    // Keys include the volume GUID, which different WIMs can share.
    chunkCache.clear();
    tableCache.clear();
    chunkCacheBytes = 0;
    const hdr = await readExact(read, 0, 208);
    let sig = '';
    for (let i = 0; i < 8; i++) sig += String.fromCharCode(hdr[i]);
    if (sig === 'WLPWM\0\0\0') throw new Error('Pipable WIM files are not supported');
    if (sig !== 'MSWIM\0\0\0') throw new Error('Not a WIM file');
    const hdrSize = u32(hdr, 0x08);
    if (hdrSize !== 208) throw new Error('Unsupported WIM header size: ' + hdrSize);
    const wimVersion = u32(hdr, 0x0c);
    if (wimVersion === 0xe00) throw new Error('Solid (ESD) WIM files are not supported');
    if (wimVersion !== 0x10d00) throw new Error('Unsupported WIM version: 0x' + wimVersion.toString(16));
    const flags = u32(hdr, 0x10);
    const partNumber = u16(hdr, 0x28);
    const totalParts = u16(hdr, 0x2a);
    if (totalParts === 0 || partNumber === 0 || partNumber > totalParts) throw corrupt('invalid part number');
    if ((flags & FLAG_SPANNED) || totalParts > 1) throw new Error('Split WIM files are not supported');
    const imageCount = u32(hdr, 0x2c);
    if (imageCount < 1) throw corrupt('no images');
    let chunkSize = u32(hdr, 0x14);
    let compression;
    if (flags & FLAG_COMPRESSION) {
      if (flags & FLAG_COMPRESS_LZMS) throw new Error('LZMS-compressed WIM files are not supported');
      if (flags & FLAG_COMPRESS_LZX) compression = 'lzx';
      else if (flags & (FLAG_COMPRESS_XPRESS | FLAG_COMPRESS_XPRESS_2)) compression = 'xpress';
      else throw corrupt('unknown compression flags');
      if (chunkSize === 0) chunkSize = 32768;
      if ((chunkSize & (chunkSize - 1)) !== 0) throw corrupt('invalid chunk size');
      if (compression === 'xpress' && (chunkSize < 4096 || chunkSize > 65536)) throw corrupt('invalid chunk size');
      if (compression === 'lzx' && (chunkSize < 32768 || chunkSize > 2097152)) throw corrupt('invalid chunk size');
    } else {
      compression = 'none';
      chunkSize = 0;
    }
    const vol = {
      guid: hexOfRange(hdr, 0x18, 16),
      wimVersion,
      chunkSize,
      compression,
      partNumber,
      totalParts,
      imageCount,
      flags,
      blobTableReshdr: readReshdr(hdr, 0x30),
      xmlDataReshdr: readReshdr(hdr, 0x48),
      images: [],
      byHash: new Map(),
      metadataReshdrs: []
    };
    const btR = vol.blobTableReshdr;
    const xmlR = vol.xmlDataReshdr;
    let blobBuf, xmlBytes;
    const bothPlain = btR && xmlR && !(btR.flags & RESHDR_FLAG_COMPRESSED) && !(xmlR.flags & RESHDR_FLAG_COMPRESSED);
    if (bothPlain && xmlR.offsetInWim === btR.offsetInWim + btR.sizeInWim && btR.sizeInWim + xmlR.sizeInWim <= READ_WINDOW) {
      const both = await readExact(read, btR.offsetInWim, btR.sizeInWim + xmlR.sizeInWim);
      blobBuf = both.subarray(0, btR.sizeInWim);
      xmlBytes = both.subarray(btR.sizeInWim);
    } else {
      blobBuf = await readResource(read, vol, btR);
      xmlBytes = await readResource(read, vol, xmlR);
    }
    const entryCount = Math.floor(blobBuf.length / 50);
    for (let i = 0; i < entryCount; i++) {
      const o = i * 50;
      const reshdr = readReshdr(blobBuf, o);
      const pn = u16(blobBuf, o + 24);
      const refcnt = u32(blobBuf, o + 26);
      if (refcnt === 0 || reshdr.uncompressedSize === 0 || isZeroRange(blobBuf, o + 30, 20) || pn !== partNumber) continue;
      const hash = hexOfRange(blobBuf, o + 30, 20);
      if (reshdr.flags & RESHDR_FLAG_METADATA) {
        if (vol.metadataReshdrs.length < imageCount) vol.metadataReshdrs.push(reshdr);
      } else if (!vol.byHash.has(hash)) {
        vol.byHash.set(hash, reshdr);
      }
    }
    if (vol.metadataReshdrs.length < imageCount) throw corrupt('missing metadata resource');
    vol.images = parseXml(xmlBytes);
    return vol;
  }

  // ---- Metadata resource (dentry tree) ----

  function parseDentry(buf, off, vol) {
    if (off + 8 > buf.length) throw corrupt('truncated directory entry');
    const rawLength = u64(buf, off);
    const length = align8(rawLength);
    if (length <= 8) return null;
    if (rawLength < DENTRY_FIXED_SIZE || off + length > buf.length || off + DENTRY_FIXED_SIZE > buf.length) throw corrupt('invalid directory entry length');
    const nameNbytes = u16(buf, off + 0x64);
    const shortNameNbytes = u16(buf, off + 0x62);
    if (nameNbytes & 1 || shortNameNbytes & 1) throw corrupt('invalid directory entry name length');
    const calculatedSize = DENTRY_FIXED_SIZE + (nameNbytes ? nameNbytes + 2 : 0) + (shortNameNbytes ? shortNameNbytes + 2 : 0);
    if (length < calculatedSize) throw corrupt('directory entry too small for names');
    const name = nameNbytes ? decodeUtf16(buf, off + 0x66, nameNbytes) : '';
    const attrs = u32(buf, off + 0x08);
    const isDir = (attrs & ATTR_DIRECTORY) !== 0;
    const subdirOffset = u64(buf, off + 0x10);
    const lastWriteTime = u64(buf, off + 0x38);

    // Streams: streams[0] is the unnamed main stream (hash at 0x40); extra
    // entries follow the (aligned) dentry body and are part of the sibling stride.
    const mainHash = buf.subarray(off + 0x40, off + 0x54);
    const numExtra = u16(buf, off + 0x60);
    const streams = [{ hash: mainHash, named: false }];
    let p = off + length;
    for (let i = 0; i < numExtra; i++) {
      if (buf.length - p < EXTRA_STREAM_FIXED_SIZE) throw corrupt('truncated extra stream entry');
      const entryLength = align8(u64(buf, p));
      const entryNameNbytes = u16(buf, p + 0x24);
      if (entryLength < EXTRA_STREAM_FIXED_SIZE || entryLength > buf.length - p) throw corrupt('invalid extra stream length');
      if (entryNameNbytes & 1) throw corrupt('invalid extra stream name length');
      if (entryNameNbytes && EXTRA_STREAM_FIXED_SIZE + entryNameNbytes > entryLength) throw corrupt('extra stream name too long');
      streams.push({ hash: buf.subarray(p + 0x10, p + 0x24), named: entryNameNbytes !== 0 });
      p += entryLength;
    }
    const totalLength = p - off;

    let contentHash = null;
    if (attrs & ATTR_ENCRYPTED) {
      for (let i = 0; i < streams.length; i++) {
        const s = streams[i];
        if (!s.named && !isZeroRange(s.hash, 0, 20)) { contentHash = s.hash; break; }
      }
    } else {
      const hasReparse = (attrs & ATTR_REPARSE_POINT) !== 0;
      let foundReparse = false;
      let foundData = false;
      for (let i = 0; i < streams.length; i++) {
        const s = streams[i];
        if (s.named) continue;
        if (i === 0 && isZeroRange(s.hash, 0, 20)) continue;
        if (hasReparse && !foundReparse) { foundReparse = true; continue; }
        if (!foundData) { foundData = true; contentHash = s.hash; }
      }
      if (!foundReparse && !foundData) contentHash = streams[0].hash;
    }

    let size = 0;
    let reshdr = null;
    if (isDir) {
      size = 0;
    } else if (contentHash && !isZeroRange(contentHash, 0, 20)) {
      const hash = hexOfRange(contentHash, 0, 20);
      reshdr = vol.byHash.get(hash) || null;
      if (reshdr) size = reshdr.uncompressedSize;
    }
    return {
      name,
      isDir,
      subdirOffset,
      date: formatFiletime(lastWriteTime),
      size,
      reshdr,
      totalLength
    };
  }

  function parseMetadata(buf, vol) {
    let secLen = align8(u32(buf, 0));
    if (secLen === 0) secLen = 8;
    if (secLen > buf.length) throw corrupt('invalid security data length');
    const root = parseDentry(buf, secLen, vol);
    if (!root || !root.isDir) throw corrupt('invalid root directory entry');
    const rootNode = { name: '', isDir: true, size: 0, date: root.date, reshdr: null, children: [] };
    if (root.subdirOffset !== 0) {
      const stack = [{ offset: root.subdirOffset, dir: rootNode, depth: 0 }];
      while (stack.length) {
        const cur = stack.pop();
        if (cur.depth >= 16384) throw corrupt('directory tree too deep');
        const seen = new Set();
        let off = cur.offset;
        for (;;) {
          if (off + 8 > buf.length) throw corrupt('directory entry out of bounds');
          const d = parseDentry(buf, off, vol);
          if (!d) break;
          off += d.totalLength;
          if (!d.name || d.name === '.' || d.name === '..' || d.name.indexOf('\u0000') !== -1) continue;
          const key = d.name.toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          const node = { name: d.name, isDir: d.isDir, size: d.size, date: d.date, reshdr: d.reshdr, children: [] };
          cur.dir.children.push(node);
          if (d.isDir && d.subdirOffset !== 0) stack.push({ offset: d.subdirOffset, dir: node, depth: cur.depth + 1 });
        }
      }
    }
    return rootNode;
  }

  async function readTree(read, vol) {
    const images = [];
    for (let idx = 0; idx < vol.metadataReshdrs.length; idx++) {
      const buf = await readResource(read, vol, vol.metadataReshdrs[idx]);
      const root = parseMetadata(buf, vol);
      const info = vol.images[idx] || { index: idx + 1, name: '', description: '', totalBytes: 0 };
      images.push({
        index: info.index,
        name: info.name,
        description: info.description,
        totalBytes: info.totalBytes,
        root
      });
    }
    return images;
  }

  async function readBlob(read, vol, reshdr, start, end) {
    return await readResource(read, vol, reshdr, start, end);
  }

  async function readFile(read, vol, node) {
    if (!node || !node.reshdr || !node.size) return new Uint8Array(0);
    return await readResource(read, vol, node.reshdr, 0, node.size);
  }

  global.WIM = { open, readTree, readBlob, readFile };
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : window));
