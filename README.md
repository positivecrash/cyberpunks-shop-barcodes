# Barcode Labels

Generate A4 sticker sheets (EAN-13) for Altruist products from `import/product-list.csv`, using the layout in `import/template.pdf`.

**Live:** [https://positivecrash.github.io/cyberpunks-shop-barcodes/generator/](https://positivecrash.github.io/cyberpunks-shop-barcodes/generator/)

## Local

```bash
python3 -m http.server 8765
```

Open [http://127.0.0.1:8765/generator/](http://127.0.0.1:8765/generator/).

## Data

| Path | Role |
|------|------|
| `import/product-list.csv` | Products, GTIN, SKU |
| `import/template.pdf` | A4 grid + sample label slots |
| `import/icons/` | Device icons |

Replace `import/template.pdf` (exact name, no leading space) and reload — grid and icon/text/barcode slots are measured from the file.
