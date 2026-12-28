# Barcode Labels

Generate **single-label PDFs** (ribbon / tape printers) for Altruist products from `import/product-list.csv`.

**Live:** [https://positivecrash.github.io/cyberpunks-shop-barcodes/generator/](https://positivecrash.github.io/cyberpunks-shop-barcodes/generator/)

## Label types

| Type | Stock | Size | Layout |
|------|--------|------|--------|
| **Device** | 3M 7818 Silver | 45.8×21.2 mm · R2 | Compliance (model, S/N, FCC ID line, CE/RoHS/WEEE marks) |
| **Box** | 3M 7815 White | 50×30 mm · R2 | Icon + description + vertical EAN-13 |

Each PDF page is exactly one sticker at the physical size above (not A4).

Box content slots are measured from `import/template.pdf` and scaled into the 50×30 mm cell.

## Local

```bash
python3 -m http.server 8765
```

Open [http://127.0.0.1:8765/generator/](http://127.0.0.1:8765/generator/).

## Data

| Path | Role |
|------|------|
| `import/product-list.csv` | Products, GTIN, SKU |
| `import/template.pdf` | Sample label slots for box layout |
| `import/icons/` | Device icons |
| `import/marks/` | CE / RoHS / FCC / WEEE artwork |
