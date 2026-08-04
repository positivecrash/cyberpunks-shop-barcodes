/**
 * Read layout from import/template.pdf via pdf.js operators.
 * Changing the template updates grid/margins on next page load.
 */

const TEMPLATE_URL = "../import/template.pdf";

/**
 * @typedef {{
 *   page: { w: number, h: number },
 *   cells: Array<{ x: number, yTop: number, yBottom: number, w: number, h: number }>,
 *   cols: number,
 *   rows: number,
 *   content: {
 *     iconX: number,
 *     iconH: number,
 *     textX: number,
 *     fontSize: number,
 *     lineHeight: number,
 *     modelGap: number,
 *     barcodeRight: number,
 *     barcodeW: number,
 *     barcodeH: number,
 *     textBarcodeGap: number,
 *     radius: number,
 *     cutInset: number,
 *   },
 *   templateBytes: ArrayBuffer,
 * }} TemplateLayout
 */

function uniqueSortedNums(values, reverse = false) {
  const arr = [...new Set(values.map((v) => Math.round(v * 100) / 100))];
  arr.sort((a, b) => (reverse ? b - a : a - b));
  return arr;
}

function multiplyMatrix(a, b) {
  // a,b = [a,b,c,d,e,f] PDF style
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
 * Template frames use a Y-flip transform + light gray fill (~0.75).
 */
function extractCellsFromOps(ops, pageHeight) {
  const OPS = pdfjsLib.OPS;
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let fillRGB = null;
  const frames = [];

  const argsOf = (i) => ops.argsArray[i] || [];

  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i];
    const args = argsOf(i);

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
      case OPS.constructPath: {
        // op, path / or rectangle via ops depending on pdf.js version
        break;
      }
      case OPS.rectangle: {
        // x, y, w, h in current user space
        const [x, y, w, h] = args.map(Number);
        const gray = isCutGuideGray(fillRGB);
        // Cut guides are thin (~0.25) or small corner pieces — look for full label-ish rects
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

  // Figma-exported cut guides are often path fills, not rectangles.
  // Fallback: detect Y-flip label placements from transform e,f when
  // followed by gray fill of a large path — use transform origins.
  if (!frames.length) {
    return extractCellsFromFlipTransforms(ops, pageHeight);
  }
  return dedupeCells(frames);
}

function isCutGuideGray(rgb) {
  if (!rgb || rgb.length < 3) return false;
  let [r, g, b] = rgb.map(Number);
  // pdf.js may yield 0–1 or 0–255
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
 * Template from Figma: each sticker frame starts with
 * cm = [1,0,0,-1, tx, ty] then gray fill (~0.749 / 191) of rounded path.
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

  // Deduplicate origins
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
  // Gap between columns ~7.2pt; label height slightly above row pitch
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

/**
 * Inner content slots measured from template.pdf sample label
 * (Altruist Urban / Green / Smile cell): text ends ~99.5pt,
 * barcode starts ~104pt, right margin ~11pt → clear gap before barcode.
 */
function contentFromCell(cell) {
  const { w, h } = cell;
  return {
    iconX: w * 0.077,
    iconH: h * 0.307,
    textX: w * 0.221,
    fontSize: Math.max(3.5, h * 0.074),
    lineHeight: Math.max(4, h * 0.083),
    modelGap: h * 0.053,
    // Matches template: barcode band on the right with quiet gap before it
    barcodeRight: w * 0.087, // ~11.3pt at 129.6
    barcodeW: w * 0.11, // ~14.2pt
    barcodeH: h * 0.63,
    textBarcodeGap: w * 0.085, // ~11pt quiet zone before barcode (template-like)
    radius: Math.min(w, h) * 0.094,
    cutInset: 1.35,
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

  let cells = extractCellsFromOps(ops, pageSize.h);
  if (!cells.length) {
    throw new Error(
      "No label frames found in template.pdf (expected gray cut-guide frames)."
    );
  }

  const xs = uniqueSortedNums(cells.map((c) => c.x));
  const ys = uniqueSortedNums(cells.map((c) => c.yTop), true);

  return {
    page: pageSize,
    cells,
    cols: xs.length,
    rows: ys.length,
    content: contentFromCell(cells[0]),
    templateBytes,
  };
}
