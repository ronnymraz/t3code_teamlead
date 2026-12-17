# TeamLead icons

The Dusk SVGs in `dusk/` are the originals. `icon.svg` supplies the tile and chevrons. `teamlead.svg` supplies the monochrome mark. Production uses Dusk, development uses teal and nightly uses plum.

Run `vp run icons:export` at the repository root after changing the artwork. Sharp renders the desktop, web and mobile assets, including the matching welcome and launch screens. The web public directory uses development icons until the release build selects a channel. Use `vp run icons:export:android` for Android alone.

Run `vp run icons:check` to compare the tracked outputs in memory without writing. Only the macOS desktop build needs `sips` and `iconutil`. It packages the 1024 px PNG with its 824 px body, transparent margin and shadow into an ICNS file.
