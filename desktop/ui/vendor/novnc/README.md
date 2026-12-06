# Vendored noVNC client

Source: https://github.com/novnc/noVNC at commit `6f686ebc7c14b6009119d492778a7193d5f19c3d` (branch master).
Copied: `core/` (the RFB client), `vendor/pako/` (zlib), and `LICENSE.txt`. Nothing else is included.
Used by `desktop/ui/screen.js` for the live VM screen. To update, replace these files from a newer commit and update the SHA above.

License: see `LICENSE.txt`. The core library is MPL 2.0; some files are MIT.
