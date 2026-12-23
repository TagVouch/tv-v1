import { buildTagPayload } from './payload.js';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------- Code 128B (pure JS, ISO/IEC 15417) ----------

const CODE128_PATTERNS = [
  '212222','222122','222221','121223','121322','131222','122213','122312','132212','221213',
  '221312','231212','112232','122132','122231','113222','123122','123221','223211','221132',
  '221231','213212','223112','312131','311222','321122','321221','312212','322112','322211',
  '212123','212321','232121','111323','131123','131321','112313','132113','132311','211313',
  '231113','231311','112133','112331','132131','113123','113321','133121','313121','211331',
  '231131','213113','213311','213131','311123','311321','331121','312113','312311','332111',
  '314111','221411','431111','111224','111422','121124','121421','141122','141221','112214',
  '112412','122114','122411','142112','142211','241211','221114','413111','241112','134111',
  '111242','121142','121241','114212','124112','124211','411212','421112','421211','212141',
  '214121','412121','111143','111341','131141','114113','114311','411113','411311','113141',
  '114131','311141','411131','211412','211214','211232','2331112'
];

export function encodeCode128B(text) {
  const input = String(text ?? '');
  if (!input) return '';
  const codes = [104]; // Start Code B
  let checksum = 104;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    if (ch < 32 || ch > 126) {
      throw new Error(`Code 128B only supports printable ASCII characters (found char code ${ch}).`);
    }
    const val = ch - 32;
    codes.push(val);
    checksum += val * (i + 1);
  }
  codes.push(checksum % 103);
  codes.push(106); // Stop
  return codes.map((c) => CODE128_PATTERNS[c]).join('');
}

export function renderCode128Svg(text, { height = 44, quietZone = 8, showText = true } = {}) {
  const safeText = String(text ?? '').trim();
  if (!safeText) return '';
  let pattern;
  try {
    pattern = encodeCode128B(safeText);
  } catch {
    return '';
  }
  let totalModules = quietZone * 2;
  for (let i = 0; i < pattern.length; i += 1) totalModules += Number(pattern[i]);
  const barH = Math.max(16, Number(height) || 44);
  const textH = showText ? 14 : 0;
  const viewH = barH + textH;
  const rects = [];
  let x = quietZone;
  for (let i = 0; i < pattern.length; i += 1) {
    const w = Number(pattern[i]);
    if (i % 2 === 0) rects.push(`<rect x="${x}" y="0" width="${w}" height="${barH}"/>`);
    x += w;
  }
  const label = showText
    ? `<text x="${totalModules / 2}" y="${barH + 11}" text-anchor="middle" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="10" fill="#111827">${escapeHtml(safeText)}</text>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalModules} ${viewH}" shape-rendering="crispEdges" role="img" aria-label="Barcode ${escapeHtml(safeText)}"><rect width="${totalModules}" height="${viewH}" fill="#ffffff"/><g fill="#111827">${rects.join('')}</g>${label}</svg>`;
}

// ---------- QR Code (pure JS, ISO/IEC 18004 Byte Mode, V1–V10, ECC M) ----------

// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const QR_M_SPECS = [
  null,
  [26, 10, 1, 16, 0, 0],     // V1: max 14 bytes
  [44, 16, 1, 28, 0, 0],     // V2: max 26 bytes
  [70, 26, 1, 44, 0, 0],     // V3: max 42 bytes
  [100, 18, 2, 32, 0, 0],    // V4: max 62 bytes
  [134, 24, 2, 43, 0, 0],    // V5: max 84 bytes
  [172, 16, 4, 27, 0, 0],    // V6: max 106 bytes
  [196, 18, 4, 31, 0, 0],    // V7: max 122 bytes
  [242, 22, 2, 38, 2, 39],   // V8: max 152 bytes
  [292, 22, 3, 36, 2, 37],   // V9: max 180 bytes
  [346, 26, 4, 43, 1, 44],   // V10: max 213 bytes
];

const QR_ALIGN_CENTERS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

function chooseQrVersion(byteLen) {
  for (let v = 1; v <= 10; v += 1) {
    const [, , g1b, g1d, g2b, g2d] = QR_M_SPECS[v];
    const totalData = g1b * g1d + g2b * g2d;
    const countBits = v <= 9 ? 8 : 16;
    const headerBits = 4 + countBits;
    if (headerBits + byteLen * 8 <= totalData * 8) return v;
  }
  throw new Error(`QR payload is too long (${byteLen} bytes, max 213 bytes for ECC M V10).`);
}

function buildDataCodewords(bytes, version) {
  const [, , g1b, g1d, g2b, g2d] = QR_M_SPECS[version];
  const totalData = g1b * g1d + g2b * g2d;
  const bits = [];
  const pushBits = (value, len) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) pushBits(bytes[i], 8);
  const capacityBits = totalData * 8;
  const term = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < term; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const codewords = new Uint8Array(totalData);
  for (let i = 0; i < bits.length / 8; i += 1) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i * 8 + j];
    codewords[i] = byte;
  }
  const padBytes = [0xec, 0x11];
  let idx = bits.length / 8;
  let padIdx = 0;
  while (idx < totalData) {
    codewords[idx] = padBytes[padIdx];
    idx += 1;
    padIdx ^= 1;
  }
  return codewords;
}

function interleaveCodewords(data, version) {
  const [, ecPerBlock, g1b, g1d, g2b, g2d] = QR_M_SPECS[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let i = 0; i < g1b; i += 1) {
    const block = data.slice(offset, offset + g1d);
    offset += g1d;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, ecPerBlock));
  }
  for (let i = 0; i < g2b; i += 1) {
    const block = data.slice(offset, offset + g2d);
    offset += g2d;
    dataBlocks.push(block);
    ecBlocks.push(rsComputeEcc(block, ecPerBlock));
  }
  const maxData = Math.max(g1d, g2d);
  const out = [];
  for (let i = 0; i < maxData; i += 1) {
    for (const block of dataBlocks) if (i < block.length) out.push(block[i]);
  }
  for (let i = 0; i < ecPerBlock; i += 1) {
    for (const block of ecBlocks) out.push(block[i]);
  }
  return out;
}

function bchFormatInfo(mask) {
  // ECC Level M = 00
  const data = (0b00 << 3) | (mask & 7);
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 10);
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function bchVersionInfo(version) {
  let rem = version << 12;
  const poly = 0b1111100100101;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) rem ^= poly << (i - 12);
  }
  return (version << 12) | rem;
}

function createQrGrid(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const set = (r, c, dark, isFunc = true) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    if (isFunc) reserved[r][c] = 1;
  };

  const placeFinder = (tr, tc) => {
    for (let r = -1; r <= 7; r += 1) {
      for (let c = -1; c <= 7; c += 1) {
        const rr = tr + r;
        const cc = tc + c;
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const onBorder = r === 0 || r === 6 || c === 0 || c === 6;
        const inCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        set(rr, cc, inOuter && (onBorder || inCenter), true);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Alignment patterns
  const centers = QR_ALIGN_CENTERS[version] || [];
  for (const r0 of centers) {
    for (const c0 of centers) {
      if (reserved[r0][c0]) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          set(r0 + dr, c0 + dc, dist !== 1, true);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    if (!reserved[6][i]) set(6, i, dark, true);
    if (!reserved[i][6]) set(i, 6, dark, true);
  }

  // Dark module
  set(size - 8, 8, true, true);

  // Reserve format info strips
  for (let i = 0; i < 9; i += 1) {
    if (!reserved[8][i]) reserved[8][i] = 1;
    if (!reserved[i][8]) reserved[i][8] = 1;
  }
  for (let i = 0; i < 8; i += 1) {
    reserved[8][size - 1 - i] = 1;
    reserved[size - 1 - i][8] = 1;
  }

  // Version info for V7+
  if (version >= 7) {
    const vInfo = bchVersionInfo(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = Boolean((vInfo >>> i) & 1);
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      set(r, c, bit, true);
      set(c, r, bit, true);
    }
  }

  return { size, modules, reserved };
}

function placeDataBits(grid, codewords) {
  const { size, modules, reserved } = grid;
  const bits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i -= 1) bits.push((cw >>> i) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? (size - 1 - step) : step;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (!reserved[r][c]) {
          modules[r][c] = bitIdx < bits.length ? bits[bitIdx] : 0;
          bitIdx += 1;
        }
      }
    }
    upward = !upward;
  }
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function applyFormatInfo(modules, size, mask) {
  const bits = bchFormatInfo(mask);
  const bit = (i) => (bits >>> i) & 1;
  // Top-left vertical & horizontal (copy 1: bit 0 at (0,8) .. bit 14 at (8,0))
  for (let i = 0; i <= 5; i += 1) modules[i][8] = bit(i);
  modules[7][8] = bit(6);
  modules[8][8] = bit(7);
  modules[8][7] = bit(8);
  for (let i = 9; i < 15; i += 1) modules[8][14 - i] = bit(i);
  // Bottom-left vertical & top-right horizontal
  for (let i = 0; i < 8; i += 1) modules[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i += 1) modules[size - 15 + i][8] = bit(i);
  modules[size - 8][8] = 1;
}

function scoreQrPenalty(modules, size) {
  let penalty = 0;
  // Rule 1: consecutive same-color runs
  const scanRun = (get) => {
    for (let i = 0; i < size; i += 1) {
      let runColor = get(i, 0);
      let runLen = 1;
      for (let j = 1; j < size; j += 1) {
        const cur = get(i, j);
        if (cur === runColor) {
          runLen += 1;
        } else {
          if (runLen >= 5) penalty += 3 + (runLen - 5);
          runColor = cur;
          runLen = 1;
        }
      }
      if (runLen >= 5) penalty += 3 + (runLen - 5);
    }
  };
  scanRun((r, c) => modules[r][c]);
  scanRun((c, r) => modules[r][c]);

  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r][c];
      if (modules[r][c + 1] === v && modules[r + 1][c] === v && modules[r + 1][c + 1] === v) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like patterns
  const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const matchSeq = (get, i) => {
    for (let j = 0; j <= size - 11; j += 1) {
      let m1 = true;
      let m2 = true;
      for (let k = 0; k < 11; k += 1) {
        const v = get(i, j + k);
        if (v !== p1[k]) m1 = false;
        if (v !== p2[k]) m2 = false;
        if (!m1 && !m2) break;
      }
      if (m1 || m2) penalty += 40;
    }
  };
  for (let i = 0; i < size; i += 1) {
    matchSeq((r, c) => modules[r][c], i);
    matchSeq((c, r) => modules[r][c], i);
  }

  // Rule 4: dark ratio
  let dark = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) if (modules[r][c]) dark += 1;
  }
  const pct = (dark * 100) / (size * size);
  const prev5 = Math.floor(Math.abs(pct - 50) / 5);
  penalty += prev5 * 10;
  return penalty;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const version = chooseQrVersion(bytes.length);
  const data = buildDataCodewords(bytes, version);
  const interleaved = interleaveCodewords(data, version);
  const baseGrid = createQrGrid(version);
  placeDataBits(baseGrid, interleaved);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseGrid.modules.map((row) => row.slice());
    for (let r = 0; r < baseGrid.size; r += 1) {
      for (let c = 0; c < baseGrid.size; c += 1) {
        if (!baseGrid.reserved[r][c] && maskBit(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    applyFormatInfo(candidate, baseGrid.size, mask);
    const score = scoreQrPenalty(candidate, baseGrid.size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return { version, size: baseGrid.size, mask: bestMask, modules: bestModules };
}

export function renderQrSvg(text, { margin = 2, sizePx = 120, label = '' } = {}) {
  const content = String(text ?? '');
  if (!content) return '';
  const qr = encodeQrMatrix(content);
  const quiet = Math.max(0, Number(margin) || 2);
  const dim = qr.size + quiet * 2;
  const rects = [];
  for (let r = 0; r < qr.size; r += 1) {
    for (let c = 0; c < qr.size; c += 1) {
      if (qr.modules[r][c]) {
        rects.push(`<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1"/>`);
      }
    }
  }
  const aria = label || `QR code ${content}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges" role="img" aria-label="${escapeHtml(aria)}"><rect width="${dim}" height="${dim}" fill="#ffffff"/><g fill="#111827">${rects.join('')}</g></svg>`;
}

// ---------- Label sheets ----------

export const LABEL_PRESETS = {
  'avery-5160': {
    id: 'avery-5160',
    label: 'Avery 5160 (30/sheet, 2.625" × 1")',
    cols: 3,
    rows: 10,
    pageWidth: '8.5in',
    pageHeight: '11in',
    labelWidth: '2.625in',
    labelHeight: '1in',
    marginTop: '0.5in',
    marginLeft: '0.1875in',
    colGap: '0.125in',
    rowGap: '0in',
    qrSize: 64,
    barcodeHeight: 34,
    compact: true
  },
  'medium-18': {
    id: 'medium-18',
    label: 'Medium Labels (18/sheet, 2.5" × 1.5")',
    cols: 3,
    rows: 6,
    pageWidth: '8.5in',
    pageHeight: '11in',
    labelWidth: '2.5in',
    labelHeight: '1.5in',
    marginTop: '0.5in',
    marginLeft: '0.35in',
    colGap: '0.15in',
    rowGap: '0.15in',
    qrSize: 80,
    barcodeHeight: 38,
    compact: false
  },
  'large-10': {
    id: 'large-10',
    label: 'Large Labels (10/sheet, 4" × 2")',
    cols: 2,
    rows: 5,
    pageWidth: '8.5in',
    pageHeight: '11in',
    labelWidth: '4in',
    labelHeight: '2in',
    marginTop: '0.5in',
    marginLeft: '0.18in',
    colGap: '0.14in',
    rowGap: '0in',
    qrSize: 106,
    barcodeHeight: 46,
    compact: false
  },
  'thermal-1': {
    id: 'thermal-1',
    label: 'Thermal Single (4" × 2" roll)',
    cols: 1,
    rows: 1,
    pageWidth: '4in',
    pageHeight: '2in',
    labelWidth: '3.8in',
    labelHeight: '1.8in',
    marginTop: '0.1in',
    marginLeft: '0.1in',
    colGap: '0in',
    rowGap: '0in',
    qrSize: 104,
    barcodeHeight: 46,
    compact: false
  },
  custom: {
    id: 'custom',
    label: 'Custom Thermal / Label Size',
    cols: 1,
    rows: 1,
    pageWidth: '2.25in',
    pageHeight: '1.25in',
    labelWidth: '2.15in',
    labelHeight: '1.15in',
    marginTop: '0.05in',
    marginLeft: '0.05in',
    colGap: '0in',
    rowGap: '0in',
    qrSize: 72,
    barcodeHeight: 34,
    compact: true
  }
};

export function buildDeepLinkUrl(asset, appPublicUrl = '') {
  const serial = String(asset?.serial_number || '').trim();
  if (!serial) return '';
  let base = String(appPublicUrl || '').trim().replace(/\/+$/, '');
  if (!base && typeof window !== 'undefined' && window.location) {
    base = `${window.location.origin}${window.location.pathname}`.replace(/\/+$/, '');
  }
  if (!base) base = 'https://tagvouch.app';
  return `${base}/#/scan/${encodeURIComponent(serial)}`;
}

function resolvePreset(presetId, customSpec) {
  const base = LABEL_PRESETS[presetId] || LABEL_PRESETS['medium-18'];
  if (base.id !== 'custom') return base;
  const unit = customSpec?.unit === 'mm' ? 'mm' : 'in';
  const minDim = unit === 'mm' ? 15 : 0.5;
  const maxDim = unit === 'mm' ? 300 : 12;
  const clamp = (val, fallback) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(minDim, Math.min(maxDim, Math.round(n * 100) / 100));
  };
  const w = clamp(customSpec?.width, unit === 'mm' ? 57 : 2.25);
  const h = clamp(customSpec?.height, unit === 'mm' ? 32 : 1.25);
  const pad = unit === 'mm' ? 1.5 : 0.05;
  const innerW = Math.max(minDim * 0.6, Math.round((w - pad * 2) * 100) / 100);
  const innerH = Math.max(minDim * 0.6, Math.round((h - pad * 2) * 100) / 100);
  const hIn = unit === 'mm' ? h / 25.4 : h;
  const qrSize = Math.max(40, Math.min(128, Math.round(hIn * 58)));
  const barcodeHeight = Math.max(20, Math.min(54, Math.round(hIn * 24)));
  return {
    ...base,
    pageWidth: `${w}${unit}`,
    pageHeight: `${h}${unit}`,
    labelWidth: `${innerW}${unit}`,
    labelHeight: `${innerH}${unit}`,
    marginTop: `${pad}${unit}`,
    marginLeft: `${pad}${unit}`,
    qrSize,
    barcodeHeight,
    compact: hIn <= 1.35
  };
}

function labelPayloadText(asset, payloadMode, appPublicUrl = '') {
  if (payloadMode === 'url') {
    const link = buildDeepLinkUrl(asset, appPublicUrl);
    if (link && new TextEncoder().encode(link).length <= 213) return link;
  }
  if (payloadMode === 'json') {
    try {
      const json = buildTagPayload(asset, 'json');
      if (json && new TextEncoder().encode(json).length <= 213) return json;
    } catch { /* fall back to serial */ }
  }
  return String(asset?.serial_number || '').trim();
}

export function renderLabelCardHtml(asset, {
  presetId = 'medium-18',
  codeStyle = 'both',
  payloadMode = 'serial',
  appName = 'TagVouch',
  appPublicUrl = '',
  customSpec = null
} = {}) {
  const preset = resolvePreset(presetId, customSpec);
  const showAppName = customSpec?.showAppName !== false;
  const showCategory = customSpec?.showCategory !== false;
  const showLocation = customSpec?.showLocation !== false;
  const serial = String(asset?.serial_number || '').trim();
  const title = [asset?.brand, asset?.model].filter(Boolean).join(' ') || serial || 'Untitled Asset';
  const metaParts = [];
  if (showCategory && asset?.category) metaParts.push(asset.category);
  if (showLocation && asset?.location) metaParts.push(asset.location);
  const meta = metaParts.join(' • ');
  const qrPayload = labelPayloadText(asset, payloadMode, appPublicUrl);
  const showQr = codeStyle === 'qr' || codeStyle === 'both';
  const showBarcode = codeStyle === 'barcode' || codeStyle === 'both';
  let qrSvg = '';
  if (showQr && qrPayload) {
    try {
      qrSvg = renderQrSvg(qrPayload, { margin: 1, sizePx: preset.qrSize, label: `QR ${serial}` });
    } catch {
      qrSvg = '';
    }
  }
  const barcodeSvg = showBarcode && serial
    ? renderCode128Svg(serial, { height: preset.barcodeHeight, quietZone: 6, showText: codeStyle === 'barcode' })
    : '';
  const classes = `tv-label-card tv-label-${escapeHtml(preset.id)}${preset.compact ? ' is-compact' : ''} style-${escapeHtml(codeStyle)}`;
  return `
    <div class="${classes}">
      ${showQr && qrSvg ? `<div class="tv-label-qr">${qrSvg}</div>` : ''}
      <div class="tv-label-info">
        ${showAppName ? `<div class="tv-label-app">${escapeHtml(appName)}</div>` : ''}
        <div class="tv-label-title">${escapeHtml(title)}</div>
        <div class="tv-label-serial">${escapeHtml(serial)}</div>
        ${meta ? `<div class="tv-label-meta">${escapeHtml(meta)}</div>` : ''}
        ${showBarcode && barcodeSvg ? `<div class="tv-label-barcode">${barcodeSvg}</div>` : ''}
      </div>
    </div>
  `;
}

export function buildLabelSheetHtml(assets, {
  presetId = 'medium-18',
  codeStyle = 'both',
  payloadMode = 'serial',
  appName = 'TagVouch',
  appPublicUrl = '',
  customSpec = null,
  standalone = false
} = {}) {
  const preset = resolvePreset(presetId, customSpec);
  const list = Array.isArray(assets) ? assets : [];
  const cards = list.map((asset) => renderLabelCardHtml(asset, {
    presetId: preset.id, codeStyle, payloadMode, appName, appPublicUrl, customSpec
  }));
  const perPage = Math.max(1, preset.cols * preset.rows);
  const pageStyle = preset.id === 'custom'
    ? ` style="--tv-page-w:${escapeHtml(preset.pageWidth)};--tv-page-h:${escapeHtml(preset.pageHeight)};--tv-label-w:${escapeHtml(preset.labelWidth)};--tv-label-h:${escapeHtml(preset.labelHeight)}"`
    : '';
  const pages = [];
  for (let i = 0; i < cards.length; i += perPage) {
    pages.push(`<section class="tv-label-page tv-page-${escapeHtml(preset.id)}"${pageStyle}>${cards.slice(i, i + perPage).join('')}</section>`);
  }
  const inner = pages.join('') || '<p class="tv-label-empty">No assets selected for printing.</p>';
  if (!standalone) return inner;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(appName)} – Asset Labels</title>
  <style>
    @page { size: ${preset.pageWidth} ${preset.pageHeight}; margin: 0; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: #fff; color: #111827; }
    .tv-label-page {
      width: ${preset.pageWidth};
      min-height: ${preset.pageHeight};
      padding: ${preset.marginTop} 0 0 ${preset.marginLeft};
      display: grid;
      grid-template-columns: repeat(${preset.cols}, ${preset.labelWidth});
      grid-auto-rows: ${preset.labelHeight};
      column-gap: ${preset.colGap};
      row-gap: ${preset.rowGap};
      page-break-after: always;
    }
    .tv-label-page:last-child { page-break-after: auto; }
    .tv-label-card {
      border: 0.5pt dashed #cbd5e1;
      padding: 0.08in 0.1in;
      display: flex;
      align-items: center;
      gap: 0.09in;
      overflow: hidden;
      background: #fff;
    }
    .tv-label-card.style-barcode { flex-direction: column; align-items: stretch; justify-content: center; gap: 0.04in; }
    .tv-label-card.is-compact { padding: 0.05in 0.08in; gap: 0.06in; }
    .tv-label-qr svg { display: block; width: auto; height: auto; max-width: ${preset.qrSize}px; max-height: ${preset.qrSize}px; }
    .tv-label-info { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 1.5pt; }
    .tv-label-app { font-size: 6pt; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b; }
    .tv-label-title { font-size: ${preset.compact ? '7.5pt' : '9pt'}; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tv-label-serial { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: ${preset.compact ? '7pt' : '8.5pt'}; font-weight: 600; }
    .tv-label-meta { font-size: 6.5pt; color: #475569; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .tv-label-barcode svg { display: block; width: 100%; height: auto; max-height: ${preset.barcodeHeight}px; }
    @media print { .tv-label-card { border-color: transparent; } }
  </style>
</head>
<body>${inner}</body>
</html>`;
}
