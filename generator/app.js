/* Single-label PDF for ribbon printers — device (compliance) + box (barcode) */

const CSV_URL = "../import/product-list.csv";
const ICONS_DIR = "../import/icons/";
const MARKS_DIR = "../import/marks/";
/** CSV "Enjoy" → icon file "Cute" */
const FACE_ICON_ALIAS = { Enjoy: "Cute" };
/** Print raster: ~10 px/pt ≈ 720 dpi */
const LABEL_PRINT_SCALE = 10;
const EXPORT_DB = "barcode-labels";
const EXPORT_STORE = "handles";
const EXPORT_KEY = "exportDir";
const ALL_VALUE = "__all__";
/** mm → PDF points */
const MM = 72 / 25.4;
/** Preview zoom for a single sticker */
const LABEL_PREVIEW_SCALE = 8;

/**
 * Physical sticker presets from print shop:
 * device = 3M 7818 Silver, box = 3M 7815 White
 */
const LABEL_TYPES = {
  device: {
    id: "device",
    material: "3M 7818 Silver",
    wMm: 45.8,
    hMm: 21.2,
    rMm: 2,
    layout: "compliance",
  },
  box: {
    id: "box",
    material: "3M 7815 White",
    wMm: 50,
    hMm: 30,
    rMm: 2,
    layout: "barcode",
  },
};

/** Shared compliance copy (Altruist / ESP32-C6 line) */
const DEVICE_COMPLIANCE = {
  input: "5V DC 1A",
  company: "Pinout Limited",
  origin: "Made in Cyprus",
  fccId: "2AC7Z-ESPC6WROOM1",
};

const els = {
  labelType: document.getElementById("label-type"),
  device: document.getElementById("device"),
  color: document.getElementById("color"),
  face: document.getElementById("face"),
  faceField: document.getElementById("face-field"),
  generate: document.getElementById("generate"),
  pickExport: document.getElementById("pick-export"),
  uploadCsv: document.getElementById("upload-csv"),
  downloadCsv: document.getElementById("download-csv"),
  csvFile: document.getElementById("csv-file"),
  status: document.getElementById("status"),
  sheetMeta: document.getElementById("sheet-meta"),
  preview: document.getElementById("preview"),
  barcodeCanvas: document.getElementById("barcode-canvas"),
  sheetCanvas: document.getElementById("sheet-canvas"),
  labelCanvas: document.getElementById("label-canvas"),
};

/** @type {Awaited<ReturnType<typeof loadTemplateLayout>> | null} */
let layout = null;
/** @type {{ page: {w:number,h:number}, cells: Array<{x:number,yTop:number,yBottom:number,w:number,h:number,r?:number}>, cols: number, rows: number }} */
let sheet = null;
/** @type {Product[]} */
let products = [];
/** Raw CSV currently loaded (for download). */
let currentCsvText = "";
/** @type {Product | null} */
let selected = null;
/** @type {Map<string, HTMLImageElement | null>} */
const iconCache = new Map();
/** @type {Map<string, HTMLImageElement | null>} */
const markCache = new Map();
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
 *   tagline: string,
 *   color: string,
 *   face: string | null,
 *   hasFace: boolean,
 * }} Product
 */

function setStatus(text, isError = false) {
  els.status.textContent = text;
  els.status.classList.toggle("error", isError);
}

function activeLabelType() {
  return LABEL_TYPES[els.labelType?.value] || LABEL_TYPES.box;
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
  const face = urbanEmotion || parts[3] || null;
  const hasFace = Boolean(face);

  // Product Description: Device — Tagline — Color — Face
  const tagline = parts[1] && parts[1] !== urbanColor && parts[1] !== face ? parts[1] : "";

  return {
    description,
    brand: row["Brand Name"] || "",
    size: row["Size"] || "",
    weight: row["Weight"] || "",
    sku: row["Internal SKU"] || "",
    gtin: (row["GTIN"] || "").replace(/\D/g, ""),
    device,
    tagline,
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

/** One label page sized to the selected stock (ribbon printer). */
function rebuildSheet() {
  const preset = activeLabelType();
  const w = preset.wMm * MM;
  const h = preset.hMm * MM;
  const r = preset.rMm * MM;
  sheet = {
    page: { w, h },
    cells: [{ x: 0, yTop: h, yBottom: 0, w, h, r }],
    cols: 1,
    rows: 1,
  };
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

  rebuildSheet();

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
  els.generate.disabled = !selectedBatch.length || !sheet;
  sheetDataUrl = null;

  const type = activeLabelType();

  if (!selected) {
    setStatus("No product matches the current filters.");
    els.sheetMeta.textContent = "";
    els.generate.textContent = "Generate label";
    els.preview.classList.add("empty");
    els.preview.textContent = "Select a product";
    return;
  }

  const multi = selectedBatch.length > 1;
  els.generate.textContent = multi
    ? `Generate ${selectedBatch.length} labels`
    : "Generate label";
  els.sheetMeta.textContent =
    `· ${type.id} · ${type.wMm}×${type.hMm} mm · ${type.material}` +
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
      ? `${type.material} · ${selected.device} · ${colorLabel}${faceLabel} · ${selectedBatch.length} PDFs`
      : `${type.material} · ${selected.device} · ${selected.color}` +
          (selected.face ? ` · ${selected.face}` : "") +
          (type.layout === "barcode" ? ` · GTIN ${selected.gtin}` : "")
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

/** Crop mark PNG to opaque ink (drop transparent / near-white padding). */
function trimMarkToInk(img) {
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  const src = document.createElement("canvas");
  src.width = w;
  src.height = h;
  const sctx = src.getContext("2d", { willReadFrequently: true });
  sctx.drawImage(img, 0, 0);
  const { data } = sctx.getImageData(0, 0, w, h);
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let px = 0; px < w; px++) {
      const i = (y * w + px) * 4;
      if (data[i + 3] < 12) continue;
      if (data[i] > 245 && data[i + 1] > 245 && data[i + 2] > 245) continue;
      if (px < minX) minX = px;
      if (y < minY) minY = y;
      if (px > maxX) maxX = px;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return img;
  const tw = maxX - minX + 1;
  const th = maxY - minY + 1;
  const out = document.createElement("canvas");
  out.width = tw;
  out.height = th;
  out.getContext("2d").drawImage(src, minX, minY, tw, th, 0, 0, tw, th);
  return out;
}

async function loadMark(name) {
  const url = `${MARKS_DIR}${name}.png`;
  if (markCache.has(url)) return markCache.get(url);
  try {
    const img = await loadImage(url);
    const trimmed = trimMarkToInk(img);
    markCache.set(url, trimmed);
    return trimmed;
  } catch (err) {
    console.warn(err);
    markCache.set(url, null);
    return null;
  }
}

function drawBarcode(gtin, opts = {}) {
  if (!/^\d{13}$/.test(gtin)) {
    throw new Error(`GTIN must be 13 digits for EAN-13 (got "${gtin}")`);
  }
  const scale = opts.scale || 1;
  // Tall bars + tight margins so after rotate most of the strip is bars (not digits)
  JsBarcode(els.barcodeCanvas, gtin, {
    format: "EAN13",
    displayValue: true,
    fontSize: Math.round(12 * scale),
    textMargin: Math.round(1 * scale),
    margin: Math.round(1 * scale),
    width: 2.2 * scale,
    height: Math.round(90 * scale),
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

/** Model line for device stickers: ES-ALTRUIST-URB-1-BAGR-SML → ES-ALTRUIST-URB-1 */
function deviceModelSku(sku) {
  let s = String(sku || "");
  s = s.replace(/-(SML|DED|ENJ|CUT)$/i, "");
  s = s.replace(/-U\/[A-Z0-9]+$/i, "");
  s = s.replace(/-[A-Z]{3,5}$/i, "");
  return s || sku;
}

/**
 * Box barcode target (vertical / ladder on 50×30 mm):
 * After 90° rotate, EAN symbol WIDTH → slot height, bar HEIGHT → slot width.
 * GS1 EAN-13 80% min ≈ 29.83×18.28 mm (retail). Label is only 30 mm tall, so we
 * use nearly full height (~28 mm ≈ 80%) and truncate bar height to ≥12 mm
 * (GS1 allows truncating height before shrinking width). Good for handheld
 * warehouse scanners (Amazon receiving); full 150% warehouse size won't fit.
 */
const BOX_BARCODE = {
  scanLenMm: 26, // slightly under full height — room for crooked print
  barHeightMm: 11.5, // strip thickness (truncated bar height)
  rightPadMm: 1.8,
  topPadMm: 2,
};

/**
 * Map template.pdf content slots into the active box cell size,
 * then enlarge the barcode band to Amazon/GS1-friendly minimums.
 */
function boxSlotsInCell(cell) {
  const src = layout?.cells?.[0];
  const c = layout?.content;

  // Force scannable barcode band first
  const barW = BOX_BARCODE.barHeightMm * MM;
  const barH = Math.min(cell.h - BOX_BARCODE.topPadMm * MM * 2, BOX_BARCODE.scanLenMm * MM);
  const barX = cell.w - BOX_BARCODE.rightPadMm * MM - barW;
  const barY = (cell.h - barH) / 2;
  const contentRight = barX - 2 * MM;

  if (!src || !c) {
    return {
      icon: { x: cell.w * 0.26, y: cell.h * 0.04, w: cell.w * 0.2, h: cell.h * 0.36 },
      textX: cell.w * 0.05,
      textY: cell.h * 0.42,
      textMaxW: Math.max(20, contentRight - cell.w * 0.05),
      fontSize: cell.h * 0.08,
      lineHeight: cell.h * 0.095,
      modelGap: cell.h * 0.1,
      barcode: { x: barX, y: barY, w: barW, h: barH },
    };
  }

  const contentW = Math.max(40, contentRight);
  const sx = contentW / src.w;
  const sy = cell.h / src.h;
  const icon = c.icon || { x: 42, y: 7, w: 16, h: 20 };
  const iconScale = 1.45;

  return {
    icon: {
      x: icon.x * sx - (icon.w * sx * (iconScale - 1)) / 2,
      y: Math.max(1.2 * MM, icon.y * sy * 0.7),
      w: icon.w * sx * iconScale,
      h: icon.h * sy * iconScale,
    },
    textX: (c.textX ?? 8) * sx,
    textY: (c.textY ?? 29) * sy,
    textMaxW: Math.max(20, contentRight - (c.textX ?? 8) * sx),
    fontSize: (c.fontSize || 5.1) * sy,
    lineHeight: (c.lineHeight || 6.2) * sy,
    modelGap: (c.modelGap || 8.2) * sy,
    barcode: { x: barX, y: barY, w: barW, h: barH },
  };
}

/** Labeled meta rows for Box: Color / Face / Model. */
function boxMetaFields(product) {
  /** @type {Array<{ label: string, value: string }>} */
  const fields = [];
  if (product.color) fields.push({ label: "Color:", value: String(product.color) });
  if (product.face) fields.push({ label: "Face:", value: String(product.face) });
  if (product.sku) fields.push({ label: "Model:", value: String(product.sku) });
  return fields;
}

/** Join wrapText lines back into a single string (preserves -/ breaks). */
function joinWrappedLines(lines) {
  return lines.reduce((acc, t) => {
    if (!acc) return t;
    if (/[/-]$/.test(acc) || /^[/-]/.test(t)) return acc + t;
    return `${acc} ${t}`;
  }, "");
}

/**
 * Bold label + normal value.
 * First value line fits after the label; further lines use full maxW.
 * (Do not call wrapText with maxLines=1 — it merges overflow back into one fat line.)
 */
function layoutLabeledField(ctx, label, value, sizePx, maxW, maxLines = 3) {
  const labelFont = `700 ${sizePx}px Helvetica, Arial, sans-serif`;
  const valueFont = `400 ${sizePx}px Helvetica, Arial, sans-serif`;
  ctx.font = labelFont;
  const labelW = ctx.measureText(`${label} `).width;
  ctx.font = valueFont;
  const text = String(value || "");
  const firstMax = Math.max(4, maxW - labelW);

  const wrappedForFirst = wrapText(text, ctx, firstMax, Infinity);
  const first = wrappedForFirst[0] || "";
  const rest = joinWrappedLines(wrappedForFirst.slice(1));
  const more = rest
    ? wrapText(rest, ctx, maxW, Math.max(1, maxLines - 1))
    : [];
  const valueLines = (first ? [first, ...more] : more).slice(0, maxLines);
  if (!valueLines.length) valueLines.push("");

  const wide = valueLines.some((ln, i) => {
    const avail = i === 0 ? firstMax : maxW;
    return ctx.measureText(ln).width > avail + 0.5;
  });

  return { label, labelW, valueLines, lineCount: valueLines.length, wide };
}

function drawLabeledField(ctx, x, y, field, sizePx, lineH) {
  const labelFont = `700 ${sizePx}px Helvetica, Arial, sans-serif`;
  const valueFont = `400 ${sizePx}px Helvetica, Arial, sans-serif`;
  let ty = y;
  field.valueLines.forEach((line, i) => {
    if (i === 0) {
      ctx.font = labelFont;
      ctx.fillText(field.label, x, ty);
      ctx.font = valueFont;
      ctx.fillText(line, x + field.labelW, ty);
    } else {
      ctx.font = valueFont;
      ctx.fillText(line, x, ty);
    }
    ty += lineH;
  });
  return ty;
}

/** Box sticker: bold device title, tagline, then Color/Face/Model rows. */
function renderBoxLabelBitmap(product, scale, icon) {
  const cell = sheet.cells[0];
  const slots = boxSlotsInCell(cell);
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
  const bar = slots.barcode;
  const padL = 1.8 * MM * s;
  const padY = 1.6 * MM * s;
  const iconH = Math.min(h * 0.52, slots.icon.h * s * 0.98, 12 * MM * s);
  const iconW = iconH * 0.95;
  const gapIconText = 1.6 * MM * s;
  const textX = padL + iconW + gapIconText;
  const textMaxW = Math.max(12 * s, bar.x * s - 2 * MM * s - textX);
  let fontPx = Math.max(4.8 * s, slots.fontSize * s);
  let lineH = Math.max(fontPx * 1.18, slots.lineHeight * s);
  const titleScale = 1.1;
  const tagScale = 0.72;
  const metaScale = 0.68;
  const metaGap = Math.max(fontPx * 0.28, slots.modelGap * s * 0.28);
  const textBottomLimit = h - padY;
  const titleText = String(product.device || "").trim();
  const taglineText = String(product.tagline || "").trim();
  const metaFields = boxMetaFields(product);

  drawBarcode(product.gtin, { scale: Math.max(3, scale * 0.7) });

  const layoutText = (sizePx, lh) => {
    const titlePx = sizePx * titleScale;
    const tagPx = sizePx * tagScale;
    ctx.font = `900 ${titlePx}px Helvetica, Arial, sans-serif`;
    const title = wrapText(titleText, ctx, textMaxW, 2);
    const titleWide = title.some((line) => ctx.measureText(line).width > textMaxW + 0.5);

    ctx.font = `400 ${tagPx}px Helvetica, Arial, sans-serif`;
    const tagline = taglineText ? wrapText(taglineText, ctx, textMaxW, 2) : [];
    const tagWide = tagline.some((line) => ctx.measureText(line).width > textMaxW + 0.5);

    const metaPx = sizePx * metaScale;
    const metaLh = lh * metaScale;
    const meta = metaFields.map((f) =>
      layoutLabeledField(ctx, f.label, f.value, metaPx, textMaxW, 3)
    );
    const metaWide = meta.some((m) => m.wide);

    const titleH = title.length * lh * titleScale;
    const tagH = tagline.length ? tagline.length * lh * tagScale : 0;
    const gap1 = tagline.length || meta.length ? lh * 0.18 : 0;
    const gap2 = tagline.length && meta.length ? metaGap : 0;
    const metaH = meta.reduce((sum, m) => sum + m.lineCount * metaLh, 0);
    const blockH = titleH + gap1 + tagH + gap2 + metaH;
    return {
      title,
      tagline,
      meta,
      titleH,
      tagH,
      metaH,
      gap1,
      gap2,
      blockH,
      overflowW: titleWide || tagWide || metaWide,
    };
  };

  let laid = layoutText(fontPx, lineH);
  const minFont = Math.max(3.4 * s, slots.fontSize * s * 0.7);
  while ((laid.blockH > textBottomLimit - padY || laid.overflowW) && fontPx > minFont) {
    fontPx *= 0.94;
    lineH *= 0.94;
    laid = layoutText(fontPx, lineH);
  }

  const { title, tagline, meta, titleH, tagH, metaH, gap1, gap2, blockH } = laid;
  const textTop = Math.max(padY, (h - blockH) / 2);
  const headH = titleH + gap1 + tagH;

  if (icon) {
    const fit = Math.min(iconW / icon.width, iconH / icon.height);
    const dw = icon.width * fit;
    const dh = icon.height * fit;
    const ix = padL + (iconW - dw) / 2;
    const iy = textTop + Math.max(0, (headH - dh) / 2);
    ctx.drawImage(icon, ix, iy, dw, dh);
  }

  ctx.fillStyle = "#000";
  ctx.textBaseline = "top";
  let ty = textTop;

  const titlePx = fontPx * titleScale;
  ctx.font = `900 ${titlePx}px Helvetica, Arial, sans-serif`;
  for (const line of title) {
    ctx.fillText(line, textX, ty);
    ctx.lineWidth = Math.max(0.5, titlePx * 0.04);
    ctx.strokeText(line, textX, ty);
    ty += lineH * titleScale;
  }

  ty += gap1;
  const tagPx = fontPx * tagScale;
  ctx.font = `400 ${tagPx}px Helvetica, Arial, sans-serif`;
  for (const line of tagline) {
    ctx.fillText(line, textX, ty);
    ty += lineH * tagScale;
  }

  ty += gap2;
  const metaPx = fontPx * metaScale;
  const metaLh = lineH * metaScale;
  for (const row of meta) {
    ty = drawLabeledField(ctx, textX, ty, row, metaPx, metaLh);
  }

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

/** Device sticker: compliance layout (screenshot 2) at 45.8×21.2 mm. */
async function renderDeviceLabelBitmap(product, scale) {
  const cell = sheet.cells[0];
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
  const padX = 2.0 * MM * s;
  const padY = 1.4 * MM * s;
  const gap = 1.8 * MM * s;
  const title = String(product.device || "ALTRUIST").toUpperCase();
  const model = deviceModelSku(product.sku);

  const lines = [
    { text: title, weight: 900, title: true },
    { text: `Model: ${model}`, weight: 700 },
    { text: "S/N:", weight: 700 },
    { text: `Input: ${DEVICE_COMPLIANCE.input}`, weight: 700 },
    { text: DEVICE_COMPLIANCE.company, weight: 700 },
    { text: DEVICE_COMPLIANCE.origin, weight: 700 },
    { text: `Contains FCC ID: ${DEVICE_COMPLIANCE.fccId}`, weight: 700 },
  ];

  // Marks take ~30% on the right; text must never enter that band
  const marksColW = w * 0.3;
  const textMaxW = w - padX * 2 - marksColW - gap;
  let fontPx = Math.min(h * 0.088, 2.2 * MM * s);
  let lineH = fontPx * 1.14;
  const titleScale = 1.18;

  const measureLine = (line, bodyPx) => {
    const size = line.title ? bodyPx * titleScale : bodyPx;
    ctx.font = `${line.weight} ${size}px Helvetica, Arial, sans-serif`;
    return ctx.measureText(line.text).width;
  };

  const measureMax = (sizePx) =>
    Math.max(...lines.map((l) => measureLine(l, sizePx)));

  const blockHeight = (sizePx, lh) => {
    let hSum = 0;
    for (const line of lines) {
      hSum += line.title ? lh * titleScale : lh;
    }
    return hSum;
  };

  while (
    (measureMax(fontPx) > textMaxW || blockHeight(fontPx, lineH) > h - padY * 2) &&
    fontPx > 1.35 * MM * s
  ) {
    fontPx *= 0.94;
    lineH = fontPx * 1.14;
  }

  const usedTextW = measureMax(fontPx);
  const textRight = padX + usedTextW;
  // Marks start after the longest text line + gap (never over FCC ID)
  const markAreaX = Math.min(
    w - padX - marksColW,
    Math.max(textRight + gap, w * 0.62)
  );
  const markAreaW = w - padX - markAreaX;
  // Keep marks above the "Contains FCC ID" line
  const blockH = blockHeight(fontPx, lineH);
  const textTop = padY + Math.max(0, (h - padY * 2 - blockH) / 2);
  let fccTop = textTop;
  for (let i = 0; i < lines.length - 1; i++) {
    fccTop += lines[i].title ? lineH * titleScale : lineH;
  }
  // Marks grid height: sit in the band above FCC ID, centered on the text block
  const marksBottom = Math.max(padY + h * 0.42, fccTop - 0.4 * MM * s);
  const markAreaH = Math.min(marksBottom - padY, h * 0.55, blockH * 0.92);
  let markAreaY = textTop + blockH / 2 - markAreaH / 2;
  if (markAreaY < padY) markAreaY = padY;
  if (markAreaY + markAreaH > marksBottom) {
    markAreaY = Math.max(padY, marksBottom - markAreaH);
  }

  ctx.fillStyle = "#000";
  ctx.textBaseline = "top";
  let ty = textTop;
  for (const line of lines) {
    const size = line.title ? fontPx * titleScale : fontPx;
    ctx.font = `${line.weight} ${size}px Helvetica, Arial, sans-serif`;
    ctx.fillText(line.text, padX, ty);
    // Extra stroke so title reads clearly bold on print
    if (line.title) {
      ctx.lineWidth = Math.max(0.6, size * 0.045);
      ctx.strokeText(line.text, padX, ty);
    }
    ty += line.title ? lineH * titleScale : lineH;
  }

  const cellW = markAreaW / 2;
  const cellH = markAreaH / 2;
  // Shared vertical (column) and horizontal (row) centerlines
  const colCenterX = [markAreaX + cellW * 0.5, markAreaX + cellW * 1.5];
  const rowCenterY = [markAreaY + cellH * 0.5, markAreaY + cellH * 1.5];

  // CE | RoHS / WEEE. No FCC logo until there is an SDoC; the FCC ID line stays.
  const [ce, rohs, weee] = await Promise.all([
    loadMark("ce"),
    loadMark("rohs"),
    loadMark("weee"),
  ]);
  const marks = [
    [ce, rohs],
    [weee],
  ];

  for (let row = 0; row < marks.length; row++) {
    for (let col = 0; col < marks[row].length; col++) {
      const img = marks[row][col];
      if (!img) continue;
      const centerX =
        marks[row].length === 1 ? markAreaX + markAreaW / 2 : colCenterX[col];
      const iw = img.width;
      const ih = img.height;
      const isRohs = row === 0 && col === 1;
      const isCe = row === 0 && col === 0;
      // Uniform cell fit; RoHS slightly larger, CE slightly smaller
      const boxW = cellW * (isRohs ? 0.92 : isCe ? 0.72 : 0.7);
      const boxH = cellH * (isRohs ? 0.78 : 0.72);
      const markFit = Math.min(boxW / iw, boxH / ih);
      const dw = iw * markFit;
      const dh = ih * markFit;
      ctx.drawImage(
        img,
        centerX - dw / 2,
        rowCenterY[row] - dh / 2,
        dw,
        dh
      );
    }
  }

  return canvas;
}

async function renderLabelBitmap(product, scale, icon) {
  if (activeLabelType().layout === "compliance") {
    return renderDeviceLabelBitmap(product, scale);
  }
  return renderBoxLabelBitmap(product, scale, icon);
}

/** One sticker canvas at the given scale (shared by preview + PDF). */
async function composeLabelCanvas(product, scale) {
  const icon = await loadIconForProduct(product);
  return renderLabelBitmap(product, scale, icon);
}

async function renderPreview(product) {
  const type = activeLabelType();
  const canvas = await composeLabelCanvas(product, LABEL_PREVIEW_SCALE);
  // Clip to R2 so preview matches physical sticker corners
  const out = document.createElement("canvas");
  out.width = canvas.width;
  out.height = canvas.height;
  const ctx = out.getContext("2d");
  const rr = type.rMm * MM * LABEL_PREVIEW_SCALE;
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(0, 0, out.width, out.height, rr);
  } else {
    ctx.rect(0, 0, out.width, out.height);
  }
  ctx.clip();
  ctx.drawImage(canvas, 0, 0);
  // Soft outline so rounded edge is visible on dark UI
  ctx.strokeStyle = "rgba(0,0,0,0.28)";
  ctx.lineWidth = Math.max(1, LABEL_PREVIEW_SCALE * 0.35);
  ctx.stroke();

  sheetDataUrl = out.toDataURL("image/png");
  els.preview.classList.remove("empty");
  els.preview.innerHTML = "";
  const img = document.createElement("img");
  img.className = "label-preview";
  img.src = sheetDataUrl;
  img.alt = `Label preview — ${product.sku}`;
  els.preview.appendChild(img);
}

function pdfFilename(product) {
  const type = activeLabelType().id;
  const base = (product.description || product.sku || "label")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "—")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "");
  return `${type}-${base || "label"}.pdf`;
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

/** Build one single-label PDF (page = sticker size in points). */
async function buildPdfBytes(product) {
  const { PDFDocument } = PDFLib;
  const type = activeLabelType();
  const pageW = type.wMm * MM;
  const pageH = type.hMm * MM;
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([pageW, pageH]);

  const labelCanvas = await composeLabelCanvas(product, LABEL_PRINT_SCALE);
  const dataUrl = labelCanvas.toDataURL("image/png");
  const raw = atob(dataUrl.split(",")[1]);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const pngImage = await pdfDoc.embedPng(bytes);

  page.drawImage(pngImage, {
    x: 0,
    y: 0,
    width: pageW,
    height: pageH,
  });

  return pdfDoc.save();
}

function zipFilename(batch) {
  const type = activeLabelType().id;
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
  return `${type}-${device}-${color}${facePart}-${batch.length}pdfs.zip`
    .replace(/\s+/g, " ")
    .trim();
}

async function generatePdf() {
  if (!selectedBatch.length || !sheet) return;
  els.generate.disabled = true;

  const batch = selectedBatch.slice();
  const asZip = batch.length > 1;

  setStatus(
    asZip
      ? `Generating ${batch.length} label PDFs → zip…`
      : "Generating label PDF…"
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

function applyCsvText(csvText, sourceLabel = "CSV") {
  const next = parseCsv(csvText).map(normalizeProduct);
  if (!next.length) {
    throw new Error(`${sourceLabel} has no product rows.`);
  }
  const missing = next.filter((p) => !p.device || !p.sku);
  if (missing.length === next.length) {
    throw new Error(
      `${sourceLabel}: need Product Description and Internal SKU columns.`
    );
  }
  currentCsvText = csvText;
  products = next;
  rebuildSheet();
  refreshFilters({ preserve: false });
  setStatus(`Loaded ${products.length} products from ${sourceLabel}`);
}

async function onUploadCsvFile(file) {
  if (!file) return;
  const text = await file.text();
  applyCsvText(text, file.name || "uploaded CSV");
}

function downloadCurrentCsv(ev) {
  ev?.preventDefault();
  if (!currentCsvText) {
    setStatus("No product list loaded.", true);
    return;
  }
  const blob = new Blob([currentCsvText], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "product-list.csv";
  a.click();
  URL.revokeObjectURL(url);
}

async function init() {
  try {
    setStatus("Loading…");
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
    currentCsvText = csvText;
    products = parseCsv(csvText).map(normalizeProduct);
    rebuildSheet();

    if (!products.length) {
      setStatus("CSV has no products.", true);
      return;
    }

    els.labelType.addEventListener("change", () => refreshFilters());
    els.device.addEventListener("change", () => refreshFilters());
    els.color.addEventListener("change", () => refreshFilters());
    els.face.addEventListener("change", () => refreshFilters());
    els.generate.addEventListener("click", () => generatePdf());
    els.downloadCsv?.addEventListener("click", downloadCurrentCsv);
    els.uploadCsv?.addEventListener("click", () => els.csvFile?.click());
    els.csvFile?.addEventListener("change", () => {
      const file = els.csvFile.files?.[0];
      onUploadCsvFile(file).catch((err) => {
        console.error(err);
        setStatus(err.message || String(err), true);
      });
      els.csvFile.value = "";
    });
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
