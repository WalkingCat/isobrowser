# ISO Browser

A disc-image and archive browser that runs entirely in the browser. Point it at a
URL or open a local file, and it lists the contents, previews files, downloads
individual files, and packs a directory back into a ZIP.

There is no server-side component: the whole app is the static files in `docs/`.
Files are read on demand with HTTP Range requests, so a 1.5 GB DVD image can be
browsed without downloading it.

## Supported formats

| Format | Notes |
| --- | --- |
| **ISO 9660** | 2048-byte sectors, and raw 2352-byte sectors with a 16-byte user-data offset (`.bin`, `.mdf`). Joliet (UCS-2) long names, Rock Ridge `NM` names. |
| **UDF** | UDF 1.02 / 2.x with a single physical (type-1) partition. Handles both File Entry (`short_ad`) and Extended File Entry (`long_ad`). On ISO/UDF bridge discs the UDF tree is used, since it carries clean names (`setup.exe` instead of `SETUP.EXE;1`). |
| **HFS** | Classic HFS via the Apple Partition Map. Data fork only (resource forks are Mac metadata and are skipped). |
| **FAT12 / FAT16** | Raw floppy and disk images (`.ima`, `.img`): 8.3 names plus long file names, volume label, DOS date/time. |
| **ZIP** | Stored and deflated entries, via the browser's `DecompressionStream`. |
| **AIF** | Aaru Image Format (`AARUFRMT`): `IDX3` index, `DDT2` allocation table, LZMA1-compressed data blocks decompressed incrementally. |

### Hybrid discs

Some discs carry two filesystems in one track — typically ISO 9660 for DOS/Windows
and HFS for classic Mac OS, described by an Apple Partition Map. When both are
present the tree shows two roots, `(ISO)` and `(HFS)`, and both can be browsed at
the same time.

### Nested archives

ZIP, ISO/BIN/MDF and IMG/IMA files found *inside* a disc get a browse button that
opens a second-level listing without leaving the page. `.img`/`.ima` files are
identified by content, so both floppy (FAT) and optical (ISO) images work.

## Preview and download

- **Preview:** images (PNG, JPEG, GIF, WebP, BMP, SVG, ICO, AVIF), video, audio,
  PDF, plain text, and HTML. HTML previews resolve their CSS, images and scripts
  from the archive through a service worker, so pages render with their assets.
  For Mac files without an extension, the HFS OSType decides the preview type.
- **Download:** single files are read with Range requests and saved through a Blob.
  Directories can be packed into a ZIP on the fly.
- **Descriptions:** `FILES.BBS` and `DESCRIPT.ION` sidecars are parsed and shown
  next to the corresponding files.

## How it reads

Everything is random access; the image is never downloaded whole.

- A 64 KiB probe decides the format and is reused as the AIF header and as the
  source for ISO volume descriptors and HFS partition data.
- ISO directory walks use 32 KiB read-ahead blocks (directories are small and
  often clustered); UDF uses 256 KiB blocks for its file entries.
- ZIP and FAT reads are direct Range requests.
- AIF blocks are decompressed incrementally in 256 KiB compressed chunks, so a
  directory can be listed after decompressing a fraction of an 8 MiB block. One
  decoder is shared per block, feeds are serialised, and at most 8 decompressed
  blocks are retained.

URL mode requires the host to support `Range` requests and CORS. The service
worker (used for HTML previews with assets) requires HTTPS or `localhost`; on
`file://` or without a worker, HTML previews fall back to inline rendering.

## Running it

Serve the `docs/` folder with any static file server:

```bash
cd docs
python -m http.server 8000
```

Then open <http://localhost:8000/>. To deploy, copy `docs/` to any static host.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | UI, format detection, ISO/ZIP handling, preview, download and pack |
| `sw.js` | Service worker that serves `/_iso/<session>/<path>` so HTML previews can load their assets from the image |
| `aif.js` | Aaru Image Format container reader (index, DDT2, block streams) |
| `lzma1.bundle.js` | LZMA1 codec plus a small incremental-stream wrapper |
| `hfs.js` | Classic HFS reader |
| `udf.js` | UDF reader |
| `fat.js` | FAT12/FAT16 reader |

## Limitations

- **HFS+ is not supported** — only classic HFS.
- HFS resource forks are ignored; only the data fork is listed and downloaded.
- UDF support is limited to a single type-1 partition. Metadata partitions
  (UDF 2.5, Blu-ray) and multi-level DDT tables are not implemented.
- FAT32 is not implemented (FAT12/FAT16 only).
- 7z, RAR, tar and gzip are not supported. LZMA2/xz are not supported either; the
  only LZMA variant implemented is LZMA1, as used by AIF.
- `.mds` sidecars are not parsed — open the `.mdf`/`.bin` directly.
- Preview depends on the browser: TIFF, PICT and Photoshop files are real images
  but browsers cannot display them, so they are treated as plain files.
- Archives nested more than one level deep are not expanded again.

## Third-party

`docs/lzma1.bundle.js` contains the LZMA1 codec by Filip Seman
(MIT OR Apache-2.0), with a small streaming wrapper added on top for incremental
decompression of AIF blocks.
