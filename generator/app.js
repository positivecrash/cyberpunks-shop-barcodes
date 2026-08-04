/* A4 barcode sheet generator — driven by import/template.pdf */

const CSV_URL = "../import/product-list.csv";
const ICONS_DIR = "../import/icons/";
/** CSV "Enjoy" → icon file "Cute" */
const FACE_ICON_ALIAS = { Enjoy: "Cute" };
const PREVIEW_SCALE = 1.5;
/** Print raster: ~10 px/pt ≈ 720 dpi (sharp enough for stickers, not a layout hack) */
const LABEL_PRINT_SCALE = 10;
const EXPORT_DB = "barcode-labels";
const EXPORT_STORE = "handles";
const EXPORT_KEY = "exportDir";

const ALL_VALUE = "__all__";

const els = {
  device: document.getElementById("device"),
  color: document.getElementById("color"),
  face: document.getElementById("face"),
  faceField: document.getElementById("face-field"),
  removeFrames: document.getElementById("remove-frames"),
  generate: document.getElementById("generate"),
  pickExport: document.getElementById("pick-export"),
  status: document.getElementById("status"),
  sheetMeta: document.getElementById("sheet-meta"),
  preview: document.getElementById("preview"),
  barcodeCanvas: document.getElementById("barcode-canvas"),
  sheetCanvas: document.getElementById("sheet-canvas"),
  labelCanvas: document.getElementById("label-canvas"),
};

/** @type {import('./template-layout.js') extends never ? any : any} */
/** @type {Awaited<ReturnType<typeof loadTemplateLayout>> | null} */
let layout = null;
/** @type {Product[]} */
let products = [];
/** @type {Product | null} */
let selected = null;
/** @type {Map<string, HTMLImageElement | null>} */
const iconCache = new Map();
/** @type {string | null} */
let sheetDataUrl = null;
/** @type {FileSystemDirectoryHandle | null} */
let exportDir = null;

/**
 * @typedef {{
 *   description: string,
 *   brand: string,
 *   size: string,
 *   weight: string,
 *   sku: string,
 *   gtin: string,
 *   device: string,
 *   color: string,
 *   face: string | null,
 *   hasFace: boolean,
 * }} Product
 */

function setStatus(text, isError = false) {
  els.status.textContent = text;
  els.status.classList.toggle("error", isError);
}

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);
  if (lines.length < 2) return [];
  const headers = splitCsvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = splitCsvLine(line);
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = (cols[idx] ?? "").trim();
    });
    rows.push(row);
  }
  return rows;
}

function splitCsvLine(line) {
  const out = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function dashToNull(value) {
  const v = (value || "").trim();
  return !v || v === "—" || v === "-" ? null : v;
}

/** @param {Record<string,string>} row */
function normalizeProduct(row) {
  const description = row["Product Description"] || "";
  const parts = description.split("—").map((p) => p.trim()).filter(Boolean);
  const device = parts[0] || "";

  const urbanColor = dashToNull(row["Urban Color"]);
  const insightColor = dashToNull(row["Insight Color"]);
  const wphColor = dashToNull(row["WPH Color"]);
  const urbanEmotion = dashToNull(row["Urban Emotion"]);
  // Dual / Urban / Urban AQI carry face in Urban Emotion (or description tail)
  const face = urbanEmotion || parts[3] || null;
  const hasFace = Boolean(face);

  return {
    description,
    brand: row["Brand Name"] || "",
    size: row["Size"] || "",
    weight: row["Weight"] || "",
    sku: row["Internal SKU"] || "",
    gtin: (row["GTIN"] || "").replace(/\D/g, ""),
    device,
    color: urbanColor || insightColor || wphColor || parts[2] || "",
    face,
    hasFace,
  };
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: "base" })
  );
}

/** @type {Product[]} */
let selectedBatch = [];

function removeFramesEnabled() {
  return Boolean(els.removeFrames?.checked);
}

function fillSelect(select, values, preferred, { includeAll = false } = {}) {
  select.innerHTML = "";
  if (includeAll) {
    const all = document.createElement("option");
    all.value = ALL_VALUE;
    all.textContent = "All";
    select.appendChild(all);
  }
  for (const value of values) {
    const opt = document.createElement("option");
    opt.value = value;
    opt.textContent = value;
    select.appendChild(opt);
  }

  if (preferred === ALL_VALUE && includeAll) {
    select.value = ALL_VALUE;
  } else if (preferred && values.includes(preferred)) {
    select.value = preferred;
  } else if (includeAll) {
    select.value = ALL_VALUE;
  } else if (values.length) {
    select.selectedIndex = includeAll ? 1 : 0;
  }
}

function filteredProducts() {
  const device = els.device.value;
  const color = els.color.value;
  const face = els.face.value;
  return products.filter((p) => {
    if (p.device !== device) return false;
    if (color !== ALL_VALUE && p.color !== color) return false;
    if (p.hasFace && face !== ALL_VALUE && p.face !== face) return false;
    return true;
  });
}

function refreshFilters({ preserve = true } = {}) {
  const prevDevice = preserve ? els.device.value : "";
  const prevColor = preserve ? els.color.value : "";
  const prevFace = preserve ? els.face.value : "";

  fillSelect(
    els.device,
    uniqueSorted(products.map((p) => p.device)),
    prevDevice || "Altruist Urban"
  );

  const byDevice = products.filter((p) => p.device === els.device.value);
  fillSelect(
    els.color,
    uniqueSorted(byDevice.map((p) => p.color)),
    prevColor || "Green",
    { includeAll: true }
  );

  const showFace = byDevice.some((p) => p.hasFace);
  els.faceField.hidden = !showFace;
  if (showFace) {
    const color = els.color.value;
    const byColor =
      color === ALL_VALUE
        ? byDevice
        : byDevice.filter((p) => p.color === color);
    fillSelect(
      els.face,
      uniqueSorted(byColor.map((p) => p.face)),
      prevFace || "Smile",
      { includeAll: true }
    );
  } else {
    els.face.innerHTML = "";
  }

  selectedBatch = filteredProducts();
  selected = selectedBatch[0] || null;
  els.generate.disabled = !selectedBatch.length || !layout;
  sheetDataUrl = null;

  if (!selected) {
    setStatus("No product matches the current filters.");
    els.sheetMeta.textContent = "";
    els.generate.textContent = "Generate A4 PDF";
    els.preview.classList.add("empty");
    els.preview.textContent = "Select a product";
    return;
  }

  const n = layout.cells.length;
  const multi = selectedBatch.length > 1;
  els.generate.textContent = multi
    ? `Generate ${selectedBatch.length} PDFs (zip)`
    : "Generate A4 PDF";
  els.sheetMeta.textContent = `· ${layout.cols}×${layout.rows} = ${n} stickers` +
    (multi ? ` · preview: 1 of ${selectedBatch.length}` : "");

  const colorLabel =
    els.color.value === ALL_VALUE ? "All colors" : selected.color;
  const faceLabel =
    !selected.hasFace
      ? ""
      : els.face.value === ALL_VALUE
        ? " · All faces"
        : selected.face
          ? ` · ${selected.face}`
          : "";
  setStatus(
    multi
      ? `${selected.device} · ${colorLabel}${faceLabel} · ${selectedBatch.length} PDFs`
      : `${selected.device} · ${selected.color}` +
          (selected.face ? ` · ${selected.face}` : "") +
          ` · GTIN ${selected.gtin}`
  );

  renderPreview(selected).catch((err) => {
    console.error(err);
    setStatus(err.message || String(err), true);
  });
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
    img.src = url;
  });
}

/** Resolve icon path from import/icons for a product. */
function iconUrlForProduct(product) {
  if (!product) return null;
  if (product.hasFace && product.face) {
    const faceFile = FACE_ICON_ALIAS[product.face] || product.face;
    return `${ICONS_DIR}${product.device} - ${faceFile}.svg`;
  }
  if (/insight/i.test(product.device)) {
    return `${ICONS_DIR}Altruist Insight.svg`;
  }
  if (/hood|wph/i.test(product.device)) {
    return `${ICONS_DIR}Weather Protection Hood.svg`;
  }
  return null;
}

async function loadIconForProduct(product) {
  const url = iconUrlForProduct(product);
  if (!url) return null;
  if (iconCache.has(url)) return iconCache.get(url);

  try {
    const img = await loadImage(url);
    iconCache.set(url, img);
    return img;
  } catch (err) {
    console.warn(err);
    iconCache.set(url, null);
    return null;
  }
}

function drawBarcode(gtin, opts = {}) {
  if (!/^\d{13}$/.test(gtin)) {
    throw new Error(`GTIN must be 13 digits for EAN-13 (got "${gtin}")`);
  }
  const scale = opts.scale || 1;
  JsBarcode(els.barcodeCanvas, gtin, {
    format: "EAN13",
    displayValue: true,
    fontSize: Math.round(16 * scale),
    textMargin: Math.round(2 * scale),
    margin: Math.round(2 * scale),
    width: 2 * scale,
    height: Math.round(64 * scale),
    background: "#ffffff",
    lineColor: "#000000",
  });
}

/**
 * Wrap text to maxWidth.
 * Breaks on spaces; long tokens (Dual SKUs) also break after / or -, else mid-token.
 */
function wrapText(text, ctx, maxWidth, maxLines = Infinity) {
  const raw = String(text || "").split(/\s+/).filter(Boolean);
  if (!raw.length) return [];

  /** Split one oversized token into pieces that each fit maxWidth. */
  const splitToken = (token) => {
    if (ctx.measureText(token).width <= maxWidth) return [token];
    const out = [];
    let i = 0;
    while (i < token.length) {
      let lo = 1;
      let hi = token.length - i;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        if (ctx.measureText(token.slice(i, i + mid)).width <= maxWidth) lo = mid;
        else hi = mid - 1;
      }
      // Prefer cutting just after / or - within the fitted span
      let n = lo;
      const span = token.slice(i, i + lo);
      const sep = Math.max(span.lastIndexOf("/"), span.lastIndexOf("-"));
      if (sep >= Math.floor(lo * 0.4)) n = sep + 1;
      out.push(token.slice(i, i + n));
      i += n;
    }
    return out;
  };

  const tokens = raw.flatMap(splitToken);
  const lines = [];
  let current = "";

  const join = (a, b) => {
    if (!a) return b;
    // Keep SKU pieces glued (no space) when previous ended with separator
    if (/[/-]$/.test(a) || /^[/-]/.test(b)) return a + b;
    return `${a} ${b}`;
  };

  for (let i = 0; i < tokens.length; i++) {
    const word = tokens[i];
    const trial = join(current, word);
    if (!current || ctx.measureText(trial).width <= maxWidth) {
      current = trial;
      continue;
    }
    lines.push(current);
    current = word;
    if (lines.length >= maxLines) {
      current = tokens.slice(i).reduce((acc, t) => join(acc, t), "");
      break;
    }
  }
  if (current) lines.push(current);

  if (lines.length > maxLines) {
    return [
      ...lines.slice(0, maxLines - 1),
      lines.slice(maxLines - 1).reduce((acc, t) => join(acc, t), ""),
    ];
  }
  return lines;
}

/**
 * Rasterize one sticker using slots measured from template.pdf.
 * Icon above text (content column), vertical barcode on the right —
 * positions/sizes come from the PDF so editing the template updates output.
 */
function renderLabelBitmap(product, scale, icon) {
  const { content: c } = layout;
  const cell = layout.cells[0];
  const w = Math.ceil(cell.w * scale);
  const h = Math.ceil(cell.h * scale);
  const canvas = els.labelCanvas;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);

  const s = scale;
  const iconBox = c.icon || { x: 42, y: 7, w: 16, h: 20 };
  const bar = c.barcode || {
    x: cell.w - (c.barcodeRight || 9) - (c.barcodeW || 20),
    y: (cell.h - (c.barcodeH || 46)) / 2,
    w: c.barcodeW || 20,
    h: c.barcodeH || 46,
  };

  const textX = (c.textX ?? 8) * s;
  const textY = (c.textY ?? iconBox.y + iconBox.h + 2) * s;
  const textMaxW = (c.textMaxW ?? Math.max(20, bar.x - (c.textX ?? 8) - 3)) * s;
  let fontPx = (c.fontSize || 5.2) * s;
  let lineH = (c.lineHeight || 6) * s;
  const modelGap = (c.modelGap || 8) * s;
  const textBottomLimit = bar.y * s + bar.h * s;

  drawBarcode(product.gtin, { scale: Math.max(2, scale / 2) });

  const layoutText = (sizePx, lh) => {
    ctx.font = `700 ${sizePx}px Helvetica, Arial, sans-serif`;
    const desc = wrapText(product.description, ctx, textMaxW, 3);
    const descWide = desc.some((line) => ctx.measureText(line).width > textMaxW + 0.5);
    const model = wrapText(`Model: ${product.sku}`, ctx, textMaxW, 3);
    const modelWide = model.some((line) => ctx.measureText(line).width > textMaxW + 0.5);
    const blockH = desc.length * lh + modelGap + model.length * lh;
    return { desc, model, blockH, overflowW: descWide || modelWide };
  };

  let { desc, model, blockH, overflowW } = layoutText(fontPx, lineH);
  const minFont = Math.max(3.5 * s, (c.fontSize || 5.2) * s * 0.85);
  while ((textY + blockH > textBottomLimit || overflowW) && fontPx > minFont) {
    fontPx *= 0.94;
    lineH *= 0.94;
    ({ desc, model, blockH, overflowW } = layoutText(fontPx, lineH));
  }

  // Icon in measured box (contain)
  if (icon) {
    const ix = iconBox.x * s;
    const iy = iconBox.y * s;
    const iw = iconBox.w * s;
    const ih = iconBox.h * s;
    const natW = icon.width;
    const natH = icon.height;
    const fit = Math.min(iw / natW, ih / natH);
    const dw = natW * fit;
    const dh = natH * fit;
    ctx.drawImage(icon, ix + (iw - dw) / 2, iy + (ih - dh) / 2, dw, dh);
  }

  ctx.fillStyle = "#000";
  ctx.textBaseline = "top";
  ctx.font = `700 ${fontPx}px Helvetica, Arial, sans-serif`;
  let ty = textY;
  for (const line of desc) {
    ctx.fillText(line, textX, ty);
    ty += lineH;
  }
  ty = textY + desc.length * lineH + modelGap;
  for (const line of model) {
    ctx.fillText(line, textX, ty);
    ty += lineH;
  }

  // Barcode exactly in measured slot
  const bx = bar.x * s;
  const by = bar.y * s;
  const bw = bar.w * s;
  const bh = bar.h * s;
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.translate(bx + bw / 2, by + bh / 2);
  ctx.rotate(Math.PI / 2);
  ctx.drawImage(els.barcodeCanvas, -bh / 2, -bw / 2, bh, bw);
  ctx.restore();

  return canvas;
}

async function renderTemplateBackground(scale) {
  const pdfjs = window.pdfjsLib;
  if (!pdfjs) throw new Error("pdf.js failed to load");
  pdfjs.GlobalWorkerOptions.workerSrc =
    "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";

  const pdf = await pdfjs.getDocument({ data: layout.templateBytes.slice(0) }).promise;
  const page = await pdf.getPage(1);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  await page.render({ canvasContext: canvas.getContext("2d"), viewport }).promise;
  return canvas;
}

async function composeSheetPreview(product, scale) {
  const noFrames = removeFramesEnabled();
  let bg;
  if (noFrames) {
    bg = document.createElement("canvas");
    bg.width = Math.round(layout.page.w * scale);
    bg.height = Math.round(layout.page.h * scale);
    const ctx0 = bg.getContext("2d");
    ctx0.fillStyle = "#fff";
    ctx0.fillRect(0, 0, bg.width, bg.height);
  } else {
    bg = await renderTemplateBackground(scale);
  }

  const ctx = bg.getContext("2d");
  const icon = await loadIconForProduct(product);
  const labelBmp = renderLabelBitmap(product, scale, icon);
  const inset = noFrames ? 0 : layout.content.cutInset * scale;

  for (const cell of layout.cells) {
    const x = cell.x * scale;
    const y = (layout.page.h - cell.yTop) * scale;
    const w = cell.w * scale;
    const h = cell.h * scale;
    if (!noFrames) {
      ctx.fillStyle = "#fff";
      ctx.fillRect(x + inset, y + inset, w - inset * 2, h - inset * 2);
    }
    ctx.drawImage(
      labelBmp,
      inset,
      inset,
      Math.max(1, labelBmp.width - inset * 2),
      Math.max(1, labelBmp.height - inset * 2),
      x + inset,
      y + inset,
      Math.max(1, w - inset * 2),
      Math.max(1, h - inset * 2)
    );
  }
  return bg.toDataURL("image/png");
}

async function renderPreview(product) {
  sheetDataUrl = await composeSheetPreview(product, PREVIEW_SCALE);
  els.preview.classList.remove("empty");
  els.preview.innerHTML = "";
  const img = document.createElement("img");
  img.src = sheetDataUrl;
  img.alt = `A4 preview — ${product.sku}`;
  els.preview.appendChild(img);
}

function pdfFilename(product) {
  const base = (product.description || product.sku || "label")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "—")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "");
  return `${base || "label"}.pdf`;
}

function openExportDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(EXPORT_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(EXPORT_STORE)) {
        req.result.createObjectStore(EXPORT_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveExportDirHandle(handle) {
  const db = await openExportDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(EXPORT_STORE, "readwrite");
    tx.objectStore(EXPORT_STORE).put(handle, EXPORT_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function loadExportDirHandle() {
  try {
    const db = await openExportDb();
    const handle = await new Promise((resolve, reject) => {
      const tx = db.transaction(EXPORT_STORE, "readonly");
      const req = tx.objectStore(EXPORT_STORE).get(EXPORT_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return handle || null;
  } catch {
    return null;
  }
}

async function ensureExportPermission(handle) {
  const opts = { mode: "readwrite" };
  if ((await handle.queryPermission(opts)) === "granted") return true;
  return (await handle.requestPermission(opts)) === "granted";
}

const canPickExportFolder = typeof window.showDirectoryPicker === "function";

function downloadBlob(filename, blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

async function pickExportFolder() {
  if (!canPickExportFolder) {
    setStatus(
      "Safari can’t pick a folder — PDF will download (put it in export/ yourself, or use Chrome)."
    );
    return null;
  }
  const handle = await window.showDirectoryPicker({
    id: "barcode-export",
    mode: "readwrite",
  });
  exportDir = handle;
  await saveExportDirHandle(handle);
  setStatus(`Export folder: ${handle.name}`);
  return handle;
}

async function writePdfToExportFolder(filename, blob) {
  if (!canPickExportFolder) return null;

  if (!exportDir) exportDir = await loadExportDirHandle();
  if (exportDir && !(await ensureExportPermission(exportDir))) {
    exportDir = null;
  }
  if (!exportDir) {
    exportDir = await pickExportFolder();
  }
  if (!exportDir) return null;

  const fileHandle = await exportDir.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
  return exportDir.name;
}

async function savePdfBlob(filename, blob) {
  if (canPickExportFolder) {
    try {
      const folderName = await writePdfToExportFolder(filename, blob);
      if (folderName) return { mode: "folder", folderName };
    } catch (err) {
      if (err?.name === "AbortError") throw err;
    }
  }
  downloadBlob(filename, blob);
  return { mode: "download" };
}

/** Build one A4 PDF (Uint8Array) for a product. */
async function buildPdfBytes(product) {
  const { PDFDocument } = PDFLib;
  const noFrames = removeFramesEnabled();
  const pdfDoc = noFrames
    ? await PDFDocument.create()
    : await PDFDocument.load(layout.templateBytes.slice(0));

  const page = noFrames
    ? pdfDoc.addPage([layout.page.w, layout.page.h])
    : pdfDoc.getPages()[0];

  if (noFrames) {
    page.drawRectangle({
      x: 0,
      y: 0,
      width: layout.page.w,
      height: layout.page.h,
      color: PDFLib.rgb(1, 1, 1),
      borderWidth: 0,
    });
  }

  const icon = await loadIconForProduct(product);
  const labelBmp = renderLabelBitmap(product, LABEL_PRINT_SCALE, icon);
  // PNG keeps sharp barcode edges for laser/inkjet print
  const dataUrl = labelBmp.toDataURL("image/png");
  const raw = atob(dataUrl.split(",")[1]);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const pngImage = await pdfDoc.embedPng(bytes);

  const inset = noFrames ? 0 : layout.content.cutInset;
  for (const cell of layout.cells) {
    if (!noFrames) {
      page.drawRectangle({
        x: cell.x + inset,
        y: cell.yBottom + inset,
        width: cell.w - inset * 2,
        height: cell.h - inset * 2,
        color: PDFLib.rgb(1, 1, 1),
        borderWidth: 0,
      });
    }
    page.drawImage(pngImage, {
      x: cell.x + inset,
      y: cell.yBottom + inset,
      width: cell.w - inset * 2,
      height: cell.h - inset * 2,
    });
  }

  return pdfDoc.save();
}

function zipFilename(batch) {
  const device = (batch[0]?.device || "labels").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "—");
  const color =
    els.color.value === ALL_VALUE ? "All-colors" : batch[0]?.color || "color";
  const facePart =
    batch[0]?.hasFace
      ? els.face.value === ALL_VALUE
        ? "-All-faces"
        : batch[0]?.face
          ? `-${batch[0].face}`
          : ""
      : "";
  return `${device}-${color}${facePart}-${batch.length}pdfs.zip`
    .replace(/\s+/g, " ")
    .trim();
}

async function generatePdf() {
  if (!selectedBatch.length || !layout) return;
  els.generate.disabled = true;

  const batch = selectedBatch.slice();
  const asZip = batch.length > 1;

  setStatus(
    asZip
      ? `Generating ${batch.length} PDFs → zip…`
      : "Generating A4 PDF from template…"
  );

  try {
    if (!asZip) {
      const product = batch[0];
      const pdfBytes = await buildPdfBytes(product);
      const filename = pdfFilename(product);
      const blob = new Blob([pdfBytes], { type: "application/pdf" });
      const result = await savePdfBlob(filename, blob);
      const where =
        result.mode === "folder"
          ? `in ${result.folderName}/`
          : "(downloads)";
      setStatus(`Saved ${filename} ${where}`);
      await renderPreview(product);
      return;
    }

    if (typeof JSZip === "undefined") {
      throw new Error("JSZip failed to load — cannot build zip.");
    }

    const zip = new JSZip();
    const usedNames = new Set();

    for (let i = 0; i < batch.length; i++) {
      const product = batch[i];
      setStatus(`Generating ${i + 1}/${batch.length}: ${product.sku}…`);
      const pdfBytes = await buildPdfBytes(product);
      let name = pdfFilename(product);
      if (usedNames.has(name)) {
        const base = name.replace(/\.pdf$/i, "");
        let n = 2;
        while (usedNames.has(`${base}-${n}.pdf`)) n += 1;
        name = `${base}-${n}.pdf`;
      }
      usedNames.add(name);
      zip.file(name, pdfBytes);
    }

    setStatus(`Packing ${batch.length} PDFs into zip…`);
    const zipBlob = await zip.generateAsync({
      type: "blob",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
    });
    const zname = zipFilename(batch);
    const result = await savePdfBlob(zname, zipBlob);
    const where =
      result.mode === "folder" ? `in ${result.folderName}/` : "(downloads)";
    setStatus(`Saved ${zname} (${batch.length} PDFs) ${where}`);
    await renderPreview(batch[0]);
  } catch (err) {
    if (err?.name === "AbortError") {
      setStatus("Save cancelled.");
    } else {
      console.error(err);
      setStatus(err.message || String(err), true);
    }
  } finally {
    els.generate.disabled = !selectedBatch.length;
  }
}

async function init() {
  try {
    setStatus("Loading template.pdf…");
    if (canPickExportFolder) {
      exportDir = await loadExportDirHandle();
    } else if (els.pickExport) {
      els.pickExport.hidden = true;
    }

    const [tpl, csvText] = await Promise.all([
      loadTemplateLayout(),
      fetch(CSV_URL).then((r) => {
        if (!r.ok) throw new Error(`Could not load ${CSV_URL} (${r.status})`);
        return r.text();
      }),
    ]);

    layout = tpl;
    window.__layout = tpl;
    products = parseCsv(csvText).map(normalizeProduct);

    if (!products.length) {
      setStatus("CSV has no products.", true);
      return;
    }

    els.device.addEventListener("change", () => refreshFilters());
    els.color.addEventListener("change", () => refreshFilters());
    els.face.addEventListener("change", () => refreshFilters());
    els.removeFrames?.addEventListener("change", () => {
      if (selected) {
        renderPreview(selected).catch((err) => {
          console.error(err);
          setStatus(err.message || String(err), true);
        });
      }
    });
    els.generate.addEventListener("click", () => generatePdf());
    if (canPickExportFolder) {
      els.pickExport?.addEventListener("click", () => {
        pickExportFolder().catch((err) => {
          if (err?.name !== "AbortError") {
            setStatus(err.message || String(err), true);
          }
        });
      });
    }

    refreshFilters({ preserve: false });
  } catch (err) {
    console.error(err);
    setStatus(
      `${err.message || err} — open /generator/ via any static server from project root.`,
      true
    );
  }
}

init();
