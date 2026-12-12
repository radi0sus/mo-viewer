# MO Viewer

A static, dependency-free browser app for viewing molecular orbital / density
isosurfaces from Gaussian cube files. Drop a `.cube` file in, get an
interactive 3D view of the molecule plus its isosurface, tweak the styling,
and export a print-quality PNG or a reusable settings file — all client-side,
no server, no build step.

Open `index.html` directly (`file://` works fine) or serve the folder with
any static file server.

## Features

- **Cube file import** — drop files anywhere in the browser window, or
  click to browse, for `.cube` / `.cub` files (Gaussian's `cubegen`, ORCA's `orca_plot`, etc.).
  Atom positions are parsed directly; the volumetric grid is handed off to
  3Dmol.js as-is for the isosurface pass.
- **Several cubes at once** — drop or select multiple files in one go (or
  add more later); each gets a tab in the bar above the viewer. Switch
  with a click or the ← / → keys, close with × (or middle-click). Cubes of
  the same molecule (same atoms in the same order, positions within
  0.3 Å RMS) keep the current camera — rotation, zoom and panning — when
  switching,
  and atom labels and the high-res cache are kept per cube.
  Isosurfaces are built once per cube and then cached: switching back to
  a tab just shows the existing surface again. Changing a setting
  (isovalue, colors, …) rebuilds only the visible cube; the others catch
  up the next time you switch to them.
- **Isosurface controls** — isovalue (log-scale slider covering
  0.0005–1), opacity, independent show/hide and color for the positive and
  negative lobes.
- **High-res isosurface (toggle)** — locally supersamples the grid around
  the non-negligible field region with an interpolating cubic B-spline
  (C2-continuous: value, slope and curvature are smooth, so no ripples in
  the rhythm of the original grid; still exact at the original grid
  points) plus a light Gaussian denoise
  (σ = 0.35, keeps peak values within ~4% of the raw cube), fixed at 4×
  resolution. Fixes the blocky/faceted look small, steep features (e.g.
  tight spin density right at a metal center) otherwise get when the
  isosurface region only spans a handful of the original cube's voxels.
  The surface itself is built by the app (iso-mesh.js: marching
  tetrahedra with vertices interpolated exactly onto the isovalue and
  normals from the field gradient) instead of 3Dmol's own isosurface,
  whose binary voxels + fixed smoothing left faint terraces/rings
  ("valleys") on the fine grid.
  Off by default; building it costs roughly 1–2 s one-time when switched
  on (cached per cube afterwards).
- **View: 3D + 2D / 3D / 2D** (toolbar; the app always starts in 3D) — the
  viewer shows the 3D view, a 2D slice (contour map) of the active cube, or
  both side by side. Tabs, ← / →, Export PNG, Copy PNG, Save all PNGs and
  Combine work in every mode and export what is shown.
- **Slice (2D contour map)** (sidebar section *Slice*) — a cut through the
  orbital as a contour map:
  - *Plane*: **Follow view** = parallel to the screen through the
    molecule's centre, following every rotation of the 3D view (align
    first, e.g. with Best view); **Fixed** = the plane of the view at the
    moment you chose it (*Set from current view* to update); **3 atoms** =
    plane through three atoms — type their numbers (as in the atom labels,
    e.g. `1 2 5` or `C1 C2 H5`) or *Pick in 3D* and click them (click again
    to deselect, Escape cancels).
  - *Offset* moves the plane along its normal (Å). π orbitals are zero in
    the molecular plane — the map then says so and suggests an offset.
  - *Contours* on a logarithmic scale through the isovalue (drawn bold),
    negative values dashed, in the lobe colors. Two settings:
    *Down to* = how far below the isovalue the lines reach (÷1 = none
    below the isovalue, ÷2, ÷4, ÷8 default, ÷16, ÷32) — this sets how large the drawn regions are; *Density* =
    lines per halving of the value (1 = steps of ×2, 2 = ×√2 default,
    3, 4) — more lines without larger regions. Above the isovalue the
    lines continue up to the largest value in the plane. Lobe on/off
    switches apply to the map too.
  - *Fill*: Off, Bands (default; down to the lowest line, stronger toward
    larger |value|), From iso (only inside the bold isovalue line — the
    filled areas are exactly the 3D lobes, the lines below stay as
    outlines) or Smooth. Lobes that are separate in 3D can be joined by a
    lower contour line in 2D (the value between them is above that line);
    From iso or Down to ÷1 make the map look like the 3D lobes.
  - *Node line* (value 0), dotted — only near the orbital, not in the
    numerical noise far away.
  - *Atoms within ±x Å* of the plane are drawn as circles with their
    symbol and bonds (fainter the further away); element colors, radii and
    hidden elements follow the sidebar.
  - *Show atoms*: All, or only atoms that lie in the orbital — inside the
    outermost contour line (*Outer line*) or inside the bold isovalue line
    (*Isovalue*). Judged by the value at the atom's position in the map;
    switched-off lobes don't count. Bonds to hidden atoms are hidden too,
    and the map is fitted to what remains. Stored with Save (Settings card).
  - *Plane in 3D*: semi-transparent plane in the 3D view (for Fixed
    and 3 atoms) — it moves along live while you drag *Offset* or turn the
    map; *Look at plane* turns the 3D view to face it.
  - Values come from the cube grid via the same interpolating cubic
    B-spline as the high-res isosurface (but without its denoise, so the
    map is exact at the grid points); works for non-orthogonal grids too.
  - In the map: wheel = zoom, drag = move, **Alt + drag** (**⌥ Option +
    drag** on a Mac) = rotate in-plane (z rotation), double-click = fit;
    the value under the pointer is shown at the top left. With *Follow
    view* the rotation turns the 3D view too (both stay in sync); with
    *Fixed* / *3 atoms* only the map turns within its plane (Reset view or
    choosing a new plane sets it back).
  - *Legend*: like in 3D — *Legend* and its size (Molecule card) apply to
    the map too; it lists only the elements drawn in the map. In exports it
    sits in a free corner (or a strip on the left), the same rule as for 3D.
  - *Scale bar*: optional (off by default), bottom right in the map,
    below the map in a 2D export, on the right for 3D + 2D and Combine.
    Stored with Save (Settings card).
  - Exports: 2D = the map (cropped) with legend (and scale bar if on);
    3D + 2D = both side by side with legend, axes and scale bar on the
    right. File
    names get `_slice` or `_3d-slice` (and `_off0.8` for a shifted
    plane). Save all and Combine use one common map scale for all cubes.
    Combine has a *Content* choice: 3D, 2D or 3D + 2D (pairs).
- **Molecule rendering** — CPK-colored atom spheres, bicolor bonds
  (auto-detected from covalent radii with an adjustable tolerance),
  adjustable bond radius, click-to-toggle atom labels, and an element
  legend.
- **Sidebar cards** — every group of options (Orbital isosurface, Slice,
  Molecule, Elements, Settings) is its own card; click the title to fold
  it in or out (remembered in the browser). The Slice card folds in
  automatically in the 3D view and opens with 2D or 3D + 2D. Explanations
  are tooltips on the controls (hover) instead of text in the sidebar.
- **Axes (toggle)** — overlays a small X/Y/Z axis indicator
  (red/green/blue) in the corner of the 3D view, tracking the cube file's
  real molecule-frame axes as you rotate — handy for checking a feature's
  orientation directly against the raw x/y/z values in the cube header.
- **Per-element overrides** — radius, color, and visibility can be
  customized per element once a file is loaded.
- **Dark mode aware** — the 3D background and a few low-contrast element
  colors adapt to the OS color-scheme preference.
- **PNG export** — renders the current view at higher resolution on a
  white background, auto-crops tightly around the molecule/isosurface,
  redraws the legend and (if enabled) the axes indicator onto the export
  canvas, and embeds 300 dpi metadata — suitable for pasting straight
  into a paper or slide deck. The legend stays in the bottom-left corner
  unless it would cover part of the molecule or isosurface; then it moves
  to the first free corner, and if no corner is free the image gets an
  extra strip on the left for it.
- **Best view** (toolbar) — aligns the molecule to its principal axes
  (from the atom positions). First click: *top* — largest extent
  horizontal, second largest vertical, looking along the thinnest
  direction, so planar molecules/ligands are seen face-on. Click again for
  *front* and *side*, then it cycles. The button shows the active view
  until you rotate by hand (zooming/panning keep it). Axis directions
  follow a fixed rule (the heavier / further-out side points right and
  up), so the same molecule always gives the same picture. For very
  symmetric molecules the in-plane angle is arbitrary — fine-tune with
  Alt + drag.
- **Alt + drag** (⌥ Option + drag on a Mac) in the viewer rotates the
  molecule in the screen plane (like turning a sheet of paper on a desk),
  following the pointer around the centre. Normal dragging still rotates
  freely; Reset view returns to the cube file's axes (x right, y up).
- **PNG resolution 1× / 2× / 3× / 4×** (toolbar, default 3×, remembered
  in the browser) — applies to Export PNG, Copy PNG and Save all PNGs.
  1× = as many pixels as the viewer shows on screen, 4× = four times as
  many, on any display (retina or not). The dpi tag scales along (100 dpi
  per 1×), so the printed size stays the same and higher factors are just
  sharper. The size next to it is the maximum before the auto-crop. If the
  graphics card or browser can't render that large, the image is reduced
  to the largest size that fits instead of being cut off.
- **Save all PNGs** (shown once two or more cubes are loaded) — exports
  every loaded cube exactly like Export PNG, with the current view and
  sidebar settings, and downloads them together as one ZIP
  (`mo-viewer-images.zip`, one `<cube name>.png` each). Cubes whose
  isosurface hasn't been built yet are rendered on the way, so nothing is
  skipped; it just takes a little longer. Cubes of the same molecule share
  the camera orientation; afterwards the previously active cube is shown
  again.
- **Legend size 1× / 1.5× / 2× / 3×** (sidebar, *Molecule*, next to
  Legend) — relative to the default, so it looks the same at every PNG
  resolution. Applies to the legend in the viewer and in Export PNG, Copy
  PNG, Save all PNGs and Combine; stored with Save (Settings card). A bigger
  legend still avoids covering the molecule (free corner or extra strip).
- **Combine…** (shown once two or more cubes are loaded) — puts 2–4 cubes
  into one image. In the dialog: pick the cubes (max. 4), order them with
  ↑ / ↓, edit each panel's label (default: file name), optionally add
  letters (a)–(d), set the label size (1×, 1.5×, 2×, 3× of the default —
  relative, so it looks the same at every PNG resolution; remembered in the
  browser), and choose the layout: Auto (2–3 in a row, 4 as 2 × 2),
  Row, Column or 2 × 2. All panels use the current view and sidebar
  settings and ONE common crop, so the molecule has the same size and
  position in every panel; legend and axes indicator appear once, on the
  right. The preview renders at 1×, Copy PNG / Save PNG at the chosen
  PNG resolution (picker also in the dialog's footer, same setting as the
  toolbar) (whole image capped at 8192 px). File name:
  `MO_9+MO_10_iso0.06.png` for 2–3 cubes, `combined_4x_iso0.06.png` for 4.
- **Flip sign** (sidebar, *Orbital isosurface*) — swaps + and − of the
  active cube (the sign of an orbital is arbitrary, so the same MO from
  two calculations or programs often comes out with opposite colors).
  Per cube, not stored in the settings file; the tab and exported file
  names get `_flip`. Switch it off again to get the original values back.
- **Math…** (toolbar) — computes a new cube from loaded ones:
  - **a·A + b·B** — sum, difference or any linear combination, e.g.
    A − B to compare an orbital between two structures or methods,
    (A ± B)/√2 for hybrid / localized combinations of two orbitals, or
    density differences and α − β spin densities from density cubes.
    With B = *(none)* the result is a·A (e.g. to save a cube as a file).
  - **A · B** — product (overlap density): shows *where* two orbitals
    overlap, e.g. for donor–acceptor pairs or roughly the transition
    density of a HOMO → LUMO excitation.
  - **A²** — orbital density, always positive.
  The dialog shows ∫A² dV, ∫B² dV and the overlap ∫A·B dV over the cube box
  (atomic units; for density cubes ∫ρ dV instead). ∫ψ² ≈ 1 means the box
  holds the whole orbital (below ~0.99 part of it is cut off); ∫A·B ≈ 0
  for two MOs of the same calculation. *Add as tab* opens the result like
  any other cube (3D, slice, exports, Combine; italic tab name; placed
  behind the later of its input tabs and behind the results already made
  from them, so results stay next to their orbitals in the order they
  were made),
  *Save .cube* downloads it as a Gaussian cube file (A's header and atoms,
  values as `-1.23456E-05`, 6 per line) that other programs can open.
  Default names: `MO_12-MO_13`, `0.707_MO_12+0.707_MO_13`, `MO_12_x_MO_13`,
  `MO_12_sq` (editable).
  - **Grids**: if A and B have different grids (origin, spacing or size),
    B is interpolated onto A's grid with the same cubic B-spline the slice
    map uses (0 outside B's box). If A and B are different molecules or
    geometries, the dialog warns — a difference of those is not meaningful.
  - **Own isovalue for squared units**: A² and A·B have units of a density,
    so these tabs keep their own isovalue (shown in green), starting at
    the square of the current one (0.06 → 0.0036, which gives the same
    surface for A² as 0.06 for A). All other cubes keep sharing the common
    isovalue; the settings file stores the common one.
- **Integral in the info line** — shortly after a cube is shown, the line
  at the top right adds ∫ψ² (orbitals), ∫ρ = number of electrons (density
  cubes, recognized by having no negative values) or ∫ (differences,
  products).
- **Isovalue in file names** — every exported PNG/ZIP name ends in
  `_iso<value>`, e.g. `mo87a_iso0.06.png`, `mo-viewer-images_iso0.06.zip`.
- **Number fields** — every slider has an editable value field next to
  it (isovalue, opacity, bond tolerance/radius, element radii). Type a
  value and press Enter (a decimal comma like `0,02` works too), use ↑ / ↓
  to step (Shift = 10 steps), Escape to cancel. Typed values may go
  beyond the slider's own range, e.g. an element radius of 1.8 Å.
- **Copy PNG** — puts the exact same image on the clipboard, ready to
  paste into PowerPoint, Word, a chat, etc.
- **Settings save/load/reset** — every control in the right-hand sidebar
  (isosurface incl. the high-res toggle, bond styling, legend, axes
  indicator, per-element overrides) can be saved to a JSON file, reloaded
  later, or reset back to the defaults in one click.

## Using it

1. Open `index.html` in a browser and drop one or more cube files anywhere
   in the window (or click the field at the top to browse).
2. Adjust isosurface, molecule, and per-element styling from the sidebar.
   Click an atom in the 3D view to toggle its label.
3. Drop more cube files at any time — they are added as new tabs (sorted
   by name, e.g. MO_9 before MO_10). Switch between them via the tab bar or
   ← / →; sidebar settings apply to all of them.
4. **Export PNG** (top of the viewer panel) saves a high-resolution,
   white-background, 300 dpi PNG named after the loaded cube file.
5. **Settings** (bottom of the sidebar):
   - *Save…* downloads the current sidebar configuration as JSON.
   - *Load…* opens a previously saved JSON file and applies it.
   - *Reset* restores every sidebar control to its initial
     value.

## Project structure

```
index.html                    Page shell / layout
static/
  css/style.css                All styling (light/dark aware)
  vendor/3dmol.min.js           3Dmol.js (bundled, see 3dmol.LICENSE)
  js/
    chem.js                     Element colors/radii + bond detection
    cube-import.js               Gaussian cube file parser (atoms + raw text)
    cube-supersample.js          Optional high-res isosurface: local trim +
                                  Gaussian denoise + interpolating cubic
                                  B-spline supersampling, builds a volume
                                  object directly (no cube-text round trip)
    iso-mesh.js                  Exact isosurface mesh for the high-res
                                  volume (marching tetrahedra, gradient
                                  normals) → viewer.addCustom()
    slice.js                     2D slice math: B-spline field, plane
                                  sampling, contour levels, marching
                                  squares, drawing of the map + scale bar
    slice-view.js                The 2D pane: zoom/pan, value readout,
                                  off-screen render for exports
    cube-math.js                 Math on cube grids: integrals, grid
                                  comparison + B-spline resampling,
                                  a·A + b·B / A·B / A², cube writer,
                                  Flip sign (text-level, exact)
    zip-store.js                 Minimal ZIP writer for Save all PNGs
    viewer.js                    3Dmol.js wrapper: molecule + isosurface
                                  rendering, PNG export/crop/dpi-tagging
    ui.js                        DOM-building helpers (isovalue log-scale
                                  mapping, per-element control rows)
    app.js                       App state, event wiring, settings
                                  save/load/reset
```

## Notes & limitations

- **2D map performance**: the expensive step is sampling the plane (once
  per plane, offset or cube change; a coarse grid is used while the plane
  moves, the fine one follows ~0.2 s later). Contours use reusable typed
  arrays and skip cells a level cannot cross; the fill is computed per CSS
  pixel on screen (half that while zooming / panning) and at full
  resolution only for exports.

- **Multi-orbital cube files** (header's atom count is negative, i.e. the
  file packs several MOs together) are detected and flagged in the file
  info line, but only a single volumetric value per voxel is rendered — the
  surface shown may not correspond to the orbital you expect. Most
  `cubegen`/`orca_plot` exports are one MO per file, which is the common
  case this targets.
- **PNG export resolution** is capped (default up to 3000 px per side) to
  keep the marching-cubes + readback step responsive; this is print-quality
  for figures but not meant for poster-sized exports.
- **High-res isosurface** only supports orthogonal (axis-aligned) cube
  grids — the same assumption the regular cube parser makes, and true for
  essentially all `cubegen`/`orca_plot` output. Its Gaussian denoise step
  (fixed σ = 0.35) genuinely changes the underlying values, not just how
  they're interpolated — it's tuned to keep peak values within ~4% of the
  raw cube, but don't rely on the high-res surface for exact quantitative
  peak heights.
- **Math / integrals** parse every voxel value (~0.1 s per ~500 000
  points; resampling onto another grid and writing the cube file about the
  same again). Integrals are plain sums over the grid times the voxel
  volume — accurate for the usual fine grids, and only over the cube box.
  Values are written with 6 significant digits, like ORCA / Gaussian do.
- Everything runs entirely in the browser — no file ever leaves your
  machine.

## Dependencies

Only [3Dmol.js](https://3dmol.csb.pitt.edu/) (bundled under
`static/vendor/`, see `3dmol.LICENSE`). No build tooling, no package
manager, no bundler — just static files.

## 3Dmol.js 

This application uses [3Dmol.js](https://3dmol.csb.pitt.edu/) for
molecular visualization.

3Dmol.js is licensed under a permissive BSD-3-Clause license (see
`static/vendor/3dmol.LICENSE`).

Please cite:

> Rego, N. and Koes, D. (2015).
> 3Dmol.js: molecular visualization with WebGL.
> *Bioinformatics*, 31(8), 1322–1324.
> https://academic.oup.com/bioinformatics/article/31/8/1322/213186
