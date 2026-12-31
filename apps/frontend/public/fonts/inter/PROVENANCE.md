# Inter (self-hosted) - provenance

| Field | Value |
|---|---|
| Family | Inter (variable) |
| Upstream | https://github.com/rsms/inter (official project repository) |
| Release | v4.1 (`Inter-4.1.zip`, published 2024-11-15 per archive timestamps) |
| Release asset URL | https://github.com/rsms/inter/releases/download/v4.1/Inter-4.1.zip |
| Release asset SHA-256 | `9883fdd4a49d4fb66bd8177ba6625ef9a64aa45899767dde3d36aa425756b11e` (33,707,794 bytes) |
| Font file | `web/InterVariable.woff2` from the release archive, copied byte-for-byte (not subset, not re-compressed, not renamed internally) |
| Font file SHA-256 | `693b77d4f32ee9b8bfc995589b5fad5e99adf2832738661f5402f9978429a8e3` |
| Font file size | 352,240 bytes |
| Font version string | `Version 4.001;git-9221beed3` (from the variable TTF in the same archive) |
| Axes | `wght` 100-900 (default 400), `opsz` 14-32 |
| Script coverage (checked in the archive's `InterVariable.ttf` cmap) | Latin, Latin Extended, Cyrillic, Cyrillic Extended, Greek, Greek Extended, Vietnamese: present. CJK, Arabic, Hebrew: not present (system fallbacks apply). |
| License | SIL Open Font License 1.1 - `LICENSE.txt` in this folder |
| License file SHA-256 | `262481e844521b326f5ecd053e59b98c8b2da78c8ee1bdbb6e8174305e54935a` (4,380 bytes) |

Notes

- The release ships one whole-font variable file, not per-script subsets, so
  `src/index.css` declares a single `@font-face` without `unicode-range`
  (none is published upstream and none was invented).
- `@font-face` limits the weight range to 400-700, which is what the app
  uses. The binary is unchanged.
- Reserved Font Name "Inter" (see license): the binary is unmodified.
- Verify later with: `sha256sum public/fonts/inter/InterVariable.woff2`.
