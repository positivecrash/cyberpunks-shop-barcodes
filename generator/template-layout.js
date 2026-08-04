/**
 * Read layout from import/template.pdf via pdf.js.
 * Grid + content slots (icon / text / barcode) are measured from the file,
 * so editing template.pdf updates the generator on next load.
 */

const TEMPLATE_URL = "../import/template.pdf";

/**
 * @typedef {{
 *   page: { w: number, h: number },
 *   cells: Array<{ x: number, yTop: number, yBottom: number, w: number, h: number }>,
 *   cols: number,
 *   rows: number,
 *   content: TemplateContent,
 *   templateBytes: ArrayBuffer,
 * }} TemplateLayout
 *
 * @typedef {{
 *   icon: { x: number, y: number, w: number, h: number },
 *   textX: number,
 *   textY: number,
 *   textMaxW: number,
 *   fontSize: number,
 *   lineHeight: number,
 *   modelGap: number,
 *   barcode: { x: number, y: number, w: number, h: number },
 *   textBarcodeGap: number,
 *   cutInset: number,
 *   // legacy aliases used by older draw code
 *   iconX: number,
 *   iconH: number,
 *   barcodeRight: number,
 *   barcodeW: number,
 *   barcodeH: number,
 * }} TemplateContent
 */

function uniqueSortedNums(values, reverse = false) {
  const arr = [...new Set(values.map((v) => Math.round(v * 100) / 100))];
  arr.sort((a, b) => (reverse ? b - a : a - b));
  return arr;
}

function multiplyMatrix(a, b) {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function transformPoint(m, x, y) {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}

/**
 * Walk pdf.js operator list and collect gray cut-guide frames.
 */
function extractCellsFromOps(ops) {
  const OPS = pdfjsLib.OPS;
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let fillRGB = null;
  const frames = [];

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i] || [];

    switch (fn) {
      case OPS.save:
        stack.push({ ctm: ctm.slice(), fillRGB });
        break;
      case OPS.restore: {
        const s = stack.pop();
        if (s) {
          ctm = s.ctm;
          fillRGB = s.fillRGB;
        }
        break;
      }
      case OPS.transform:
        ctm = multiplyMatrix(ctm, args);
        break;
      case OPS.setFillRGBColor:
        fillRGB = args.map(Number);
        break;
      case OPS.setFillGray:
        fillRGB = [args[0], args[0], args[0]];
        break;
      case OPS.rectangle: {
        const [x, y, w, h] = args.map(Number);
        const gray = isCutGuideGray(fillRGB);
        const aw = Math.abs(w);
        const ah = Math.abs(h);
        if (gray && aw > 80 && ah > 30) {
          const p0 = transformPoint(ctm, x, y);
          const p1 = transformPoint(ctm, x + w, y + h);
          const left = Math.min(p0.x, p1.x);
          const right = Math.max(p0.x, p1.x);
          const bottom = Math.min(p0.y, p1.y);
          const top = Math.max(p0.y, p1.y);
          frames.push({
            x: left,
            yTop: top,
            yBottom: bottom,
            w: right - left,
            h: top - bottom,
          });
        }
        break;
      }
      default:
        break;
    }
  }

  if (!frames.length) return extractCellsFromFlipTransforms(ops);
  return dedupeCells(frames);
}

function isCutGuideGray(rgb) {
  if (!rgb || rgb.length < 3) return false;
  let [r, g, b] = rgb.map(Number);
  if (r > 1 || g > 1 || b > 1) {
    r /= 255;
    g /= 255;
    b /= 255;
  }
  return (
    Math.abs(r - g) < 0.02 &&
    Math.abs(g - b) < 0.02 &&
    r > 0.7 &&
    r < 0.85
  );
}

/**
 * Figma export: each sticker frame starts with cm = [1,0,0,-1, tx, ty]
 * then gray fill of rounded path.
 */
function extractCellsFromFlipTransforms(ops) {
  const OPS = pdfjsLib.OPS;
  const origins = [];
  let pending = null;

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = ops.argsArray[i] || [];

    if (fn === OPS.transform) {
      const [a, b, c, d, e, f] = args.map(Number);
      if (
        Math.abs(a - 1) < 0.01 &&
        Math.abs(d + 1) < 0.01 &&
        Math.abs(b) < 0.01 &&
        Math.abs(c) < 0.01 &&
        e > 10 &&
        f > 40
      ) {
        pending = { x: e, yTop: f };
      } else {
        pending = null;
      }
      continue;
    }

    if (pending && (fn === OPS.setFillRGBColor || fn === OPS.setFillGray)) {
      const rgb =
        fn === OPS.setFillGray
          ? [args[0], args[0], args[0]]
          : args.map(Number);
      if (isCutGuideGray(rgb)) {
        origins.push({ x: pending.x, yTop: pending.yTop });
      }
      pending = null;
      continue;
    }

    if (fn === OPS.restore || fn === OPS.save) pending = null;
  }

  if (!origins.length) return [];

  const seen = new Set();
  const uniqueOrigins = [];
  for (const o of origins) {
    const key = `${o.x.toFixed(2)},${o.yTop.toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueOrigins.push(o);
  }

  const xs = uniqueSortedNums(uniqueOrigins.map((o) => o.x));
  const ys = uniqueSortedNums(uniqueOrigins.map((o) => o.yTop), true);
  const colPitch = xs.length > 1 ? xs[1] - xs[0] : 136.8;
  const rowPitch = ys.length > 1 ? ys[0] - ys[1] : 60;
  const w = Math.round((colPitch - 7.2) * 100) / 100;
  const h = Math.round(Math.max(rowPitch + 0.25, 60.25) * 100) / 100;

  const cells = [];
  for (const yTop of ys) {
    for (const x of xs) {
      const hit = uniqueOrigins.find(
        (o) => Math.abs(o.x - x) < 0.5 && Math.abs(o.yTop - yTop) < 0.5
      );
      if (!hit) continue;
      cells.push({
        x: hit.x,
        yTop: hit.yTop,
        yBottom: hit.yTop - h,
        w,
        h,
      });
    }
  }
  return cells;
}

function dedupeCells(frames) {
  const seen = new Set();
  const out = [];
  for (const f of frames) {
    const key = `${f.x.toFixed(1)},${f.yTop.toFixed(1)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(f);
  }
  out.sort((a, b) => b.yTop - a.yTop || a.x - b.x);
  return out;
}

/** Round to 0.01 pt */
function r2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Measure icon / text / barcode slots from the first sample label in template.pdf.
 * Uses text content + a rendered crop (ink analysis).
 */
/**
 * Measure icon / text / barcode from the first sample label in template.pdf.
 * Uses rendered cell ink (pdf.js getTextContent is empty for this Figma export).
 * Generated labels still draw normal canvas text — not vector outlines.
 */
async function measureContentFromTemplate(page, cell, pageSize) {
  const scale = 5;
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;

  const sx = Math.round(cell.x * scale);
  const sy = Math.round((pageSize.h - cell.yTop) * scale);
  const W = Math.round(cell.w * scale);
  const H = Math.round(cell.h * scale);
  const ctx = canvas.getContext("2d");
  const { data } = ctx.getImageData(sx, sy, W, H);

  const isInk = (px, py) => {
    if (px < 0 || py < 0 || px >= W || py >= H) return false;
    const i = (py * W + px) * 4;
    return data[i] < 100 && data[i + 3] > 200;
  };

  const colScore = (px) => {
    let dens = 0;
    let transitions = 0;
    let prev = false;
    for (let py = 0; py < H; py++) {
      const v = isInk(px, py);
      if (v) dens++;
      if (v !== prev) transitions++;
      prev = v;
    }
    return (dens / H) * 0.3 + (transitions / H) * 0.7;
  };

  // --- Barcode: tall strip on the right with many transitions ---
  let bestPx = Math.floor(W * 0.8);
  let bestSc = -1;
  for (let px = Math.floor(W * 0.55); px < W; px++) {
    const sc = colScore(px);
    if (sc > bestSc) {
      bestSc = sc;
      bestPx = px;
    }
  }
  const bthr = Math.max(0.08, bestSc * 0.45);
  let barL = bestPx;
  let barR = bestPx;
  while (barL > Math.floor(W * 0.5) && colScore(barL - 1) >= bthr) barL--;
  while (barR < W - 1 && colScore(barR + 1) >= bthr) barR++;

  let barY0 = H;
  let barY1 = 0;
  for (let py = 0; py < H; py++) {
    for (let px = barL; px <= barR; px++) {
      if (isInk(px, py)) {
        barY0 = Math.min(barY0, py);
        barY1 = Math.max(barY1, py);
      }
    }
  }
  if (barY1 < barY0) {
    barY0 = Math.round(H * 0.12);
    barY1 = Math.round(H * 0.88);
  }

  // Expand left slightly for human-readable digits beside the bars (~4–6 pt)
  let digL = barL;
  for (let step = 0; step < Math.floor(6 * scale); step++) {
    const px = barL - 1 - step;
    if (px < Math.floor(W * 0.55)) break;
    let inkN = 0;
    for (let py = barY0; py <= barY1; py++) if (isInk(px, py)) inkN++;
    if (inkN / Math.max(1, barY1 - barY0 + 1) < 0.05) break;
    digL = px;
  }
  barL = digL;

  const barcode = {
    x: r2(barL / scale),
    y: r2(barY0 / scale),
    w: r2((barR - barL + 1) / scale),
    h: r2((barY1 - barY0 + 1) / scale),
  };

  // --- Icon: compact blob in upper area, left of barcode ---
  const searchR = Math.max(8, barL - 4);
  const upper = Math.floor(H * 0.42);
  const visited = new Uint8Array(W * H);
  let bestBlob = null;

  const flood = (sx0, sy0) => {
    const stack = [[sx0, sy0]];
    let minX = sx0;
    let maxX = sx0;
    let minY = sy0;
    let maxY = sy0;
    let area = 0;
    visited[sy0 * W + sx0] = 1;
    while (stack.length) {
      const [px, py] = stack.pop();
      area++;
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const nx = px + dx;
        const ny = py + dy;
        if (nx < 0 || ny < 0 || nx >= searchR || ny >= upper) continue;
        const idx = ny * W + nx;
        if (visited[idx] || !isInk(nx, ny)) continue;
        visited[idx] = 1;
        stack.push([nx, ny]);
      }
    }
    return { area, minX, maxX, minY, maxY };
  };

  for (let py = 0; py < upper; py++) {
    for (let px = 0; px < searchR; px++) {
      if (visited[py * W + px] || !isInk(px, py)) continue;
      const blob = flood(px, py);
      const bw = (blob.maxX - blob.minX + 1) / scale;
      const bh = (blob.maxY - blob.minY + 1) / scale;
      if (blob.area < 80) continue;
      if (bw < 5 || bh < 8) continue;
      if (bw > 28 || bh > 30) continue;
      if (bw / bh > 1.85) continue;
      if (!bestBlob || blob.area > bestBlob.area) bestBlob = { ...blob, bw, bh };
    }
  }

  const icon = bestBlob
    ? {
        x: r2(bestBlob.minX / scale),
        y: r2(bestBlob.minY / scale),
        w: r2(bestBlob.bw),
        h: r2(bestBlob.bh),
      }
    : {
        x: r2(barcode.x * 0.38),
        y: r2(cell.h * 0.1),
        w: 15.5,
        h: 18.5,
      };

  // --- Text: ink rows below icon, left of barcode ---
  const iconBottom = Math.ceil((icon.y + icon.h + 0.8) * scale);
  const contentR = Math.max(8, barL - Math.round(2 * scale));
  const rowDens = new Float64Array(H);
  const rowLeft = new Float64Array(H);
  rowLeft.fill(W);
  for (let py = 0; py < H; py++) {
    let n = 0;
    let left = W;
    for (let px = 0; px < contentR; px++) {
      if (isInk(px, py)) {
        n++;
        if (px < left) left = px;
      }
    }
    rowDens[py] = n / Math.max(1, contentR);
    rowLeft[py] = left;
  }

  const bands = [];
  let inBand = false;
  for (let py = iconBottom; py < H; py++) {
    const dense = rowDens[py] > 0.02;
    if (dense && !inBand) {
      bands.push([py, py]);
      inBand = true;
    } else if (dense && inBand) {
      bands[bands.length - 1][1] = py;
    } else {
      inBand = false;
    }
  }

  // Keep bands that look like text strokes (not speckles), merge into lines
  const rawLines = [];
  for (const b of bands) {
    const bh = b[1] - b[0] + 1;
    if (bh < Math.round(0.9 * scale)) continue; // dust
    if (!rawLines.length || b[0] - rawLines[rawLines.length - 1][1] > scale * 1.6) {
      rawLines.push(b.slice());
    } else {
      rawLines[rawLines.length - 1][1] = b[1];
    }
  }
  // Prefer lines with meaningful width (skip icon-shadow crumbs under center)
  const lines = rawLines.filter(([a, b]) => {
    let minL = W;
    let maxR = 0;
    let ink = 0;
    for (let py = a; py <= b; py++) {
      for (let px = 0; px < contentR; px++) {
        if (isInk(px, py)) {
          ink++;
          if (px < minL) minL = px;
          if (px > maxR) maxR = px;
        }
      }
    }
    const widthPt = (maxR - minL + 1) / scale;
    return ink > 40 && widthPt > 25;
  });

  let textX = r2(cell.w * 0.06);
  let textY = r2(icon.y + icon.h + 2);
  let inkH = r2(Math.max(3.5, cell.h * 0.06));
  let lineHeight = r2(6);
  let modelGap = r2(8);

  if (lines.length) {
    textY = r2(lines[0][0] / scale);
    const heights = lines.map(([a, b]) => (b - a + 1) / scale);
    inkH = r2(heights.reduce((a, b) => a + b, 0) / heights.length);

    if (lines.length >= 2) {
      const gaps = [];
      for (let i = 1; i < lines.length; i++) {
        gaps.push((lines[i][0] - lines[i - 1][0]) / scale);
      }
      // Typical body line-height = smallest consecutive gap (model gap is larger)
      lineHeight = r2(Math.min(...gaps.filter((g) => g > inkH * 0.9)) || gaps[0]);
      const large = gaps.filter((g) => g > lineHeight * 1.35);
      modelGap = r2(large.length ? large[large.length - 1] - lineHeight + inkH * 0.2 : lineHeight * 1.35);
      // modelGap = space between end of desc line and start of model line
      // Recompute from last two lines if we have 3+
      if (lines.length >= 3) {
        modelGap = r2(
          Math.max(2, (lines[lines.length - 1][0] - lines[lines.length - 2][1]) / scale)
        );
      }
    } else {
      lineHeight = r2(Math.max(inkH * 1.35, 5.5));
      modelGap = r2(lineHeight * 1.3);
    }

    let minTx = W;
    for (const [a, b] of lines) {
      for (let py = a; py <= b; py++) {
        if (rowLeft[py] < minTx) minTx = rowLeft[py];
      }
    }
    if (minTx < W) textX = r2(minTx / scale);
  }

  // Guard: text should start left of the icon, not under it
  if (textX > icon.x - 2) textX = r2(Math.min(textX, cell.w * 0.065));

  // Ink band height ≈ cap-height; canvas fontSize ≈ cap / 0.72
  const fontSize = r2(Math.max(inkH / 0.72, lineHeight * 0.78, 4.8));
  const textMaxW = r2(Math.max(40, barcode.x - textX - 3));

  return {
    icon,
    textX,
    textY,
    textMaxW,
    fontSize,
    lineHeight,
    modelGap,
    barcode,
    textBarcodeGap: 3,
    cutInset: 1.35,
    iconX: icon.x,
    iconH: icon.h,
    barcodeRight: r2(cell.w - (barcode.x + barcode.w)),
    barcodeW: barcode.w,
    barcodeH: barcode.h,
  };
}

/** @returns {Promise<TemplateLayout>} */
async function loadTemplateLayout() {
  if (!window.pdfjsLib) throw new Error("pdf.js failed to load");
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";

  const res = await fetch(TEMPLATE_URL);
  if (!res.ok) throw new Error(`Could not load ${TEMPLATE_URL} (${res.status})`);
  const templateBytes = await res.arrayBuffer();

  const pdf = await pdfjsLib.getDocument({ data: templateBytes.slice(0) }).promise;
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale: 1 });
  const pageSize = { w: viewport.width, h: viewport.height };
  const ops = await page.getOperatorList();

  let cells = extractCellsFromOps(ops);
  if (!cells.length) {
    throw new Error(
      "No label frames found in template.pdf (expected gray cut-guide frames)."
    );
  }

  const xs = uniqueSortedNums(cells.map((c) => c.x));
  const ys = uniqueSortedNums(cells.map((c) => c.yTop), true);
  const content = await measureContentFromTemplate(page, cells[0], pageSize);

  console.info("AUTO_SLOTS_V2", content);

  return {
    page: pageSize,
    cells,
    cols: xs.length,
    rows: ys.length,
    content,
    templateBytes,
  };
}
