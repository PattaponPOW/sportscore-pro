// Minimal zero-dependency ISO/IEC 18004 QR Code Generator (Byte Mode, ECC Level M, Versions 1–14)
// Works 100% offline with crisp SVG Data URL output (no external QR server required).

const EC_TABLE_M = {
  // version: [totalDataCodewords, ecPerBlock, numBlocksGroup1, dataPerBlockG1, numBlocksGroup2, dataPerBlockG2]
  1:  [16,  10, 1, 16, 0,  0],
  2:  [28,  16, 1, 28, 0,  0],
  3:  [44,  26, 1, 44, 0,  0],
  4:  [64,  18, 2, 32, 0,  0],
  5:  [86,  24, 2, 43, 0,  0],
  6:  [108, 16, 4, 27, 0,  0],
  7:  [124, 18, 4, 31, 0,  0],
  8:  [154, 22, 2, 38, 2, 39],
  9:  [182, 22, 3, 36, 2, 37],
  10: [216, 26, 4, 43, 1, 44],
  11: [254, 30, 1, 50, 4, 51],
  12: [290, 22, 6, 36, 2, 37],
  13: [334, 22, 8, 37, 1, 38],
  14: [365, 24, 4, 40, 5, 41],
};

const ALIGN_POS = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
};

// Precompute GF(256) exp/log tables (primitive polynomial 0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEcc(data, ecLen) {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

function encodeDataCodewords(bytes, version) {
  const [totalData] = EC_TABLE_M[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  // Byte mode indicator (0100)
  pushBits(0b0100, 4);
  // Character count indicator (8 bits for v1..9, 16 bits for v10+)
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);
  // Terminator (up to 4 zero bits)
  const totalBits = totalData * 8;
  const term = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);
  const out = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    out.push(byte);
  }
  // Pad codewords alternating 0xEC, 0x11
  let padToggle = 0;
  while (out.length < totalData) {
    out.push(padToggle % 2 === 0 ? 0xec : 0x11);
    padToggle++;
  }
  return out;
}

function interleaveBlocks(dataCodewords, version) {
  const [, ecLen, b1, d1, b2, d2] = EC_TABLE_M[version];
  const dataBlocks = [];
  const eccBlocks = [];
  let offset = 0;
  for (let i = 0; i < b1; i++) {
    const blk = dataCodewords.slice(offset, offset + d1);
    offset += d1;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecLen));
  }
  for (let i = 0; i < b2; i++) {
    const blk = dataCodewords.slice(offset, offset + d2);
    offset += d2;
    dataBlocks.push(blk);
    eccBlocks.push(rsComputeEcc(blk, ecLen));
  }
  const result = [];
  const maxData = Math.max(d1, d2);
  for (let i = 0; i < maxData; i++) {
    for (const blk of dataBlocks) {
      if (i < blk.length) result.push(blk[i]);
    }
  }
  for (let i = 0; i < ecLen; i++) {
    for (const ecc of eccBlocks) result.push(ecc[i]);
  }
  return result;
}

function computeFormatBits(eccLevelBits, mask) {
  const data = (eccLevelBits << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function buildQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ""));
  let version = 0;
  for (let v = 1; v <= 14; v++) {
    const [cap] = EC_TABLE_M[v];
    const headerBits = 4 + (v <= 9 ? 8 : 16);
    if (headerBits + bytes.length * 8 <= cap * 8) {
      version = v;
      break;
    }
  }
  if (!version) return null;

  const size = version * 4 + 17;
  const grid = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, val) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      grid[r][c] = val ? 1 : 0;
      isFunc[r][c] = 1;
    }
  };

  // Finder patterns + separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCore));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const aligns = ALIGN_POS[version];
  for (const r of aligns) {
    for (const c of aligns) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(r + dr, c + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  // Reserve format info areas & dark module (preserve timing patterns at row/col 6!)
  for (let i = 0; i < 9; i++) {
    if (i === 6) continue;
    setFunc(8, i, 0);
    setFunc(i, 8, 0);
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, 0);
    setFunc(size - 1 - i, 8, 0);
  }
  setFunc(size - 8, 8, 1); // Dark module

  // Version info for v7..10
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >>> i) & 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data + ECC bits in zigzag columns
  const codewords = interleaveBlocks(encodeDataCodewords(bytes, version), version);
  const bitStream = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) bitStream.push((cw >>> i) & 1);
  }

  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (!isFunc[r][c]) {
          grid[r][c] = bitIdx < bitStream.length ? bitStream[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // Apply mask 0..7 and choose lowest penalty score
  const maskFns = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  const applyFormat = (mat, mask) => {
    // ECC Level M format indicator bits = 00
    const fmt = computeFormatBits(0b00, mask);
    for (let i = 0; i <= 5; i++) mat[8][i] = (fmt >>> (14 - i)) & 1;
    mat[8][7] = (fmt >>> 8) & 1;
    mat[8][8] = (fmt >>> 7) & 1;
    mat[7][8] = (fmt >>> 6) & 1;
    for (let i = 9; i < 15; i++) mat[14 - i][8] = (fmt >>> (14 - i)) & 1;

    for (let i = 0; i < 8; i++) mat[8][size - 1 - i] = (fmt >>> i) & 1;
    for (let i = 0; i < 7; i++) mat[size - 1 - i][8] = (fmt >>> (14 - i)) & 1;
  };

  const penaltyScore = (mat) => {
    let score = 0;
    // Rule 1: runs of 5+
    for (let r = 0; r < size; r++) {
      let runC = 1;
      let runR = 1;
      for (let c = 1; c < size; c++) {
        if (mat[r][c] === mat[r][c - 1]) runC++;
        else { if (runC >= 5) score += 3 + (runC - 5); runC = 1; }
        if (mat[c][r] === mat[c - 1][r]) runR++;
        else { if (runR >= 5) score += 3 + (runR - 5); runR = 1; }
      }
      if (runC >= 5) score += 3 + (runC - 5);
      if (runR >= 5) score += 3 + (runR - 5);
    }
    // Rule 2: 2x2 blocks
    let dark = 0;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (mat[r][c]) dark++;
        if (r < size - 1 && c < size - 1) {
          const v = mat[r][c];
          if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) score += 3;
        }
      }
    }
    // Rule 4: balance
    const pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  };

  let bestMat = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const mat = grid.map((row, r) =>
      Uint8Array.from(row, (v, c) => (isFunc[r][c] ? v : v ^ (maskFns[mask](r, c) ? 1 : 0)))
    );
    applyFormat(mat, mask);
    const sc = penaltyScore(mat);
    if (sc < bestScore) {
      bestScore = sc;
      bestMat = mat;
    }
  }
  return bestMat;
}

export function generateQrSvgDataUrl(text, sizePx = 260, quietZone = 4) {
  const mat = buildQrMatrix(text);
  if (!mat) return "";
  const n = mat.length;
  const total = n + quietZone * 2;
  let paths = "";
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mat[r][c]) {
        paths += `M${c + quietZone},${r + quietZone}h1v1h-1z`;
      }
    }
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${sizePx}" height="${sizePx}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${paths}" fill="#0f172a"/></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}
