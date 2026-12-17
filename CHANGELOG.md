# Changelog

## 0.19.24 · 2026-12-17

- Slide the file tree and resize the workspace together. Reveal the tree controls once the window buttons have moved clear.
- Keep manual resizing immediate and respect reduced motion.

## 0.19.23 · 2026-12-16

- Mark symbolic links with ↗ and resolve their targets only when clicked. Open linked files in preview and expand local folders in place.
- Open external folders within configured search roots or project sources on the same host. Click the temporary root to return to the pinned folder with its expanded branches and selection.
- Show unavailable links inline and keep other folders updating when a watched path becomes inaccessible.

## 0.19.22 · 2026-12-15

- Resolve Windows drive paths, UNC paths, file URLs, and chat changes on the file's owning host; keep relative paths consistent across the tree and search index.
- Run Explorer, clipboard, and default-app actions on the owning machine with literal PowerShell path arguments. Keep BB's external opener for remote files.
- Coalesce repeated directory reads and retain fresh results during filesystem event bursts.
- Validate with 125 automated tests and synthetic Win32 hosts on macOS. Native Windows desktop behavior remains unverified.

## 0.19.21 · 2026-12-15

- Bound background chat path searches with reusable directory snapshots, host-side pages, cancellation, and per-thread budgets.
- Continue partial searches in a selected folder and choose between ambiguous matches while preserving the original host and line range.
- Keep exact paths, nested extensionless names, configured search roots, and cache invalidation correct across filesystem and environment changes.
- Reveal a verified chat target without reading every ancestor directory; load the full folder listing on request.

## 0.19.20 · 2026-12-11

- Keep chat reveal clicks queued until the tree is ready, and let the latest selection own the tree and preview.
- Reconcile chat path buttons after text edits, remounts, filesystem notifications, and window focus without polling.
- Preserve preview navigation when another view of the same thread closes. Chat links and tree rows share typed file targets and explicit opening errors.

## 0.19.19 · 2026-12-11

- Hide the **Изменения чата · Git** panel by default. Turn it on with **Показывать блок «Изменения чата · Git»** (`showChangesPanel`) in the plugin settings; an explicitly enabled setting stays on.

## 0.19.18 · 2026-12-11

- Replace **Open in external editor** with **Open in default app**: the file opens in the app the system assigns to its type, the same as a double-click in Finder or Explorer (`open` on macOS, `Invoke-Item` on Windows, `xdg-open` on Linux). A file on another computer still opens through BB's external opener.

## 0.19.17 · 2026-12-07

- Detect the operating system for the file manager menu: «Открыть в проводнике» on Windows, Open in Finder on macOS, and Open in file manager on other platforms.
- Use platform-appropriate error messages when opening the file manager.

## 0.19.16 — 2026-11-28

- Show folder sizes with the **Размеры папок** ruler toggle in the toolbar; off by default, measured one folder at a time per host and cached for ten minutes.
- Add the **Изменения чата · Git** panel above the tree, with the `showChangesPanel` setting to hide it.
- Color folders by name or root-relative path with the **Folder colors** setting.
- Reveal shortened folder paths from chat under the search roots; path buttons belong to their own thread pane.
- Show the **Файлы | Артефакты** switch only while the Review Artifacts plugin has its panel mounted, so the tab no longer appears when that plugin is off or missing.

## 0.19.15 — 2026-11-26

- Bundle only the Hugeicons glyphs imported by File Tree, with their MIT license and a reproducible generation script.
- Remove `@hugeicons/core-free-icons` from installed dependencies to reduce installation size and per-file verification work.
- Check icon import resolution and prevent the full icon package from returning to the manifest or lockfile.
