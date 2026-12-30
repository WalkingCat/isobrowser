# ISO Browser

Browse disc images and archives entirely in the browser. Open a URL or a local
file and files are read on demand with HTTP Range requests, so a multi-gigabyte
image never has to be downloaded whole.

## Supported formats

- **ISO 9660** — 2048-byte sectors and 2352-byte raw sectors (`.bin`, `.mdf`);
  Joliet and Rock Ridge names
- **UDF** — single type-1 partition, UDF 1.02 / 2.x; preferred on ISO/UDF bridge discs
- **HFS** — classic HFS via the Apple Partition Map (data fork only)
- **FAT12 / FAT16** — `.img` / `.ima` floppy and disk images
- **WIM** — single-part, non-solid WIMs with LZX or XPRESS compression
- **ZIP** — including archives nested inside a disc
- **AIF** — Aaru Image Format, LZMA1-compressed blocks decompressed incrementally

Hybrid ISO + HFS discs show both filesystems side by side as `(ISO)` and `(HFS)`.
ZIP, ISO and IMG/IMA files found inside a disc open as a second-level listing.

## Features

- Tree, list and filter views, with `FILES.BBS` / `DESCRIPT.ION` descriptions
- Preview images, video, audio, PDF, text and HTML; HTML previews load their own
  CSS and images from the image through a service worker
- Download single files, or pack a directory into a ZIP on the fly

## Running

Open <https://walkingcat.github.io/isobrowser/> — that is the hosted copy.

To run it yourself, serve `docs/` with any static file server:

```bash
cd docs
python -m http.server 8000
```

Then open <http://localhost:8000/>.

## Caveats

- **CORS.** The host must send CORS headers, otherwise the browser blocks the read.
  A browser extension that disables CORS (e.g. "Allow CORS", "CORS Unblock") gets
  around this.
- **Range requests.** The host must support HTTP Range requests — archive.org does.
  Without them the image cannot be read at all.
- **Service worker.** HTML previews with their own CSS and images need one, so it
  requires HTTPS or `localhost`. Without it they still render, just without assets.

## Limitations

No HFS+, FAT32, 7z, RAR, tar, LZMA2/LZMS or pipable/split/ESD WIMs. HFS resource
forks are ignored, UDF metadata partitions are unsupported, and `.mds` sidecars
are not parsed.

## Third-party

`docs/lzma1.bundle.js` contains the LZMA1 codec by Filip Seman
(MIT OR Apache-2.0).
