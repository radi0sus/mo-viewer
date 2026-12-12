"use strict";

(() => {
  const Cube = window.MOVIEWER_CUBE;
  const Elements = window.MOVIEWER_ELEMENTS;
  const Viewer = window.MOVIEWER_VIEWER;
  const UI = window.MOVIEWER_UI;
  const Supersample = window.MOVIEWER_SUPERSAMPLE;
  const Slice = window.MOVIEWER_SLICE;
  const SliceView = window.MOVIEWER_SLICEVIEW;
  const CubeMath = window.MOVIEWER_CUBEMATH;
  const Vec = Slice.vec;

  // Fixed parameters for the "High-resolution isosurface" toggle (see
  // cube-supersample.js) — not user-configurable, chosen as a balance
  // between smoothing out blocky/noisy lobes and staying close to the
  // original data (sigma 0.35 keeps peak values within ~4% of the raw
  // cube; factor 4x gives a clearly rounder surface without an
  // excessive one-time rebuild cost).
  const HI_RES_FACTOR = 4;
  const HI_RES_SIGMA = 0.35;

  function clamp(v, lo, hi) {
    return Math.min(Math.max(v, lo), hi);
  }

  function defaultRadius(el) {
    // Sphere radius scaled off the covalent radius rather than one
    // fixed size for every element, so heavier atoms read visibly
    // larger by default (H small, transition metals bigger).
    // Delegates to Elements.getDefaultSphereRadius so this always
    // matches what viewer.js draws when no override is set yet.
    return Elements.getDefaultSphereRadius(el);
  }

  // Snapshot of every control on the sidebar in its initial state, used
  // both as the seed for `state` below and as the target of "Reset to
  // default" / the baseline for a freshly-created settings file.
  const DEFAULT_SETTINGS = {
    version: 1,
    iso: {
      isovalue: UI.isoSliderToValue(63),
      posColor: "#3050f8",
      negColor: "#ff0d0d",
      opacity: 0.90,
      showPos: true,
      showNeg: true
    },
    bondTolerancePct: 8,
    bondRadius: 0.07,
    showLegend: true,
    legendScale: 1,
    keepHeteroH: false,
    hiRes: false,
    showAxes: false,
    // 2D slice map (see slice.js / slice-view.js). The plane itself
    // (follow view / fixed / 3 atoms) is view state, not a setting.
    slice: { offset: 0, down: 8, density: 2, fill: "bands", nodeLine: true, atomDist: 1, atomFilter: "all", showPlane: true, showScaleBar: false },
    elements: { radius: {}, color: {}, hidden: [] }
  };

  const state = {
    // Every cube file loaded in this session, in tab order. Each entry:
    //   { id, name, baseName, atoms, raw, labelledAtoms: Set,
    //     hiResVolumeCache }
    // `atoms`, `rawCubeText`, `fileBaseName` and `labelledAtoms` below
    // always mirror the ACTIVE entry (see activateCube()), so the rest of
    // the render code keeps working on "the current file" unchanged.
    cubes: [],
    activeId: null,
    busy: false, // true while "Save all PNGs" runs
    pngScale: 3, // PNG export/copy resolution factor (1–4)
    atoms: [],
    rawCubeText: null,
    // Cache for the optional "High-resolution isosurface" feature (see
    // cube-supersample.js). Built lazily — only the first time the
    // toggle is switched on for a given file — then reused for every
    // isovalue/color/opacity change afterwards, same as the normal
    // path. Parameters (HI_RES_FACTOR/HI_RES_SIGMA) are fixed, not
    // user-configurable, so the cache only needs invalidating on a new
    // file load (see loadFile()).
    hiRes: false,
    fileBaseName: "mo-viewer",
    radiusOverrides: new Map(),
    colorOverrides: new Map(),
    hiddenElements: new Set(),
    bondTolerancePct: DEFAULT_SETTINGS.bondTolerancePct,
    bondRadius: DEFAULT_SETTINGS.bondRadius,
    labelledAtoms: new Set(),
    showLegend: DEFAULT_SETTINGS.showLegend,
    legendScale: DEFAULT_SETTINGS.legendScale,
    keepHeteroH: DEFAULT_SETTINGS.keepHeteroH,
    showAxes: DEFAULT_SETTINGS.showAxes,
    iso: { ...DEFAULT_SETTINGS.iso },
    // The sidebar isovalue for ordinary cubes. state.iso.isovalue is what
    // is shown and used right now: for cubes in squared units (A², A·B
    // from the Math dialog) it is that cube's own value (cube.isoOwn).
    isoGlobal: DEFAULT_SETTINGS.iso.isovalue,
    // "3d" | "2d" | "both" — what the viewer area shows (remembered in
    // this browser). Export / Copy / Save all export what is shown.
    viewMode: "3d",
    slice: {
      ...DEFAULT_SETTINGS.slice,
      source: "view",     // "view" (follows the 3D view) | "fixed" | "atoms"
      fixedFrame: null,   // { u, v, n } captured for "fixed"
      atoms: [],          // three 0-based atom indices for "atoms"
      atomsRef: null,     // view rows when the atoms were chosen (orientation)
      rot: 0              // in-plane turn of the map (deg) for "fixed" / "atoms"
                          // (Alt / Option + drag in the map; "view" turns the 3D view)
    },
    pick: { active: false, picked: [] }
  };

  const el = {
    dropzone: document.getElementById("dropzone"),
    dropOverlay: document.getElementById("drop-overlay"),
    cubeBar: document.getElementById("cube-bar"),
    cubeTabs: document.getElementById("cube-tabs"),
    cubeAdd: document.getElementById("cube-add"),
    fileInput: document.getElementById("file-input"),
    fileMeta: document.getElementById("file-meta"),
    emptyState: document.getElementById("empty-state"),
    appMain: document.getElementById("app-main"),
    resetViewBtn: document.getElementById("reset-view"),
    bestViewBtn: document.getElementById("best-view"),
    exportPngBtn: document.getElementById("export-png"),
    copyPngBtn: document.getElementById("copy-png"),
    saveAllPngBtn: document.getElementById("save-all-png"),
    combineOpenBtn: document.getElementById("combine-open"),
    combineDialog: document.getElementById("combine-dialog"),
    combineClose: document.getElementById("combine-close"),
    combineSelected: document.getElementById("combine-selected"),
    combineAvailable: document.getElementById("combine-available"),
    combineCount: document.getElementById("combine-count"),
    combineLayout: document.getElementById("combine-layout"),
    combineLetters: document.getElementById("combine-letters"),
    combineLabelSize: document.getElementById("combine-labelsize"),
    combinePreview: document.getElementById("combine-preview"),
    combineStatus: document.getElementById("combine-status"),
    combineSize: document.getElementById("combine-size"),
    combineCopy: document.getElementById("combine-copy"),
    combineSave: document.getElementById("combine-save"),
    resOpts: document.querySelectorAll(".res-opt"),
    resSize: document.getElementById("res-size"),

    isoValue: document.getElementById("iso-value"),
    isoValueLabel: document.getElementById("iso-value-label"),
    isoOpacity: document.getElementById("iso-opacity"),
    isoOpacityLabel: document.getElementById("iso-opacity-label"),
    isoShowPos: document.getElementById("iso-show-pos"),
    isoShowNeg: document.getElementById("iso-show-neg"),
    isoColorPos: document.getElementById("iso-color-pos"),
    isoColorNeg: document.getElementById("iso-color-neg"),
    isoHiRes: document.getElementById("iso-hi-res"),

    bondTolerance: document.getElementById("bond-tolerance"),
    bondToleranceLabel: document.getElementById("bond-tolerance-label"),
    bondRadius: document.getElementById("bond-radius"),
    bondRadiusLabel: document.getElementById("bond-radius-label"),
    legendToggle: document.getElementById("legend-toggle"),
    legendSize: document.getElementById("legend-size"),
    clearLabelsBtn: document.getElementById("clear-labels"),
    axesToggle: document.getElementById("axes-toggle"),

    elementList: document.getElementById("element-list"),
    keepHeteroH: document.getElementById("keep-hetero-h"),
    isoSpinner: document.getElementById("iso-spinner"),

    saveSettingsBtn: document.getElementById("save-settings"),
    loadSettingsBtn: document.getElementById("load-settings"),
    settingsFileInput: document.getElementById("settings-file-input"),
    resetSettingsBtn: document.getElementById("reset-settings"),

    viewMode: document.getElementById("view-mode"),
    viewerBody: document.getElementById("viewer-body"),
    viewer3d: document.getElementById("viewer-3d"),
    viewer2d: document.getElementById("viewer-2d"),
    pickBanner: document.getElementById("pick-banner"),
    pickBannerText: document.getElementById("pick-banner-text"),
    pickCancel: document.getElementById("pick-cancel"),
    sliceSource: document.getElementById("slice-source"),
    sliceFixedRow: document.getElementById("slice-fixed-row"),
    sliceCapture: document.getElementById("slice-capture"),
    sliceAtomsRow: document.getElementById("slice-atoms-row"),
    sliceAtoms: document.getElementById("slice-atoms"),
    slicePick: document.getElementById("slice-pick"),
    slicePlaneMsg: document.getElementById("slice-plane-msg"),
    sliceOffset: document.getElementById("slice-offset"),
    sliceOffsetLabel: document.getElementById("slice-offset-label"),
    sliceDown: document.getElementById("slice-down"),
    sliceDensity: document.getElementById("slice-density"),
    sliceFill: document.getElementById("slice-fill"),
    sliceAtomDist: document.getElementById("slice-atom-dist"),
    sliceAtomDistLabel: document.getElementById("slice-atom-dist-label"),
    sliceAtomFilter: document.getElementById("slice-atom-filter"),
    sliceNode: document.getElementById("slice-node"),
    sliceShowPlane: document.getElementById("slice-show-plane"),
    sliceScaleBar: document.getElementById("slice-scale-bar"),
    sliceAlign: document.getElementById("slice-align"),
    combineContent: document.getElementById("combine-content"),
    isoFlip: document.getElementById("iso-flip"),
    mathOpenBtn: document.getElementById("math-open"),
    mathDialog: document.getElementById("math-dialog"),
    mathClose: document.getElementById("math-close"),
    mathOp: document.getElementById("math-op"),
    mathA: document.getElementById("math-a"),
    mathB: document.getElementById("math-b"),
    mathCa: document.getElementById("math-ca"),
    mathCb: document.getElementById("math-cb"),
    mathPresets: document.getElementById("math-presets"),
    mathName: document.getElementById("math-name"),
    mathIntA: document.getElementById("math-int-a"),
    mathIntB: document.getElementById("math-int-b"),
    mathIntAB: document.getElementById("math-int-ab"),
    mathIntALabel: document.getElementById("math-int-a-label"),
    mathIntBLabel: document.getElementById("math-int-b-label"),
    mathMsg: document.getElementById("math-msg"),
    mathSave: document.getElementById("math-save"),
    mathAdd: document.getElementById("math-add")
  };

  let viewerInitialized = false;
  let nextCubeId = 1;
  // Editable number fields next to the sliders (see UI.numberField);
  // created in init().
  const fields = {};
  let moleculeDebounceHandle = null;

  function init() {
    Viewer.setAtomClickCallback((atomIndex) => {
      if (state.pick.active) {
        pickAtom(atomIndex);
        return;
      }
      if (state.labelledAtoms.has(atomIndex)) {
        state.labelledAtoms.delete(atomIndex);
      } else {
        state.labelledAtoms.add(atomIndex);
      }
      renderMolecule3D();
    });

    el.fileInput.addEventListener("change", (e) => {
      const files = e.target.files;
      if (files && files.length) loadFiles(files);
      el.fileInput.value = ""; // allow re-selecting the same file later
    });

    el.dropzone.addEventListener("click", () => el.fileInput.click());
    el.cubeAdd.addEventListener("click", () => el.fileInput.click());

    // The whole browser window is the drop target. dragenter/dragleave
    // fire for every child element crossed, so a depth counter tells us
    // when the drag has really left the window.
    let dragDepth = 0;
    const isFileDrag = (e) =>
      e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");

    window.addEventListener("dragenter", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepth++;
      setDropOverlay(true);
    });
    window.addEventListener("dragover", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    });
    window.addEventListener("dragleave", (e) => {
      if (!isFileDrag(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDropOverlay(false);
    });
    window.addEventListener("drop", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      dragDepth = 0;
      setDropOverlay(false);
      const files = e.dataTransfer.files;
      if (files && files.length) loadFiles(files);
    });

    // ←/→ step through the loaded cubes, unless the user is typing into
    // or adjusting a control (sliders use the arrow keys themselves).
    window.addEventListener("keydown", (e) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (state.cubes.length < 2 || !el.combineDialog.hidden || !el.mathDialog.hidden) return;
      e.preventDefault();
      stepCube(e.key === "ArrowRight" ? 1 : -1);
    });

    // Reset view: back to the cube file's axes (x right, y up), re-centred.
    el.resetViewBtn.addEventListener("click", () => {
      Viewer.resetView();
      if (state.slice.rot) { state.slice.rot = 0; updatePlaneIn3D(); }
      SliceView.resetView();
      updateBestViewLabel();
    });

    // Best view: principal-axes orientation; repeated clicks cycle
    // top → front → side. The button shows which one is active until the
    // molecule is rotated by hand.
    el.bestViewBtn.addEventListener("click", () => {
      if (!viewerInitialized) return;
      const res = Viewer.bestView();
      if (res) updateBestViewLabel(res);
    });
    Viewer.onViewAnglesChange(() => updateBestViewLabel());

    // Isovalue/opacity/color changes only touch renderIso3D() — never
    // renderMolecule3D(). Each call is a marching-cubes rebuild over
    // the full cube grid, not free for larger grids — so no rebuild
    // happens while dragging at all, only once you let go ("change").
    // "input" just updates the live label text, which is free.
    // Number fields: typing a value (Enter / leaving the field / ↑ ↓)
    // sets it exactly — the slider just follows as closely as it can.
    // Typed values may go beyond the slider's range.
    fields.isoValue = UI.numberField(el.isoValueLabel, {
      format: UI.formatIso,
      min: 1e-6,
      max: 10,
      // ↑/↓ steps ~12 % (log scale, like the slider), kept to 2 sig. digits.
      step: (v, dir) => {
        let next = Number((v * Math.pow(10, dir * 0.05)).toPrecision(2));
        if (next === v) next = Number((v + dir * Math.pow(10, Math.floor(Math.log10(v)) - 1)).toPrecision(2));
        return next;
      },
      onCommit: (v) => {
        setIsoValue(v);
        el.isoValue.value = UI.isoValueToSlider(v);
        renderIso3D();
      }
    });
    fields.isoOpacity = UI.numberField(el.isoOpacityLabel, {
      format: (v) => v.toFixed(2),
      min: 0.05,
      max: 1,
      step: UI.linearStep(0.05, 2),
      onCommit: (v) => {
        state.iso.opacity = v;
        el.isoOpacity.value = v;
        renderIso3D();
      }
    });
    fields.bondTolerance = UI.numberField(el.bondToleranceLabel, {
      unit: "%",
      format: (v) => String(Math.round(v)),
      min: 0,
      max: 100,
      step: UI.linearStep(1, 0),
      onCommit: (v) => {
        const pct = Math.round(v);
        state.bondTolerancePct = pct;
        el.bondTolerance.value = pct;
        Viewer.setBondTolerance(pct);
        renderMolecule3D();
      }
    });
    fields.bondRadius = UI.numberField(el.bondRadiusLabel, {
      unit: "Å",
      format: (v) => v.toFixed(2),
      min: 0.01,
      max: 0.5,
      step: UI.linearStep(0.01, 2),
      onCommit: (v) => {
        state.bondRadius = v;
        el.bondRadius.value = v;
        renderMolecule3D();
      }
    });

    el.isoValue.addEventListener("input", () => {
      setIsoValue(UI.isoSliderToValue(parseInt(el.isoValue.value, 10)));
      fields.isoValue.set(state.iso.isovalue);
    });
    el.isoValue.addEventListener("change", () => renderIso3D());

    el.isoOpacity.addEventListener("input", () => {
      state.iso.opacity = parseFloat(el.isoOpacity.value);
      fields.isoOpacity.set(state.iso.opacity);
    });
    el.isoOpacity.addEventListener("change", () => renderIso3D());

    el.isoShowPos.addEventListener("change", () => {
      state.iso.showPos = el.isoShowPos.checked;
      renderIso3D();
    });
    el.isoShowNeg.addEventListener("change", () => {
      state.iso.showNeg = el.isoShowNeg.checked;
      renderIso3D();
    });
    el.isoColorPos.addEventListener("input", () => {
      state.iso.posColor = el.isoColorPos.value;
    });
    el.isoColorPos.addEventListener("change", () => renderIso3D());
    el.isoColorNeg.addEventListener("input", () => {
      state.iso.negColor = el.isoColorNeg.value;
    });
    el.isoColorNeg.addEventListener("change", () => renderIso3D());

    // "High-resolution isosurface": off by default, since the normal
    // path is already fast on every slider drag. Turning it on pays a
    // one-time cost (see cube-supersample.js) to build a locally
    // supersampled, denoised grid (fixed at 4x / sigma 0.35 — see
    // HI_RES_FACTOR/HI_RES_SIGMA below), cached from then on — so this
    // listener is the ONLY place that cost is ever paid, never on
    // ordinary isovalue/color/opacity changes.
    if (el.isoHiRes) {
      el.isoHiRes.addEventListener("change", () => {
        state.hiRes = el.isoHiRes.checked;
        renderIso3D();
      });
    }

    // Molecule-side controls only touch renderMolecule3D() — never
    // the isosurface — so these stay snappy regardless of how large
    // the loaded cube grid is.
    el.bondTolerance.addEventListener("input", () => {
      const pct = parseInt(el.bondTolerance.value, 10);
      state.bondTolerancePct = pct;
      fields.bondTolerance.set(pct);
      Viewer.setBondTolerance(pct);
      renderMolecule3D();
    });

    el.bondRadius.addEventListener("input", () => {
      state.bondRadius = parseFloat(el.bondRadius.value);
      fields.bondRadius.set(state.bondRadius);
      debouncedRenderMolecule3D();
    });

    el.legendToggle.addEventListener("change", () => {
      state.showLegend = el.legendToggle.checked;
      renderMolecule3D();
    });

    // Legend size 1x–3x (relative): on screen and in every export.
    el.legendSize.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b) return;
      state.legendScale = parseFloat(b.dataset.scale);
      applyLegendScale();
    });
    applyLegendScale();

    el.axesToggle.addEventListener("change", () => {
      state.showAxes = el.axesToggle.checked;
      Viewer.setAxesEnabled(state.showAxes);
    });

    el.keepHeteroH.addEventListener("change", () => {
      state.keepHeteroH = el.keepHeteroH.checked;
      renderMolecule3D();
    });

    el.clearLabelsBtn.addEventListener("click", () => {
      state.labelledAtoms.clear();
      renderMolecule3D();
    });

    el.exportPngBtn.addEventListener("click", () => exportPNG());
    el.copyPngBtn.addEventListener("click", () => copyPNG());
    el.saveAllPngBtn.addEventListener("click", () => saveAllPNGs());
    bindCombineDialog();
    bindMathDialog();
    el.isoFlip.addEventListener("change", () => flipActiveCube(el.isoFlip.checked));

    // PNG resolution (1x–4x of the on-screen viewer size), used by
    // Export PNG, Copy PNG and Save all PNGs. Remembered in this browser.
    try {
      const saved = parseInt(localStorage.getItem("moviewer.pngScale"), 10);
      if ([1, 2, 3, 4].includes(saved)) state.pngScale = saved;
    } catch (e) { /* storage unavailable — keep default */ }
    el.resOpts.forEach((b) => {
      b.addEventListener("click", () => {
        state.pngScale = parseInt(b.dataset.scale, 10);
        try { localStorage.setItem("moviewer.pngScale", String(state.pngScale)); } catch (e) { /* ignore */ }
        updateResPicker();
        updateCombineSize(); // the Combine dialog has the same picker
      });
    });
    updateResPicker();

    el.saveSettingsBtn.addEventListener("click", () => saveSettingsToFile());
    el.loadSettingsBtn.addEventListener("click", () => el.settingsFileInput.click());
    el.settingsFileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) loadSettingsFromFile(file);
      el.settingsFileInput.value = "";
    });
    el.resetSettingsBtn.addEventListener("click", () => resetSettings());

    window.addEventListener("resize", () => {
      if (viewerInitialized) Viewer.resize();
      updateResPicker();
    });

    const darkModeQuery = window.matchMedia("(prefers-color-scheme: dark)");
    darkModeQuery.addEventListener("change", () => {
      if (viewerInitialized) Viewer.updateBackgroundColor();
      SliceView.requestRender();
    });

    initSlice();
    initSectionCards();

    // Initial values for all number fields (the bond readouts used to be
    // hard-coded in the HTML; the editable fields start empty).
    fields.isoValue.set(state.iso.isovalue);
    fields.isoOpacity.set(state.iso.opacity);
    fields.bondTolerance.set(state.bondTolerancePct);
    fields.bondRadius.set(state.bondRadius);
  }

  function setDropOverlay(visible) {
    el.dropOverlay.hidden = !visible;
    el.dropzone.classList.toggle("dragover", visible);
  }

  function readFileText(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error("Could not read the file."));
      reader.readAsText(file);
    });
  }

  // Loads one or many cube files. Files are added as tabs in natural
  // name order (MO_9 before MO_10); the first new one becomes active.
  // A file that is already open (same name and same content) is not
  // duplicated — its existing tab is selected instead.
  async function loadFiles(fileList) {
    const files = Array.from(fileList).sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
    );
    const errors = [];
    let firstId = null;

    for (const file of files) {
      try {
        const text = await readFileText(file);
        const existing = state.cubes.find((c) => c.name === file.name && c.raw === text);
        if (existing) {
          if (firstId === null) firstId = existing.id;
          continue;
        }
        const data = Cube.parse(text);
        if (!data.atoms || data.atoms.length === 0) {
          throw new Error("No atoms found in the cube header.");
        }
        const cube = newCube(file.name, data);
        state.cubes.push(cube);
        if (firstId === null) firstId = cube.id;
      } catch (err) {
        const message = err instanceof Cube.CubeParseError ? err.message : err.message;
        errors.push(`${file.name}: ${message}`);
      }
    }

    renderCubeTabs();
    // While "Save all PNGs" is running, new files are only added as tabs.
    if (firstId !== null && !state.busy) activateCube(firstId);

    if (errors.length) {
      alert(
        (errors.length === 1 ? "Could not read this cube file:\n" : "Could not read these cube files:\n") +
        errors.join("\n")
      );
    }
  }

  // One loaded (or computed) cube. flipped: sign swapped ("Flip sign");
  // kind: null (orbital or density, guessed from the values), "density"
  // or "signed" (set for Math results); isoOwn: own isovalue for cubes
  // in squared units; stats: integrals (computed lazily, see ensureStats).
  function newCube(name, data, extra = {}) {
    const baseName = name.replace(/\.[^/.]+$/, "") || "mo-viewer";
    return {
      id: nextCubeId++,
      name,
      baseName,
      origBaseName: baseName,
      atoms: data.atoms,
      raw: data.raw,
      labelledAtoms: new Set(),
      hiResVolumeCache: null,
      sliceField: null,
      flipped: false,
      computed: false,
      kind: null,
      isoOwn: null,
      stats: null,
      ...extra
    };
  }

  function getActiveCube() {
    return state.cubes.find((c) => c.id === state.activeId) || null;
  }

  // Same molecule → the camera (rotation, zoom, panning) is kept when
  // switching tabs, so orbitals can be compared 1:1. "Same" = same
  // elements in the same order and an RMS deviation of the positions of
  // at most 0.3 Å. (It used to require every atom to match within
  // 0.001 Å; cubes of the same molecule that differ by rounding or a
  // slightly different geometry then reset the zoom on every switch.)
  const SAME_GEOMETRY_RMSD = 0.3;
  function sameGeometry(a, b) {
    if (!a || !b || a.length === 0 || a.length !== b.length) return false;
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i].element !== b[i].element) return false;
      const dx = a[i].x - b[i].x, dy = a[i].y - b[i].y, dz = a[i].z - b[i].z;
      sum += dx * dx + dy * dy + dz * dz;
    }
    return Math.sqrt(sum / a.length) <= SAME_GEOMETRY_RMSD;
  }

  function activateCube(id) {
    const cube = state.cubes.find((c) => c.id === id);
    if (!cube) return Promise.resolve();
    if (state.activeId === id && state.rawCubeText === cube.raw) {
      updateTabSelection();
      return Promise.resolve();
    }

    const keepView = viewerInitialized && sameGeometry(state.atoms, cube.atoms);

    state.activeId = id;
    state.atoms = cube.atoms;
    state.rawCubeText = cube.raw;
    state.fileBaseName = cube.baseName;
    state.labelledAtoms = cube.labelledAtoms;
    applyCubeIso(cube);
    el.isoFlip.checked = cube.flipped;

    el.emptyState.style.display = "none";
    el.appMain.style.display = "grid";
    updateFileMeta(cube);
    scheduleStats(cube);

    if (!viewerInitialized) {
      Viewer.init("viewer-3d");
      viewerInitialized = true;
    }

    Viewer.load(state.atoms, state.rawCubeText, { keepView });

    const elements = [...new Set(state.atoms.map((a) => a.element))];
    buildElementPanel(elements);

    renderMolecule3D();
    const isoDone = renderIso3D();
    updateTabSelection();
    updateBestViewLabel();
    updateSlice();


    requestAnimationFrame(() => {
      requestAnimationFrame(() => { Viewer.resize(); updateResPicker(); });
    });
    return isoDone;
  }

  function stepCube(delta) {
    if (state.busy) return;
    const n = state.cubes.length;
    if (n === 0) return;
    const idx = state.cubes.findIndex((c) => c.id === state.activeId);
    const next = state.cubes[(idx + delta + n) % n];
    activateCube(next.id);
  }

  function closeCube(id) {
    const idx = state.cubes.findIndex((c) => c.id === id);
    if (idx < 0) return;
    const wasActive = state.cubes[idx].id === state.activeId;
    state.cubes.splice(idx, 1);
    if (viewerInitialized) Viewer.dropIsoCache(id);
    renderCubeTabs();

    if (state.cubes.length === 0) {
      state.activeId = null;
      state.atoms = [];
      state.rawCubeText = null;
      state.labelledAtoms = new Set();
      state.fileBaseName = "mo-viewer";
      if (viewerInitialized) Viewer.load([], null);
      el.fileMeta.textContent = "";
      el.fileMeta.title = "";
      applyCubeIso(null);
      el.appMain.style.display = "none";
      el.emptyState.style.display = "";
      return;
    }
    if (wasActive) {
      const next = state.cubes[Math.min(idx, state.cubes.length - 1)];
      activateCube(next.id);
    }
  }

  function renderCubeTabs() {
    el.cubeBar.hidden = state.cubes.length === 0;
    el.saveAllPngBtn.hidden = state.cubes.length < 2;
    el.combineOpenBtn.hidden = state.cubes.length < 2;
    el.mathOpenBtn.hidden = state.cubes.length < 1;
    if (!el.mathDialog.hidden) { renderMathSelects(); updateMathControls(); }
    el.cubeTabs.innerHTML = "";

    for (const cube of state.cubes) {
      const tab = document.createElement("div");
      tab.className = "cube-tab" + (cube.computed ? " computed" : "");
      tab.setAttribute("role", "tab");
      tab.tabIndex = 0;
      tab.dataset.id = String(cube.id);
      tab.title = `${cube.name} · ${cube.atoms.length} atoms`;

      const name = document.createElement("span");
      name.className = "cube-tab-name";
      name.textContent = cube.baseName;

      const close = document.createElement("span");
      close.className = "cube-tab-close";
      close.textContent = "×";
      close.title = "Close";
      close.setAttribute("role", "button");
      close.setAttribute("aria-label", `Close ${cube.name}`);

      tab.append(name, close);

      tab.addEventListener("click", (e) => {
        if (e.target === close) {
          e.stopPropagation();
          if (!state.busy) closeCube(cube.id);
        } else if (!state.busy) {
          activateCube(cube.id);
        }
      });
      tab.addEventListener("auxclick", (e) => {
        if (e.button === 1 && !state.busy) { e.preventDefault(); closeCube(cube.id); }
      });
      tab.addEventListener("keydown", (e) => {
        if (state.busy) return;
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activateCube(cube.id); }
        if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); closeCube(cube.id); }
      });

      el.cubeTabs.appendChild(tab);
    }
    updateTabSelection();
  }

  function updateTabSelection() {
    for (const tab of el.cubeTabs.children) {
      const active = tab.dataset.id === String(state.activeId);
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
      if (active) tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function buildElementPanel(elements) {
    UI.buildElementPanel(
      el.elementList,
      elements,
      { radius: defaultRadius, color: Elements.getColor },
      { radius: state.radiusOverrides, color: state.colorOverrides, hidden: state.hiddenElements },
      (element, { radius, color, visible }) => {
        state.radiusOverrides.set(element, radius);
        state.colorOverrides.set(element, color);
        if (visible) {
          state.hiddenElements.delete(element);
        } else {
          state.hiddenElements.add(element);
        }
        debouncedRenderMolecule3D();
      }
    );
  }

  function debouncedRenderMolecule3D() {
    if (moleculeDebounceHandle) clearTimeout(moleculeDebounceHandle);
    moleculeDebounceHandle = setTimeout(renderMolecule3D, 120);
  }

  function renderMolecule3D() {
    if (!viewerInitialized || state.atoms.length === 0) return;
    Viewer.renderMolecule({
      radiusOverrides: state.radiusOverrides,
      colorOverrides: state.colorOverrides,
      hiddenElements: state.hiddenElements,
      bondRadius: state.bondRadius,
      labelledAtoms: state.labelledAtoms,
      showLegend: state.showLegend,
      keepHeteroH: state.keepHeteroH,
      markedAtoms: state.pick.active
        ? new Map(state.pick.picked.map((idx, k) => [idx, `${k + 1}`]))
        : null
    });
    SliceView.requestRender(); // atom colors / visibility / bonds
  }

  // Renders the isosurface once, immediately — called only on initial
  // load and on slider/color "release" (the "change" event), never
  // while dragging. An isosurface rebuild is a full marching-cubes
  // pass over the whole cube grid, so this way dragging the isovalue
  // or opacity slider costs nothing at all until you let go.
  // Returns a promise that resolves once the surface is on screen
  // (used by "Save all PNGs" to wait for each cube).
  function renderIso3D() {
    if (!viewerInitialized || !state.rawCubeText) return Promise.resolve();
    SliceView.requestRender(); // contour levels follow the isovalue / lobe colors

    // Already built for this cube with exactly these settings (e.g. when
    // switching back to a tab) → just show the cached surfaces, no
    // spinner, no rebuild.
    if (Viewer.hasCachedIso(state.activeId, state.iso, state.hiRes)) {
      Viewer.renderIso(state.iso, null, state.activeId, state.hiRes);
      return Promise.resolve();
    }

    // addVolumetricData()/addIsosurface() run marching cubes
    // synchronously and block the main thread, so a spinner started
    // right before it wouldn't actually get painted without yielding
    // first. Two nested rAFs guarantee a paint has happened (first
    // rAF: browser is about to paint; second rAF: that paint already
    // happened) before the heavy, blocking call runs.
    showIsoSpinner();
    return new Promise((resolve) => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          try {
            const hiResVolume = getHiResVolume();
            Viewer.renderIso(state.iso, hiResVolume, state.activeId, state.hiRes && !!hiResVolume);
          } finally {
            hideIsoSpinner();
            resolve();
          }
        });
      });
    });
  }

  // Returns the cached high-resolution volume object for the current
  // file/factor, building it (once) if the toggle is on and nothing
  // cached yet matches. Returns null when the toggle is off, so
  // renderIso3D() falls back to the normal fast path automatically.
  function getHiResVolume() {
    if (!state.hiRes) return null;

    const cube = getActiveCube();
    if (cube && cube.hiResVolumeCache) {
      return cube.hiResVolumeCache;
    }

    try {
      const volume = Supersample.buildHighResVolumeData(state.rawCubeText, {
        factor: HI_RES_FACTOR,
        smoothSigma: HI_RES_SIGMA
      });
      if (cube) cube.hiResVolumeCache = volume; // may be null if the field is empty
      return volume;
    } catch (err) {
      alert("Could not build a high-resolution isosurface:\n" + err.message);
      state.hiRes = false;
      if (el.isoHiRes) el.isoHiRes.checked = false;
      return null;
    }
  }

  function showIsoSpinner() {
    el.isoSpinner.hidden = false;
  }

  function hideIsoSpinner() {
    el.isoSpinner.hidden = true;
  }

  // ---- PNG export ----
  const BEST_VIEW_LABELS = ["top", "front", "side"];

  function updateBestViewLabel(active) {
    if (active) {
      el.bestViewBtn.textContent = `Best view: ${BEST_VIEW_LABELS[active.index]} ${active.index + 1}/3`;
      el.bestViewBtn.classList.add("active");
    } else if (!Viewer.isAtBestView()) {
      el.bestViewBtn.textContent = "Best view";
      el.bestViewBtn.classList.remove("active");
    }
  }

  function applyLegendScale() {
    Viewer.setLegendScale(state.legendScale);
    if (SliceView) SliceView.requestRender(); // the 2D legend too
    for (const b of el.legendSize.querySelectorAll(".seg-opt")) {
      const on = parseFloat(b.dataset.scale) === state.legendScale;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
  }

  // "_iso0.06" — appended to every exported PNG/ZIP name. The isovalue
  // is a global sidebar setting, so one value describes every image.
  function isoTag() {
    return `_iso${UI.formatIso(state.iso.isovalue)}`;
  }

  // "_slice" / "_3d-slice" (+ "_off0.5" for a shifted plane) for 2D exports.
  function contentTag(content) {
    if (content === "3d") return "";
    const off = state.slice.offset;
    const offTag = off ? `_off${Number(off.toFixed(2))}` : "";
    return (content === "2d" ? "_slice" : "_3d-slice") + offTag;
  }

  // The image for Export PNG / Copy PNG / Save all: what the viewer shows.
  // 3D: the usual export. 2D: the slice map with a scale bar beside it.
  // 3D + 2D: both side by side (legend, axes and scale bar on the right).
  // lock: 2D framing of an earlier render (Save all: same scale in every image).
  async function renderViewPNG(lockOut = null) {
    const o = pngOptions();
    if (state.viewMode === "3d") return Viewer.exportPNG(o);
    const r2 = await SliceView.renderRaw({ scale: o.scale, lock: lockOut && lockOut.lock });
    if (lockOut && !lockOut.lock) lockOut.lock = r2.lock;
    if (state.viewMode === "2d") {
      // finished like a 3D export: cropped, legend in a free corner
      return Viewer.exportSliceImage(r2, {
        dpi: o.dpi,
        legendElements: state.showLegend ? r2.elements : [],
        scaleBar: state.slice.showScaleBar
      });
    }
    const r3 = await Viewer.renderRaw({ scale: o.scale });
    return Viewer.composeGrid(
      [{ images: [{ dataUrl: r3.dataUrl, group: "3d" }, { dataUrl: r2.dataUrl, group: "2d" }] }],
      {
        cols: 1, rows: 1,
        scale: Math.min(r3.effScale, r2.effScale),
        legendElements: r3.legendElements,
        axesQuat: r3.axesQuat,
        scaleBar: state.slice.showScaleBar ? { pxPerA: r2.pxPerA } : null,
        dpi: o.dpi,
        maxDim: 8192
      }
    );
  }

  // Export options for the chosen factor. dpi scales with it (100 dpi per
  // 1x, so 3x = 300 dpi as before): the printed size stays the same,
  // higher factors just make it sharper.
  function pngOptions() {
    return { scale: state.pngScale, dpi: 100 * state.pngScale };
  }

  function updateResPicker() {
    el.resOpts.forEach((b) => {
      const on = parseInt(b.dataset.scale, 10) === state.pngScale;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    });
    let size = viewerInitialized ? Viewer.exportSize(state.pngScale) : null;
    if (size && state.viewMode !== "3d") {
      const r = el.viewer2d.getBoundingClientRect();
      const s2 = { width: Math.round(r.width * state.pngScale), height: Math.round(r.height * state.pngScale) };
      size = state.viewMode === "2d"
        ? { ...s2, limited: false }
        : { width: size.width + s2.width, height: Math.max(size.height, s2.height), limited: size.limited };
    }
    if (size) {
      el.resSize.textContent = `≤ ${size.width} × ${size.height} px`;
      el.resSize.title = (size.limited
        ? "Limited by your graphics card's maximum render size. "
        : "") + "Maximum size before the image is cropped to the molecule; the saved PNG is usually smaller. " + `${100 * state.pngScale} dpi.`;
    } else {
      el.resSize.textContent = "";
      el.resSize.title = "";
    }
  }

  function exportPNG() {
    if (!viewerInitialized) return;
    const originalLabel = el.exportPngBtn.textContent;
    el.exportPngBtn.disabled = true;
    el.exportPngBtn.textContent = "Rendering…";

    renderViewPNG()
      .then((dataUrl) => {
        downloadDataUrl(dataUrl, `${state.fileBaseName}${contentTag(state.viewMode)}${isoTag()}.png`);
      })
      .catch((err) => {
        alert("Could not export PNG:\n" + err.message);
      })
      .finally(() => {
        el.exportPngBtn.disabled = false;
        el.exportPngBtn.textContent = originalLabel;
      });
  }

  // Copies the exact same image as "Export PNG" to the clipboard, e.g.
  // to paste straight into PowerPoint/Word/a chat. The ClipboardItem gets
  // a *promise* for the blob, created synchronously inside the click
  // handler — Safari only allows clipboard writes that start within the
  // user gesture, and the render itself takes a moment.
  function copyPNG() {
    if (!viewerInitialized) return;
    if (!navigator.clipboard || typeof window.ClipboardItem === "undefined") {
      alert("Copying images isn't supported by this browser here.\nUse Export PNG instead.");
      return;
    }
    const btn = el.copyPngBtn;
    const originalLabel = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Rendering…";

    const blobPromise = renderViewPNG()
      .then((dataUrl) => fetch(dataUrl))
      .then((res) => res.blob());

    navigator.clipboard
      .write([new ClipboardItem({ "image/png": blobPromise })])
      .then(() => {
        btn.textContent = "Copied ✓";
        setTimeout(() => { btn.textContent = originalLabel; }, 1500);
      })
      .catch((err) => {
        btn.textContent = originalLabel;
        alert("Could not copy the image to the clipboard:\n" + err.message + "\nUse Export PNG instead.");
      })
      .finally(() => {
        btn.disabled = false;
      });
  }

  // Exports every loaded cube as a PNG — same view (camera kept for cubes
  // of the same molecule), same sidebar settings, same export pipeline
  // as "Export PNG" — and downloads them together as one ZIP, so the
  // browser doesn't ask about multiple downloads.
  //
  // Cubes whose isosurface hasn't been built yet (never shown, or shown
  // with other settings) are simply built on the way, so they take a bit
  // longer; nothing is skipped. At the end the previously active cube is
  // shown again.
  async function saveAllPNGs() {
    if (!viewerInitialized || state.busy || state.cubes.length === 0) return;

    const btn = el.saveAllPngBtn;
    const originalLabel = btn.textContent;
    const exportBtns = [el.exportPngBtn, el.copyPngBtn, btn];
    const startId = state.activeId;
    const queue = [...state.cubes];
    const files = [];
    const usedNames = new Set();
    const failed = [];
    const sliceLock = {}; // 2D maps: framing of the first one for all

    state.busy = true;
    document.body.classList.add("is-busy");
    exportBtns.forEach((b) => { b.disabled = true; });

    try {
      for (let i = 0; i < queue.length; i++) {
        const cube = queue[i];
        if (!state.cubes.includes(cube)) continue;
        btn.textContent = `Rendering ${i + 1}/${queue.length}…`;
        try {
          await activateCube(cube.id);
          const dataUrl = await renderViewPNG(sliceLock);

          const tag = contentTag(state.viewMode) + isoTag();
          let name = `${cube.baseName}${tag}.png`;
          for (let n = 2; usedNames.has(name.toLowerCase()); n++) name = `${cube.baseName}_${n}${tag}.png`;
          usedNames.add(name.toLowerCase());

          files.push({ name, data: ZipStore.dataUrlToBytes(dataUrl) });
        } catch (err) {
          failed.push(`${cube.name}: ${err.message}`);
        }
      }

      if (files.length) {
        btn.textContent = "Packing ZIP…";
        const zip = ZipStore.build(files);
        const zipName = files.length === 1 ? files[0].name.replace(/\.png$/, "") : `mo-viewer-images${contentTag(state.viewMode)}${isoTag()}`;
        downloadBlob(zip, `${zipName}.zip`);
      }
      if (failed.length) {
        alert("Some images could not be exported:\n" + failed.join("\n"));
      }
    } finally {
      if (state.cubes.some((c) => c.id === startId)) await activateCube(startId);
      state.busy = false;
      document.body.classList.remove("is-busy");
      exportBtns.forEach((b) => { b.disabled = false; });
      btn.textContent = originalLabel;
    }
  }

  // ================= Isovalue per cube, integrals, Flip sign =================

  // Sidebar isovalue: cubes in squared units (A², A·B) keep their own
  // value, every other cube uses the common one (state.isoGlobal).
  function setIsoValue(v) {
    state.iso.isovalue = v;
    const cube = getActiveCube();
    if (cube && cube.isoOwn != null) cube.isoOwn = v;
    else state.isoGlobal = v;
  }

  const ISO_ROW_TITLE = "Log scale. Type a value and press Enter; ↑ / ↓ step, Shift = 10 steps";
  function applyCubeIso(cube) {
    const own = !!cube && cube.isoOwn != null;
    const v = own ? cube.isoOwn : state.isoGlobal;
    const row = el.isoValue.closest(".control-row");
    row.classList.toggle("iso-own", own);
    row.title = own ? "Own isovalue of this cube (squared units, e.g. A² or A·B). " + ISO_ROW_TITLE : ISO_ROW_TITLE;
    if (state.iso.isovalue === v) return;
    state.iso.isovalue = v;
    if (fields.isoValue) {
      el.isoValue.value = UI.isoValueToSlider(v);
      fields.isoValue.set(v);
    }
  }

  // "orbital" | "density" | "signed" (density difference, product)
  function cubeKind(cube) {
    if (cube.kind) return cube.kind;
    if (cube.stats) return cube.stats.density ? "density" : "orbital";
    return null;
  }

  function ensureStats(cube, grid = null) {
    if (!cube.stats) cube.stats = CubeMath.stats(grid || CubeMath.readGrid(cube.raw));
    return cube.stats;
  }

  // Integral shown next to the file name, by what the cube holds.
  function integralText(cube) {
    const s = cube.stats;
    if (!s) return null;
    const k = cubeKind(cube);
    if (k === "density") return { text: `∫ρ = ${s.int.toFixed(2)}`, title: "∫ρ dV over the cube box = number of electrons (atomic units)" };
    if (k === "signed") return { text: `∫ = ${fmtInt(s.int)}`, title: "∫ dV over the cube box (atomic units)" };
    return { text: `∫ψ² = ${s.int2.toFixed(3)}`, title: "∫ψ² dV over the cube box. ≈ 1 for a complete orbital; below ~0.99 the box cuts part of it off" };
  }

  function fmtInt(x) {
    const r = Math.abs(x) < 5e-5 ? 0 : x; // no "-0.0000"
    return r.toFixed(4);
  }

  function updateFileMeta(cube) {
    let text = `${cube.name} · ${cube.atoms.length} atoms`;
    const it = integralText(cube);
    if (it) text += ` · ${it.text}`;
    el.fileMeta.textContent = text;
    el.fileMeta.title = it ? it.title : "";
  }

  // Integrals need every voxel value parsed (~0.1–0.3 s for a typical
  // grid), so they are computed shortly after a cube has been shown and
  // only if it is still the active one (arrow keys through many tabs
  // don't pay for every cube on the way).
  function scheduleStats(cube) {
    if (cube.stats || cube.statsTimer) return;
    cube.statsTimer = setTimeout(() => {
      cube.statsTimer = null;
      if (cube.stats || cube.id !== state.activeId || state.busy || !state.cubes.includes(cube)) return;
      try {
        ensureStats(cube);
        updateFileMeta(cube);
      } catch (err) { /* no integrals for this one */ }
    }, 500);
  }

  // Flip sign: negates every value of the active cube (the sign of an
  // orbital is arbitrary — matching colours across calculations / programs).
  function flipActiveCube(on) {
    const cube = getActiveCube();
    if (!cube || state.busy || cube.flipped === on) {
      el.isoFlip.checked = cube ? cube.flipped : false;
      return;
    }
    try {
      cube.raw = CubeMath.flipSign(cube.raw);
    } catch (err) {
      el.isoFlip.checked = cube.flipped;
      alert("Could not flip the sign of this cube:\n" + err.message);
      return;
    }
    cube.flipped = on;
    cube.baseName = cube.origBaseName + (on ? "_flip" : "");
    if (cube.stats) cube.stats = { ...cube.stats, int: -cube.stats.int, min: -cube.stats.max, max: -cube.stats.min };
    cube.hiResVolumeCache = null;
    cube.sliceField = null;
    if (viewerInitialized) Viewer.dropIsoCache(cube.id);
    renderCubeTabs();
    activateCube(cube.id); // new text → reloaded, camera kept (same geometry)
  }

  // ================= Math dialog (a·A + b·B, A·B, A²) =================
  //
  // Works on the voxel values: B is interpolated onto A's grid if the two
  // grids differ (B-spline, 0 outside B's box). The result gets A's grid,
  // header and atoms and becomes a normal tab (3D, slice, export, Combine)
  // or is downloaded as a .cube file.
  const math = {
    op: "lin",
    a: null,          // cube ids
    b: null,          // null = (none), only for a·A + b·B
    nameEdited: false,
    grids: new Map(), // id → { raw, g }  (cleared on close)
    onGrid: new Map(), // "a:b" → B's values on A's grid
    infoTimer: null
  };

  function bindMathDialog() {
    el.mathOpenBtn.addEventListener("click", openMath);
    el.mathClose.addEventListener("click", closeMath);
    el.mathDialog.addEventListener("mousedown", (e) => {
      if (e.target === el.mathDialog) closeMath();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !el.mathDialog.hidden) { e.preventDefault(); closeMath(); }
    });
    el.mathOp.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b || math.op === b.dataset.op) return;
      math.op = b.dataset.op;
      if (math.op === "mul" && math.b == null) math.b = defaultB();
      renderMathSelects();
      updateMathControls();
      scheduleMathInfo();
    });
    el.mathA.addEventListener("change", () => {
      math.a = Number(el.mathA.value);
      updateMathControls();
      scheduleMathInfo();
    });
    el.mathB.addEventListener("change", () => {
      math.b = el.mathB.value === "" ? null : Number(el.mathB.value);
      updateMathControls();
      scheduleMathInfo();
    });
    for (const inp of [el.mathCa, el.mathCb]) {
      inp.addEventListener("input", () => updateMathControls());
    }
    el.mathPresets.addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      el.mathCa.value = b.dataset.a;
      el.mathCb.value = b.dataset.b;
      if (math.b == null) math.b = defaultB();
      renderMathSelects();
      updateMathControls();
      scheduleMathInfo();
    });
    el.mathName.addEventListener("input", () => { math.nameEdited = el.mathName.value.trim() !== ""; });
    el.mathName.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); mathAddTab(); }
    });
    el.mathAdd.addEventListener("click", mathAddTab);
    el.mathSave.addEventListener("click", mathSaveCube);
  }

  function defaultB() {
    const others = state.cubes.filter((c) => c.id !== math.a);
    return (others[0] || state.cubes[0] || {}).id ?? null;
  }

  function openMath() {
    if (!viewerInitialized || state.busy || state.cubes.length < 1) return;
    const ids = state.cubes.map((c) => c.id);
    math.a = state.activeId;
    if (math.b != null && (!ids.includes(math.b) || math.b === math.a)) math.b = null;
    if (math.b == null && (math.op !== "lin" || ids.length > 1)) math.b = defaultB();
    math.nameEdited = false;
    el.mathName.value = "";
    el.mathDialog.hidden = false;
    renderMathSelects();
    updateMathControls();
    el.mathClose.focus();
    scheduleMathInfo();
  }

  function closeMath() {
    if (math.busy) return;
    el.mathDialog.hidden = true;
    math.grids.clear();
    math.onGrid.clear();
    el.mathOpenBtn.focus();
  }

  function renderMathSelects() {
    const fill = (sel, value, withNone) => {
      sel.innerHTML = "";
      if (withNone) {
        const o = document.createElement("option");
        o.value = "";
        o.textContent = "(none)";
        sel.appendChild(o);
      }
      for (const c of state.cubes) {
        const o = document.createElement("option");
        o.value = String(c.id);
        o.textContent = c.baseName;
        sel.appendChild(o);
      }
      sel.value = value == null ? "" : String(value);
    };
    if (!state.cubes.some((c) => c.id === math.a)) math.a = state.cubes.length ? state.cubes[0].id : null;
    if (math.b != null && !state.cubes.some((c) => c.id === math.b)) math.b = null;
    if (math.op === "mul" && math.b == null) math.b = defaultB();
    fill(el.mathA, math.a, false);
    fill(el.mathB, math.b, math.op === "lin");
  }

  const cubeById = (id) => state.cubes.find((c) => c.id === id) || null;

  function readCoef(input) {
    const v = parseFloat(input.value);
    return Number.isFinite(v) ? v : null;
  }

  function updateMathControls() {
    for (const b of el.mathOp.querySelectorAll(".seg-opt")) {
      const on = b.dataset.op === math.op;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    const lin = math.op === "lin";
    const useB = math.op !== "sq";
    for (const n of el.mathDialog.querySelectorAll(".math-b-part")) n.hidden = !useB;
    el.mathCb.hidden = !useB;
    el.mathPresets.hidden = !lin;
    el.mathCa.disabled = !lin;
    el.mathCb.disabled = !lin || math.b == null;
    el.mathCa.style.visibility = lin ? "" : "hidden";
    el.mathCb.style.visibility = lin ? "" : "hidden";

    const okCoef = !lin || (readCoef(el.mathCa) != null && (math.b == null || readCoef(el.mathCb) != null));
    el.mathCa.classList.toggle("invalid", lin && readCoef(el.mathCa) == null);
    el.mathCb.classList.toggle("invalid", lin && math.b != null && readCoef(el.mathCb) == null);
    const ok = okCoef && math.a != null && (math.op !== "mul" || math.b != null);
    el.mathAdd.disabled = !ok || !!math.busy;
    el.mathSave.disabled = !ok || !!math.busy;
    el.mathName.placeholder = ok ? defaultMathName() : "";
  }

  function coefText(c) {
    return String(Number(c.toPrecision(3)));
  }

  // "MO_12-MO_13", "0.707_MO_12+0.707_MO_13", "MO_12_x_MO_13", "MO_12_sq"
  function defaultMathName() {
    const A = cubeById(math.a), B = cubeById(math.b);
    if (!A) return "";
    if (math.op === "sq") return `${A.baseName}_sq`;
    if (math.op === "mul") return B ? `${A.baseName}_x_${B.baseName}` : "";
    const term = (c, n) => (c === 1 ? n : c === -1 ? `-${n}` : `${coefText(c)}_${n}`);
    const a = readCoef(el.mathCa), b = readCoef(el.mathCb);
    if (a == null) return "";
    let name = a === 0 ? "" : term(a, A.baseName);
    if (B && b != null && b !== 0) {
      const t = term(b, B.baseName);
      name = name ? name + (t.startsWith("-") ? t : `+${t}`) : t;
    }
    return name || "zero";
  }

  function mathFileName() {
    const typed = el.mathName.value.trim();
    const name = (typed || defaultMathName() || "result").replace(/\.(cube|cub)$/i, "");
    return name.replace(/[^\p{L}\p{N} ._+\-()]/gu, "_");
  }

  function mathGrid(cube) {
    const hit = math.grids.get(cube.id);
    if (hit && hit.raw === cube.raw) return hit.g;
    const g = CubeMath.readGrid(cube.raw);
    math.grids.set(cube.id, { raw: cube.raw, g });
    ensureStats(cube, g);
    return g;
  }

  function mathValsB(A, B) {
    const key = `${A.id}:${B.id}`;
    const hit = math.onGrid.get(key);
    if (hit && hit.rawA === A.raw && hit.rawB === B.raw) return hit;
    const gA = mathGrid(A), gB = mathGrid(B);
    const same = CubeMath.compareGrids(gA, gB) === "same";
    const vals = same ? gB.values : CubeMath.resample(gB, gA);
    const entry = { rawA: A.raw, rawB: B.raw, same, vals, overlap: CubeMath.overlap(gA, vals) };
    math.onGrid.set(key, entry);
    return entry;
  }

  // Integrals of A and B (and their overlap) for the info table. Parsing
  // the grids takes a moment, so the dialog paints first.
  function scheduleMathInfo() {
    el.mathIntA.textContent = "…";
    el.mathIntB.textContent = "…";
    el.mathIntAB.textContent = "…";
    if (math.infoTimer) cancelAnimationFrame(math.infoTimer);
    math.infoTimer = requestAnimationFrame(() => {
      math.infoTimer = requestAnimationFrame(() => {
        math.infoTimer = null;
        refreshMathInfo();
      });
    });
  }

  function intRow(cube, letter, labelEl, valueEl) {
    const s = ensureStats(cube);
    const k = cubeKind(cube);
    if (k === "orbital") {
      labelEl.textContent = `∫${letter}² dV`;
      valueEl.textContent = s.int2.toFixed(4);
    } else {
      labelEl.textContent = `∫${letter} dV`;
      valueEl.textContent = fmtInt(s.int);
    }
  }

  function refreshMathInfo() {
    if (el.mathDialog.hidden) return;
    const A = cubeById(math.a), B = math.op === "sq" ? null : cubeById(math.b);
    const msgs = [];
    let warn = false;
    try {
      if (A) {
        mathGrid(A);
        intRow(A, "A", el.mathIntALabel, el.mathIntA);
      }
      if (A && B) {
        mathGrid(B);
        intRow(B, "B", el.mathIntBLabel, el.mathIntB);
        const r = mathValsB(A, B);
        el.mathIntAB.textContent = fmtInt(r.overlap);
        if (!sameGeometry(A.atoms, B.atoms)) {
          warn = true;
          msgs.push("A and B are different molecules or geometries — the result is not meaningful.");
        } else if (!r.same) {
          msgs.push("Different grids: B is interpolated onto A's grid.");
        }
      } else {
        el.mathIntB.textContent = "–";
        el.mathIntAB.textContent = "–";
      }
    } catch (err) {
      warn = true;
      msgs.push("Could not read the cube grid: " + err.message);
    }
    el.mathMsg.textContent = msgs.join(" ");
    el.mathMsg.classList.toggle("warn", warn);
  }

  // The result as cube text plus what the new tab needs to know.
  function computeMathResult() {
    const A = cubeById(math.a);
    if (!A) throw new Error("No cube selected.");
    const op = math.op;
    const B = op === "sq" ? null : cubeById(math.b);
    if (op === "mul" && !B) throw new Error("Choose a cube B.");
    const a = op === "lin" ? readCoef(el.mathCa) : 1;
    const b = op === "lin" && B ? readCoef(el.mathCb) : 0;
    if (a == null || b == null) throw new Error("Enter numbers for the factors a and b.");

    const gA = mathGrid(A);
    const valsB = B ? mathValsB(A, B).vals : null;
    const vals = CubeMath.compute(op, gA, valsB, a, b);
    const formula = op === "sq" ? "A^2" : op === "mul" ? "A*B" : (B ? `${coefText(a)}*A ${b < 0 ? "-" : "+"} ${coefText(Math.abs(b))}*B` : `${coefText(a)}*A`);
    const name = mathFileName();
    const raw = CubeMath.writeCube(
      A.raw, vals, gA.counts,
      `MO-Viewer: ${formula}`,
      `A = ${A.name}${B ? `, B = ${B.name}` : ""}`
    );

    const kA = cubeKind(A), kB = B ? cubeKind(B) : null;
    const isoOf = (c) => (c.isoOwn != null ? c.isoOwn : state.isoGlobal);
    const sig2 = (x) => Number(x.toPrecision(2));
    let kind, isoOwn = null;
    if (op === "sq") {
      kind = "density";
      isoOwn = sig2(isoOf(A) * isoOf(A));
    } else if (op === "mul") {
      kind = "signed";
      isoOwn = sig2(isoOf(A) * isoOf(B));
    } else {
      const allOrbital = kA === "orbital" && (!B || b === 0 || kB === "orbital");
      kind = allOrbital ? "orbital" : (kA === "density" && (!B || b === 0) && a > 0 ? "density" : "signed");
      isoOwn = A.isoOwn;
    }
    return { A, B, raw, name, kind, isoOwn, stats: CubeMath.stats(gA, vals) };
  }

  // Runs fn after the button label has been painted (the work blocks).
  function mathBusy(btn, label, fn) {
    if (math.busy) return;
    math.busy = true;
    const old = btn.textContent;
    btn.textContent = label;
    el.mathAdd.disabled = el.mathSave.disabled = true;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      try {
        fn();
      } catch (err) {
        alert("Could not compute the result:\n" + err.message);
      } finally {
        math.busy = false;
        btn.textContent = old;
        if (!el.mathDialog.hidden) updateMathControls();
      }
    }));
  }

  function mathAddTab() {
    if (el.mathAdd.disabled) return;
    mathBusy(el.mathAdd, "Computing…", () => {
      const r = computeMathResult();
      const cube = newCube(`${r.name}.cube`, { atoms: r.A.atoms, raw: r.raw }, {
        computed: true,
        sources: r.B ? [r.A.id, r.B.id] : [r.A.id],
        kind: r.kind,
        isoOwn: r.isoOwn,
        stats: r.stats
      });
      state.cubes.splice(resultTabIndex(cube.sources), 0, cube);
      math.busy = false;
      closeMath();
      renderCubeTabs();
      activateCube(cube.id);
    });
  }

  // Where a new result tab goes: behind the later of its input tabs and
  // behind the results already hanging there (from these inputs or from
  // results of them), so results stay in the order they were made.
  function resultTabIndex(sourceIds) {
    const family = new Set(sourceIds);
    let i = Math.max(...sourceIds.map((id) => state.cubes.findIndex((c) => c.id === id)));
    while (i + 1 < state.cubes.length) {
      const next = state.cubes[i + 1];
      if (!next.computed || !(next.sources || []).some((id) => family.has(id))) break;
      family.add(next.id);
      i++;
    }
    return i + 1;
  }

  function mathSaveCube() {
    if (el.mathSave.disabled) return;
    mathBusy(el.mathSave, "Computing…", () => {
      const r = computeMathResult();
      downloadBlob(new Blob([r.raw], { type: "chemical/x-cube" }), `${r.name}.cube`);
    });
  }

  // ================= Combine (2–4 cubes in one image) =================
  //
  // A modal dialog: pick 2–4 loaded cubes, order them, edit their panel
  // labels, choose a layout; the preview is rendered at 1x, Copy/Save
  // render again at the PNG 1x–4x setting. Each panel is rendered by
  // briefly activating its cube (so it uses that cube's surface, labels,
  // the current view and sidebar settings); afterwards the previously
  // active cube is shown again. Composition: Viewer.composeGrid (one
  // common crop for all panels, legend + axes once on the right).
  const COMBINE_MAX = 4;
  const combine = {
    order: [],            // selected cube ids, in panel order
    labels: new Map(),    // id → panel label (default: file name)
    layout: "auto",       // auto | row | column | grid
    content: "3d",        // 3d | 2d | both (3D and slice side by side)
    labelScale: 1,        // panel label size relative to default (1–3)
    cache: new Map(),     // id → preview render (1x), valid while open
    rendering: false,
    queued: false,
    composeTimer: null
  };

  function combineGrid(n, layout) {
    if (layout === "column") return { cols: 1, rows: n };
    if (layout === "grid" && n === 4) return { cols: 2, rows: 2 };
    if (layout === "row") return { cols: n, rows: 1 };
    if (n === 4) return { cols: 2, rows: 2 }; // auto
    // auto: 3D + 2D pairs are wide → one below the other
    return combine.content === "both" ? { cols: 1, rows: n } : { cols: n, rows: 1 };
  }

  // Smallest factor actually rendered in a combine raw ({ r3, r2 }).
  function rawEffScale(r) {
    return Math.min(r.r3 ? r.r3.effScale : Infinity, r.r2 ? r.r2.effScale : Infinity);
  }

  function combineLabel(id) {
    if (combine.labels.has(id)) return combine.labels.get(id);
    const cube = state.cubes.find((c) => c.id === id);
    return cube ? cube.baseName : "";
  }

  function combineFileName() {
    const names = combine.order
      .map((id) => state.cubes.find((c) => c.id === id))
      .filter(Boolean)
      .map((c) => c.baseName);
    const base = names.length <= 3 ? names.join("+") : `combined_${names.length}x`;
    return `${base}${contentTag(combine.content)}${isoTag()}.png`;
  }

  function bindCombineDialog() {
    el.combineOpenBtn.addEventListener("click", openCombine);
    el.combineClose.addEventListener("click", closeCombine);
    el.combineDialog.addEventListener("mousedown", (e) => {
      if (e.target === el.combineDialog) closeCombine(); // click on backdrop
    });
    // Escape closes the dialog wherever the focus is (after a button
    // was briefly disabled during rendering, focus falls back to <body>).
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !el.combineDialog.hidden) { e.preventDefault(); closeCombine(); }
    });
    el.combineLayout.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b || b.disabled) return;
      combine.layout = b.dataset.layout;
      updateCombineControls();
      scheduleCombineCompose();
    });
    el.combineLetters.addEventListener("change", () => scheduleCombineCompose());
    el.combineContent.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b || combine.rendering) return;
      if (combine.content === b.dataset.content) return;
      combine.content = b.dataset.content;
      combine.cache.clear();
      updateCombineControls();
      refreshCombinePreview();
    });

    // Label size: relative to the default, so it looks the same at any
    // PNG resolution. Remembered in this browser.
    try {
      const saved = parseFloat(localStorage.getItem("moviewer.labelScale"));
      if ([1, 1.5, 2, 3].includes(saved)) combine.labelScale = saved;
    } catch (e) { /* storage unavailable */ }
    el.combineLabelSize.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b) return;
      combine.labelScale = parseFloat(b.dataset.scale);
      try { localStorage.setItem("moviewer.labelScale", String(combine.labelScale)); } catch (err) { /* ignore */ }
      updateCombineControls();
      scheduleCombineCompose();
    });
    el.combineCopy.addEventListener("click", copyCombined);
    el.combineSave.addEventListener("click", saveCombined);
  }

  function openCombine() {
    if (!viewerInitialized || state.busy || state.cubes.length < 2) return;
    const ids = state.cubes.map((c) => c.id);
    combine.order = combine.order.filter((id) => ids.includes(id));
    if (combine.order.length < 2) {
      if (ids.length <= COMBINE_MAX) {
        combine.order = ids.slice();
      } else {
        const start = Math.max(0, ids.indexOf(state.activeId));
        combine.order = Array.from({ length: COMBINE_MAX }, (_, k) => ids[(start + k) % ids.length]);
      }
    }
    combine.cache.clear();
    combine.content = state.viewMode; // start with what the viewer shows
    el.combinePreview.hidden = true;
    el.combinePreview.removeAttribute("src");
    el.combineDialog.hidden = false;
    renderCombineList();
    updateCombineControls();
    el.combineClose.focus();
    refreshCombinePreview();
  }

  function closeCombine() {
    if (combine.rendering) return; // finishes in a moment; avoids a half-switched viewer
    el.combineDialog.hidden = true;
    combine.cache.clear();
    el.combineOpenBtn.focus();
  }

  function renderCombineList() {
    el.combineSelected.innerHTML = "";
    el.combineAvailable.innerHTML = "";
    const n = combine.order.length;

    combine.order.forEach((id, i) => {
      const li = document.createElement("li");
      li.className = "combine-item";

      const pos = document.createElement("span");
      pos.className = "combine-pos";
      pos.textContent = String(i + 1);

      const input = document.createElement("input");
      input.type = "text";
      input.value = combineLabel(id);
      input.placeholder = "(no label)";
      const cube = state.cubes.find((c) => c.id === id);
      input.title = cube ? `Label for ${cube.name}` : "";
      input.setAttribute("aria-label", input.title || "Panel label");
      input.addEventListener("input", () => {
        combine.labels.set(id, input.value);
        scheduleCombineCompose();
      });

      const mk = (txt, title, disabled, fn) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "combine-icon";
        b.textContent = txt;
        b.title = title;
        b.setAttribute("aria-label", title);
        b.disabled = disabled;
        b.addEventListener("click", fn);
        return b;
      };
      const up = mk("↑", "Move up", i === 0, () => moveCombine(i, -1));
      const down = mk("↓", "Move down", i === n - 1, () => moveCombine(i, 1));
      const remove = mk("✕", "Remove from image", false, () => {
        combine.order.splice(i, 1);
        renderCombineList();
        updateCombineControls();
        refreshCombinePreview();
      });

      li.append(pos, input, up, down, remove);
      el.combineSelected.appendChild(li);
    });

    for (const cube of state.cubes) {
      if (combine.order.includes(cube.id)) continue;
      const full = n >= COMBINE_MAX;
      const li = document.createElement("li");
      li.className = "combine-item" + (full ? " disabled" : "");
      const add = document.createElement("button");
      add.type = "button";
      add.className = "combine-icon";
      add.textContent = "+";
      add.title = full ? `At most ${COMBINE_MAX} cubes` : "Add to image";
      add.setAttribute("aria-label", `Add ${cube.name}`);
      add.disabled = full;
      add.addEventListener("click", () => {
        combine.order.push(cube.id);
        renderCombineList();
        updateCombineControls();
        refreshCombinePreview();
      });
      const name = document.createElement("span");
      name.className = "combine-name";
      name.textContent = cube.baseName;
      name.title = cube.name;
      li.append(add, name);
      el.combineAvailable.appendChild(li);
    }

    el.combineCount.textContent = `${n} of max. ${COMBINE_MAX}`;
  }

  function moveCombine(i, dir) {
    const j = i + dir;
    if (j < 0 || j >= combine.order.length) return;
    [combine.order[i], combine.order[j]] = [combine.order[j], combine.order[i]];
    renderCombineList();
    scheduleCombineCompose(); // same renders, new order
  }

  function updateCombineControls() {
    const n = combine.order.length;
    if (combine.layout === "grid" && n !== 4) combine.layout = "auto";
    for (const b of el.combineLayout.querySelectorAll(".seg-opt")) {
      const on = b.dataset.layout === combine.layout;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
      b.disabled = b.dataset.layout === "grid" && n !== 4;
    }
    for (const b of el.combineLabelSize.querySelectorAll(".seg-opt")) {
      const on = parseFloat(b.dataset.scale) === combine.labelScale;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    for (const b of el.combineContent.querySelectorAll(".seg-opt")) {
      const on = b.dataset.content === combine.content;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
      b.disabled = combine.rendering;
    }
    const ok = n >= 2 && !combine.rendering;
    el.combineCopy.disabled = !ok;
    el.combineSave.disabled = !ok;
    el.combineClose.disabled = combine.rendering;
  }

  // Renders the panels for `ids` at `scale` by activating each cube in
  // turn; returns the raw renders. Restores the previously active cube.
  async function renderCombinePanels(ids, scale, useCache, onProgress) {
    const startId = state.activeId;
    const out = [];
    let lock = null; // 2D maps: framing of the first panel for all panels
    if (useCache) {
      const firstCached = ids.map((id) => combine.cache.get(id)).find((r) => r && r.r2);
      if (firstCached) lock = firstCached.r2.lock;
    }
    state.busy = true;
    document.body.classList.add("is-busy");
    try {
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        if (useCache && combine.cache.has(id)) {
          out.push(combine.cache.get(id));
          continue;
        }
        if (onProgress) onProgress(i + 1, ids.length);
        await activateCube(id);
        const raw = {};
        if (combine.content !== "2d") raw.r3 = await Viewer.renderRaw({ scale });
        if (combine.content !== "3d") {
          raw.r2 = await SliceView.renderRaw({ scale, lock });
          if (!lock) lock = raw.r2.lock;
        }
        if (useCache) combine.cache.set(id, raw);
        out.push(raw);
      }
    } finally {
      if (state.activeId !== startId && state.cubes.some((c) => c.id === startId)) await activateCube(startId);
      state.busy = false;
      document.body.classList.remove("is-busy");
    }
    return out;
  }

  async function composeCombined(raws, scale) {
    const n = raws.length;
    const { cols, rows } = combineGrid(n, combine.layout);
    const legendElements = [];
    for (const r of raws) {
      if (r.r3) for (const e of r.r3.legendElements) if (!legendElements.includes(e)) legendElements.push(e);
      if (r.r2 && state.showLegend) for (const e of r.r2.elements || []) if (!legendElements.includes(e)) legendElements.push(e);
    }
    const first2d = raws.find((r) => r.r2);
    return Viewer.composeGrid(
      raws.map((r, i) => ({
        label: combineLabel(combine.order[i]).trim(),
        images: [
          ...(r.r3 ? [{ dataUrl: r.r3.dataUrl, group: "3d" }] : []),
          ...(r.r2 ? [{ dataUrl: r.r2.dataUrl, group: "2d" }] : [])
        ]
      })),
      {
        cols,
        rows,
        letters: el.combineLetters.checked,
        labelScale: combine.labelScale,
        scale: Math.min(...raws.map(rawEffScale)) || scale,
        legendElements,
        axesQuat: raws[0].r3 ? raws[0].r3.axesQuat : null,
        scaleBar: first2d && state.slice.showScaleBar ? { pxPerA: first2d.r2.pxPerA } : null,
        dpi: 100 * state.pngScale,
        maxDim: 8192
      }
    );
  }

  // Re-renders missing preview panels (1x), then composes.
  async function refreshCombinePreview() {
    if (el.combineDialog.hidden) return;
    if (combine.order.length < 2) {
      el.combinePreview.hidden = true;
      el.combineStatus.textContent = "Select 2–4 cubes";
      el.combineSize.textContent = "";
      updateCombineControls();
      return;
    }
    if (combine.rendering) { combine.queued = true; return; }
    combine.rendering = true;
    updateCombineControls();
    let failed = false;
    try {
      const ids = combine.order.slice();
      await renderCombinePanels(ids, 1, true, (i, n) => {
        el.combineStatus.textContent = `Rendering preview ${i}/${n}…`;
      });
    } catch (err) {
      failed = true;
      el.combinePreview.hidden = true;
      el.combineStatus.textContent = "Preview failed: " + err.message;
    } finally {
      combine.rendering = false;
      updateCombineControls();
    }
    // Without this a failing panel was rendered again and again (the
    // compose step below re-requests missing panels).
    if (failed && !combine.queued) return;
    if (combine.queued) {
      combine.queued = false;
      return refreshCombinePreview();
    }
    await composeCombinePreview();
  }

  function scheduleCombineCompose() {
    clearTimeout(combine.composeTimer);
    combine.composeTimer = setTimeout(() => {
      if (combine.order.every((id) => combine.cache.has(id))) composeCombinePreview();
      else refreshCombinePreview();
    }, 120);
  }

  async function composeCombinePreview() {
    if (el.combineDialog.hidden || combine.order.length < 2) return;
    const raws = combine.order.map((id) => combine.cache.get(id));
    if (raws.some((r) => !r)) return refreshCombinePreview();
    try {
      const url = await composeCombined(raws, 1);
      el.combinePreview.src = url;
      el.combinePreview.hidden = false;
      el.combineStatus.textContent = "";
      await el.combinePreview.decode().catch(() => {});
      updateCombineSize();
    } catch (err) {
      el.combineStatus.textContent = "Preview failed: " + err.message;
    }
  }

  // Estimated final size at the chosen factor (the preview is 1x).
  function updateCombineSize() {
    if (el.combineDialog.hidden || el.combinePreview.hidden || !el.combinePreview.naturalWidth) return;
    const raws = combine.order.map((id) => combine.cache.get(id)).filter(Boolean);
    const f = state.pngScale / (raws.length ? Math.min(...raws.map(rawEffScale)) || 1 : 1);
    let w = el.combinePreview.naturalWidth * f, h = el.combinePreview.naturalHeight * f;
    const fit = Math.min(1, 8192 / Math.max(w, h));
    w = Math.round(w * fit); h = Math.round(h * fit);
    el.combineSize.textContent = `≈ ${w} × ${h} px · ${100 * state.pngScale} dpi`;
  }

  // Full-resolution render for Copy/Save.
  async function buildCombinedFull(btn) {
    const label = btn.textContent;
    combine.rendering = true;
    updateCombineControls();
    try {
      const ids = combine.order.slice();
      const raws = await renderCombinePanels(ids, state.pngScale, false, (i, n) => {
        btn.textContent = `Rendering ${i}/${n}…`;
      });
      btn.textContent = "Composing…";
      return await composeCombined(raws, state.pngScale);
    } finally {
      combine.rendering = false;
      btn.textContent = label;
      updateCombineControls();
    }
  }

  async function saveCombined() {
    if (combine.order.length < 2 || combine.rendering) return;
    try {
      const url = await buildCombinedFull(el.combineSave);
      downloadDataUrl(url, combineFileName());
    } catch (err) {
      alert("Could not create the combined image:\n" + err.message);
    }
  }

  function copyCombined() {
    if (combine.order.length < 2 || combine.rendering) return;
    if (!navigator.clipboard || typeof window.ClipboardItem === "undefined") {
      alert("Copying images isn't supported by this browser here.\nUse Save PNG instead.");
      return;
    }
    const btn = el.combineCopy;
    // ClipboardItem gets the promise synchronously (Safari user-gesture rule).
    const blobPromise = buildCombinedFull(btn).then((url) => fetch(url)).then((r) => r.blob());
    navigator.clipboard
      .write([new ClipboardItem({ "image/png": blobPromise })])
      .then(() => {
        btn.textContent = "Copied ✓";
        setTimeout(() => { btn.textContent = "Copy PNG"; }, 1500);
      })
      .catch((err) => {
        alert("Could not copy the image to the clipboard:\n" + err.message + "\nUse Save PNG instead.");
      });
  }

  function downloadDataUrl(dataUrl, filename) {
    const a = document.createElement("a");
    a.href = dataUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    downloadDataUrl(url, filename);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---- Settings save / load / reset ----
  // "Settings" = everything on the right-hand sidebar: the isosurface
  // controls, the molecule controls (bond tolerance/radius, legend),
  // and the per-element radius/color/visibility overrides. Per-atom
  // labels and the loaded molecule itself are deliberately not part of
  // this — those aren't sidebar settings, they're per-file state.
  function collectSettings() {
    return {
      version: 1,
      iso: { ...state.iso, isovalue: state.isoGlobal },
      bondTolerancePct: state.bondTolerancePct,
      bondRadius: state.bondRadius,
      showLegend: state.showLegend,
      legendScale: state.legendScale,
      keepHeteroH: state.keepHeteroH,
      hiRes: state.hiRes,
      showAxes: state.showAxes,
      slice: {
        offset: state.slice.offset,
        down: state.slice.down,
        density: state.slice.density,
        fill: state.slice.fill,
        nodeLine: state.slice.nodeLine,
        atomDist: state.slice.atomDist,
        atomFilter: state.slice.atomFilter,
        showScaleBar: state.slice.showScaleBar,
        showPlane: state.slice.showPlane
      },
      elements: {
        radius: Object.fromEntries(state.radiusOverrides),
        color: Object.fromEntries(state.colorOverrides),
        hidden: [...state.hiddenElements]
      }
    };
  }

  function applySettings(settings) {
    if (!settings || typeof settings !== "object") return;

    const iso = settings.iso || {};
    state.iso = {
      isovalue: typeof iso.isovalue === "number" ? iso.isovalue : DEFAULT_SETTINGS.iso.isovalue,
      posColor: iso.posColor || DEFAULT_SETTINGS.iso.posColor,
      negColor: iso.negColor || DEFAULT_SETTINGS.iso.negColor,
      opacity: typeof iso.opacity === "number" ? iso.opacity : DEFAULT_SETTINGS.iso.opacity,
      showPos: typeof iso.showPos === "boolean" ? iso.showPos : DEFAULT_SETTINGS.iso.showPos,
      showNeg: typeof iso.showNeg === "boolean" ? iso.showNeg : DEFAULT_SETTINGS.iso.showNeg
    };
    state.isoGlobal = state.iso.isovalue;
    applyCubeIso(getActiveCube()); // a squared-unit cube keeps its own value
    state.bondTolerancePct = typeof settings.bondTolerancePct === "number"
      ? settings.bondTolerancePct : DEFAULT_SETTINGS.bondTolerancePct;
    state.bondRadius = typeof settings.bondRadius === "number"
      ? settings.bondRadius : DEFAULT_SETTINGS.bondRadius;
    state.showLegend = typeof settings.showLegend === "boolean"
      ? settings.showLegend : DEFAULT_SETTINGS.showLegend;
    state.legendScale = [1, 1.5, 2, 3].includes(settings.legendScale)
      ? settings.legendScale : DEFAULT_SETTINGS.legendScale;
    state.keepHeteroH = typeof settings.keepHeteroH === "boolean"
      ? settings.keepHeteroH : DEFAULT_SETTINGS.keepHeteroH;
    state.hiRes = typeof settings.hiRes === "boolean"
      ? settings.hiRes : DEFAULT_SETTINGS.hiRes;
    state.showAxes = typeof settings.showAxes === "boolean"
      ? settings.showAxes : DEFAULT_SETTINGS.showAxes;
    Viewer.setAxesEnabled(state.showAxes);

    const sl = settings.slice || {};
    const D = DEFAULT_SETTINGS.slice;
    const numOr = (v, d) => (typeof v === "number" && Number.isFinite(v) ? v : d);
    state.slice.offset = numOr(sl.offset, D.offset);
    state.slice.down = [1, 2, 4, 8, 16, 32].includes(sl.down) ? sl.down : D.down;
    state.slice.density = [1, 2, 3, 4].includes(sl.density) ? sl.density : D.density;
    state.slice.fill = ["off", "bands", "iso", "smooth"].includes(sl.fill) ? sl.fill : D.fill;
    state.slice.nodeLine = typeof sl.nodeLine === "boolean" ? sl.nodeLine : D.nodeLine;
    state.slice.atomDist = numOr(sl.atomDist, D.atomDist);
    state.slice.atomFilter = ["all", "outer", "iso"].includes(sl.atomFilter) ? sl.atomFilter : D.atomFilter;
    state.slice.showPlane = typeof sl.showPlane === "boolean" ? sl.showPlane : D.showPlane;
    state.slice.showScaleBar = typeof sl.showScaleBar === "boolean" ? sl.showScaleBar : D.showScaleBar;

    state.radiusOverrides = new Map();
    state.colorOverrides = new Map();
    state.hiddenElements = new Set();
    const elements = settings.elements || {};
    if (elements.radius) {
      for (const [k, v] of Object.entries(elements.radius)) state.radiusOverrides.set(k, v);
    }
    if (elements.color) {
      for (const [k, v] of Object.entries(elements.color)) state.colorOverrides.set(k, v);
    }
    if (Array.isArray(elements.hidden)) {
      for (const symbol of elements.hidden) state.hiddenElements.add(symbol);
    }

    syncControlsFromState();
    Viewer.setBondTolerance(state.bondTolerancePct);

    if (state.atoms.length > 0) {
      const els = [...new Set(state.atoms.map((a) => a.element))];
      buildElementPanel(els);
    }

    renderMolecule3D();
    renderIso3D();
    updateSlice();
  }

  // Pushes `state` back into the actual DOM controls — needed after
  // loading/resetting settings, since nothing else keeps sliders,
  // checkboxes, and color pickers synced with state changes made in code
  // rather than by the user's own input.
  function syncControlsFromState() {
    el.isoValue.value = UI.isoValueToSlider(state.iso.isovalue);
    fields.isoValue.set(state.iso.isovalue);
    el.isoOpacity.value = state.iso.opacity;
    fields.isoOpacity.set(state.iso.opacity);
    el.isoShowPos.checked = state.iso.showPos;
    el.isoShowNeg.checked = state.iso.showNeg;
    el.isoColorPos.value = state.iso.posColor;
    el.isoColorNeg.value = state.iso.negColor;

    el.bondTolerance.value = state.bondTolerancePct;
    fields.bondTolerance.set(state.bondTolerancePct);
    el.bondRadius.value = state.bondRadius;
    fields.bondRadius.set(state.bondRadius);
    el.legendToggle.checked = state.showLegend;
    applyLegendScale();
    el.keepHeteroH.checked = state.keepHeteroH;
    el.axesToggle.checked = state.showAxes;
    if (el.isoHiRes) el.isoHiRes.checked = state.hiRes;
    syncSliceControls();
  }

  function saveSettingsToFile() {
    const json = JSON.stringify(collectSettings(), null, 2);
    downloadBlob(new Blob([json], { type: "application/json" }), `${state.fileBaseName}-settings.json`);
  }

  function loadSettingsFromFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        applySettings(JSON.parse(reader.result));
      } catch (err) {
        alert("Could not read this settings file:\n" + err.message);
      }
    };
    reader.onerror = () => alert("Could not read this settings file.");
    reader.readAsText(file);
  }

  function resetSettings() {
    applySettings(DEFAULT_SETTINGS);
  }

  // ================= Slice (2D contour map) =================
  //
  // The plane: "view" = parallel to the screen through the molecule's
  // centre, following every 3D rotation; "fixed" = the view's plane at the
  // moment it was set; "atoms" = through three atoms. The map itself is
  // drawn by slice-view.js, which asks for everything through the getters
  // passed in initSlice().
  const sliceFields = {}; // number fields

  function initSlice() {
    SliceView.init(el.viewer2d, {
      getField: () => {
        const cube = getActiveCube();
        if (!cube) return null;
        if (!cube.sliceField) cube.sliceField = Slice.buildField(cube.raw);
        return cube.sliceField;
      },
      getFrame: () => computeSliceFrame(),
      getStyle: () => ({
        iso: state.iso,
        down: state.slice.down,
        density: state.slice.density,
        fill: state.slice.fill,
        nodeLine: state.slice.nodeLine,
        atomDist: state.slice.atomDist,
        atomFilter: state.slice.atomFilter,
        offset: state.slice.offset,
        showScaleBar: state.slice.showScaleBar,
        showLegend: state.showLegend,
        legendScale: state.legendScale
      }),
      getMolecule: () => ({
        atoms: state.atoms,
        bonds: viewerInitialized ? Viewer.getBonds() : [],
        visible: viewerInitialized ? Viewer.visibleAtomSet(state.hiddenElements, state.keepHeteroH) : null,
        colorOf: (e) => (state.colorOverrides.has(e) ? state.colorOverrides.get(e) : Elements.getColor(e)),
        radiusOf: (e) => (state.radiusOverrides.has(e) ? state.radiusOverrides.get(e) : Elements.getDefaultSphereRadius(e))
      }),
      // Exports are based on the 2D pane's size; while it is hidden (3D
      // view, e.g. for Combine) on the 3D viewer's size.
      // Alt / Option + drag in the map: turn it in its plane. In "Follow
      // view" the 3D view is turned (in-plane), so both stay in sync.
      onRotate: (deg) => {
        if (state.slice.source === "view") {
          if (!viewerInitialized) return;
          const a = Viewer.getViewAngles();
          Viewer.setViewAngles({ ...a, inPlane: a.inPlane + deg });
          updateBestViewLabel();
        } else {
          state.slice.rot = (((state.slice.rot + deg) % 360) + 540) % 360 - 180;
          SliceView.requestRender(true);
          schedulePlaneIn3D();
        }
      },
      onRotateEnd: () => updatePlaneIn3D(),
      getRawSizeCss: () => {
        const r = (SliceView.isVisible() ? el.viewer2d : el.viewer3d).getBoundingClientRect();
        return { width: Math.max(50, r.width), height: Math.max(50, r.height) };
      }
    });

    // The plane follows the 3D rotation (not zoom/pan) in "Follow view".
    let lastQ = null;
    Viewer.onViewChange(() => {
      if (state.viewMode === "3d" || state.slice.source !== "view") return;
      const q = Viewer.getViewQuat();
      if (lastQ && Math.abs(q.x - lastQ.x) + Math.abs(q.y - lastQ.y) + Math.abs(q.z - lastQ.z) + Math.abs(q.w - lastQ.w) < 1e-7) return;
      lastQ = q;
      SliceView.requestRender(true);
    });

    // View mode: always starts in 3D (the most used view); not remembered.
    try { localStorage.removeItem("moviewer.viewMode"); } catch (e) { /* ignore */ }
    el.viewMode.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (b) setViewMode(b.dataset.mode);
    });
    applyViewMode();

    // Plane source
    el.sliceSource.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b) return;
      const src = b.dataset.source;
      if (src !== state.slice.source) state.slice.rot = 0;
      if (src === "fixed") state.slice.fixedFrame = viewRows(); // capture now
      if (src === "atoms" && state.slice.atoms.length !== 3) {
        state.slice.source = "atoms";
        syncSliceControls();
        startPick();
        return;
      }
      state.slice.source = src;
      syncSliceControls();
      updateSlice();
    });
    el.sliceCapture.addEventListener("click", () => {
      state.slice.fixedFrame = viewRows();
      state.slice.rot = 0;
      updateSlice();
    });
    el.sliceAtoms.addEventListener("change", () => {
      const idx = parseAtomList(el.sliceAtoms.value);
      el.sliceAtoms.classList.toggle("invalid", !idx);
      if (!idx) return;
      state.slice.atoms = idx;
      state.slice.atomsRef = viewRows();
      state.slice.rot = 0;
      state.slice.source = "atoms";
      syncSliceControls();
      updateSlice();
    });
    el.sliceAtoms.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); el.sliceAtoms.blur(); }
    });
    el.slicePick.addEventListener("click", () => (state.pick.active ? cancelPick() : startPick()));
    el.pickCancel.addEventListener("click", () => cancelPick());
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.pick.active && el.combineDialog.hidden) { e.preventDefault(); cancelPick(); }
    });

    // Offset / lines / atom distance: slider + number field
    sliceFields.offset = UI.numberField(el.sliceOffsetLabel, {
      unit: "Å",
      format: (v) => (v > 0 ? "+" : "") + v.toFixed(2),
      min: -20,
      max: 20,
      step: UI.linearStep(0.05, 2),
      onCommit: (v) => { state.slice.offset = v; el.sliceOffset.value = v; updateSlice(); }
    });
    el.sliceOffset.addEventListener("input", () => {
      state.slice.offset = parseFloat(el.sliceOffset.value);
      sliceFields.offset.set(state.slice.offset);
      SliceView.requestRender(true);
      schedulePlaneIn3D(); // the plane in 3D moves along while dragging
    });
    el.sliceOffset.addEventListener("change", () => updateSlice());

    // Contour levels: how far down (range) and how many per halving (density)
    el.sliceDown.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b) return;
      state.slice.down = parseInt(b.dataset.down, 10);
      syncSliceControls();
      SliceView.requestRender();
    });
    el.sliceDensity.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b) return;
      state.slice.density = parseInt(b.dataset.density, 10);
      syncSliceControls();
      SliceView.requestRender();
    });

    sliceFields.atomDist = UI.numberField(el.sliceAtomDistLabel, {
      unit: "Å",
      format: (v) => v.toFixed(2),
      min: 0,
      max: 20,
      step: UI.linearStep(0.05, 2),
      onCommit: (v) => { state.slice.atomDist = v; el.sliceAtomDist.value = v; SliceView.requestRender(); }
    });
    el.sliceAtomDist.addEventListener("input", () => {
      state.slice.atomDist = parseFloat(el.sliceAtomDist.value);
      sliceFields.atomDist.set(state.slice.atomDist);
      SliceView.requestRender();
    });

    el.sliceFill.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b) return;
      state.slice.fill = b.dataset.fill;
      syncSliceControls();
      SliceView.requestRender();
    });
    el.sliceAtomFilter.addEventListener("click", (e) => {
      const b = e.target.closest(".seg-opt");
      if (!b) return;
      state.slice.atomFilter = b.dataset.filter;
      syncSliceControls();
      SliceView.requestRender();
    });
    el.sliceNode.addEventListener("change", () => {
      state.slice.nodeLine = el.sliceNode.checked;
      SliceView.requestRender();
    });
    el.sliceScaleBar.addEventListener("change", () => {
      state.slice.showScaleBar = el.sliceScaleBar.checked;
      SliceView.requestRender();
    });
    el.sliceShowPlane.addEventListener("change", () => {
      state.slice.showPlane = el.sliceShowPlane.checked;
      updatePlaneIn3D();
    });
    el.sliceAlign.addEventListener("click", () => {
      const fr = computeSliceFrame();
      if (!fr || fr.error || !viewerInitialized) return;
      if (state.slice.source === "view") return; // already looking at it
      Viewer.alignToFrame(fr.u, fr.v);
    });

    syncSliceControls();
  }

  // Sidebar cards (<details>): open/closed is remembered in this browser.
  // The Slice card follows the view mode: closed for 3D, open with 2D.
  function initSectionCards() {
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem("moviewer.sections") || "{}") || {}; } catch (e) { saved = {}; }
    for (const d of document.querySelectorAll(".sidebar-panel details[data-key]")) {
      const key = d.dataset.key;
      if (key !== "slice" && typeof saved[key] === "boolean") d.open = saved[key];
      d.addEventListener("toggle", () => {
        saved[key] = d.open;
        try { localStorage.setItem("moviewer.sections", JSON.stringify(saved)); } catch (e) { /* ignore */ }
      });
    }
    syncSliceCard();
  }

  function syncSliceCard() {
    const card = document.getElementById("slice-section");
    if (card) card.open = state.viewMode !== "3d";
  }

  function setViewMode(mode) {
    if (!["3d", "2d", "both"].includes(mode) || mode === state.viewMode) return;
    state.viewMode = mode;
    applyViewMode();
  }

  function applyViewMode() {
    const mode = state.viewMode;
    el.viewerBody.classList.remove("mode-3d", "mode-2d", "mode-both");
    el.viewerBody.classList.add(`mode-${mode}`);
    for (const b of el.viewMode.querySelectorAll(".seg-opt")) {
      const on = b.dataset.mode === mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    if (mode === "2d" && state.pick.active) cancelPick();
    syncSliceCard();
    requestAnimationFrame(() => {
      if (viewerInitialized) Viewer.resize();
      updateResPicker();
      SliceView.requestRender();
      updatePlaneIn3D();
    });
  }

  // Rows of the view rotation = model directions of screen right / up / toward the viewer.
  function viewRows() {
    const q = Viewer.getViewQuat();
    const l = Math.hypot(q.x, q.y, q.z, q.w) || 1;
    const x = q.x / l, y = q.y / l, z = q.z / l, w = q.w / l;
    return {
      u: [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
      v: [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
      n: [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]
    };
  }

  function centroid(atoms) {
    const c = [0, 0, 0];
    for (const a of atoms) { c[0] += a.x; c[1] += a.y; c[2] += a.z; }
    const n = atoms.length || 1;
    return [c[0] / n, c[1] / n, c[2] / n];
  }

  // Turns u, v about n so the map content turns counter-clockwise by deg.
  function turnFrame(fr, deg) {
    if (!deg || fr.error) return fr;
    const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
    return {
      ...fr,
      u: Vec.sub(Vec.mul(fr.u, c), Vec.mul(fr.v, s)),
      v: Vec.add(Vec.mul(fr.u, s), Vec.mul(fr.v, c))
    };
  }

  // { c, u, v, n } of the plane before the offset, or { error }.
  function computeSliceFrame() {
    if (!state.atoms.length) return null;
    const sl = state.slice;
    if (sl.source === "view") return { c: centroid(state.atoms), ...viewRows() };
    return turnFrame(planeFrame(), sl.rot);
  }

  function planeFrame() {
    const c = centroid(state.atoms);
    const sl = state.slice;
    if (sl.source === "fixed" && sl.fixedFrame) return { c, ...sl.fixedFrame };
    if (sl.source !== "atoms") return { c, ...viewRows() };

    if (sl.atoms.length !== 3) return { error: "Choose three atoms for the plane (type their numbers or use Pick in 3D)." };
    const A = sl.atoms.map((i) => state.atoms[i]);
    const missing = sl.atoms.find((i) => !state.atoms[i]);
    if (missing !== undefined) return { error: `Atom ${missing + 1} doesn't exist in this molecule (${state.atoms.length} atoms).` };
    const p = A.map((a) => [a.x, a.y, a.z]);
    let n = Vec.cross(Vec.sub(p[1], p[0]), Vec.sub(p[2], p[0]));
    if (Vec.norm(n) < 1e-3) return { error: "These three atoms lie on one line — they don't define a plane." };
    n = Vec.unit(n);
    const ref = sl.atomsRef || viewRows();
    if (Vec.dot(n, ref.n) < 0) n = Vec.mul(n, -1); // keep facing the viewer as when chosen
    let u = Vec.sub(ref.u, Vec.mul(n, Vec.dot(ref.u, n)));
    if (Vec.norm(u) < 1e-3) u = Vec.sub(p[1], p[0]);
    u = Vec.unit(u);
    const v = Vec.cross(n, u);
    // plane point: the molecule's centre projected onto the plane
    const cp = Vec.sub(c, Vec.mul(n, Vec.dot(Vec.sub(c, p[0]), n)));
    return { c: cp, u, v, n };
  }

  // Redraws the map and the plane in 3D (after a plane/offset/cube change).
  function updateSlice() {
    const fr = computeSliceFrame();
    const err = fr && fr.error && state.slice.source === "atoms" ? fr.error : "";
    el.slicePlaneMsg.textContent = err;
    el.slicePlaneMsg.hidden = !err;
    SliceView.requestRender();
    updatePlaneIn3D();
  }

  // At most one plane update per frame (slider / rotation drags).
  let planeRaf = 0;
  function schedulePlaneIn3D() {
    if (planeRaf) return;
    planeRaf = requestAnimationFrame(() => {
      planeRaf = 0;
      updatePlaneIn3D();
    });
  }

  function updatePlaneIn3D() {
    if (!viewerInitialized) return;
    const show = state.viewMode !== "3d" && state.slice.source !== "view" && state.slice.showPlane && state.atoms.length > 0;
    let plane = null;
    if (show) {
      try { plane = SliceView.planeCorners(); } catch (e) { plane = null; }
    }
    Viewer.setSlicePlane(plane);
  }

  // "1 2 5", "1,2,5", "C1 O2 H5" → [0, 1, 4] (or null)
  function parseAtomList(text) {
    const nums = String(text).match(/\d+/g);
    if (!nums || nums.length !== 3) return null;
    const idx = nums.map((t) => parseInt(t, 10) - 1);
    if (new Set(idx).size !== 3 || idx.some((i) => i < 0 || i >= state.atoms.length)) return null;
    return idx;
  }

  // ---- Picking three atoms in the 3D view ----
  function startPick() {
    if (!viewerInitialized || !state.atoms.length) return;
    const card = document.getElementById("slice-section");
    if (card) card.open = true;
    if (state.viewMode === "2d") setViewMode("both"); // atoms are picked in 3D
    state.pick.active = true;
    state.pick.picked = [];
    updatePickUI();
    renderMolecule3D();
  }

  function pickAtom(idx) {
    const p = state.pick.picked;
    const at = p.indexOf(idx);
    if (at >= 0) p.splice(at, 1); else p.push(idx);
    if (p.length === 3) {
      state.slice.atoms = p.slice();
      state.slice.atomsRef = viewRows();
      state.slice.rot = 0;
      state.slice.source = "atoms";
      state.pick.active = false;
      state.pick.picked = [];
      updatePickUI();
      renderMolecule3D();
      syncSliceControls();
      updateSlice();
      return;
    }
    updatePickUI();
    renderMolecule3D();
  }

  function cancelPick() {
    if (!state.pick.active) return;
    state.pick.active = false;
    state.pick.picked = [];
    // stays on "3 atoms": the numbers can still be typed in
    updatePickUI();
    renderMolecule3D();
    syncSliceControls();
    updateSlice();
  }

  function updatePickUI() {
    const n = state.pick.picked.length;
    el.pickBanner.hidden = !state.pick.active;
    el.pickBannerText.textContent = `Click 3 atoms for the slice plane (${n}/3) · click again to deselect`;
    el.slicePick.textContent = state.pick.active ? "Cancel" : "Pick in 3D";
    el.slicePick.classList.toggle("active", state.pick.active);
  }

  function syncSliceControls() {
    const sl = state.slice;
    for (const b of el.sliceSource.querySelectorAll(".seg-opt")) {
      const on = b.dataset.source === sl.source;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    for (const b of el.sliceAtomFilter.querySelectorAll(".seg-opt")) {
      const on = b.dataset.filter === sl.atomFilter;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    for (const b of el.sliceFill.querySelectorAll(".seg-opt")) {
      const on = b.dataset.fill === sl.fill;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    el.sliceFixedRow.hidden = sl.source !== "fixed";
    el.sliceAtomsRow.hidden = sl.source !== "atoms";
    if (document.activeElement !== el.sliceAtoms) {
      el.sliceAtoms.value = sl.atoms.length === 3
        ? sl.atoms.map((i) => (state.atoms[i] ? `${state.atoms[i].element}${i + 1}` : `${i + 1}`)).join(" ")
        : "";
      el.sliceAtoms.classList.remove("invalid");
    }
    el.sliceAlign.disabled = sl.source === "view";
    el.sliceOffset.value = sl.offset;
    if (sliceFields.offset) sliceFields.offset.set(sl.offset);
    for (const b of el.sliceDown.querySelectorAll(".seg-opt")) {
      const on = parseInt(b.dataset.down, 10) === sl.down;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    for (const b of el.sliceDensity.querySelectorAll(".seg-opt")) {
      const on = parseInt(b.dataset.density, 10) === sl.density;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    }
    el.sliceAtomDist.value = sl.atomDist;
    if (sliceFields.atomDist) sliceFields.atomDist.set(sl.atomDist);
    el.sliceNode.checked = sl.nodeLine;
    el.sliceShowPlane.checked = sl.showPlane;
    el.sliceScaleBar.checked = sl.showScaleBar;
    if (!state.slice.source || sl.source !== "atoms") el.slicePlaneMsg.hidden = true;
  }

  init();
})();
