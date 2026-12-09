"use strict";

(() => {
  const Cube = window.MOVIEWER_CUBE;
  const Elements = window.MOVIEWER_ELEMENTS;
  const Viewer = window.MOVIEWER_VIEWER;
  const UI = window.MOVIEWER_UI;
  const Supersample = window.MOVIEWER_SUPERSAMPLE;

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
    iso: { ...DEFAULT_SETTINGS.iso }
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
    resetSettingsBtn: document.getElementById("reset-settings")
  };

  let viewerInitialized = false;
  let nextCubeId = 1;
  // Editable number fields next to the sliders (see UI.numberField);
  // created in init().
  const fields = {};
  let moleculeDebounceHandle = null;

  function init() {
    Viewer.setAtomClickCallback((atomIndex) => {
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
      if (state.cubes.length < 2 || !el.combineDialog.hidden) return;
      e.preventDefault();
      stepCube(e.key === "ArrowRight" ? 1 : -1);
    });

    // Reset view: back to the cube file's axes (x right, y up), re-centred.
    el.resetViewBtn.addEventListener("click", () => {
      Viewer.resetView();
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
        state.iso.isovalue = v;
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
      state.iso.isovalue = UI.isoSliderToValue(parseInt(el.isoValue.value, 10));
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
      Viewer.resize();
      updateResPicker();
    });

    const darkModeQuery = window.matchMedia("(prefers-color-scheme: dark)");
    darkModeQuery.addEventListener("change", () => {
      if (viewerInitialized) Viewer.updateBackgroundColor();
    });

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
        const cube = {
          id: nextCubeId++,
          name: file.name,
          baseName: file.name.replace(/\.[^/.]+$/, "") || "mo-viewer",
          atoms: data.atoms,
          raw: data.raw,
          labelledAtoms: new Set(),
          hiResVolumeCache: null
        };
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

    el.emptyState.style.display = "none";
    el.appMain.style.display = "grid";
    el.fileMeta.textContent = `${cube.name} · ${cube.atoms.length} atoms`;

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
    el.cubeTabs.innerHTML = "";

    for (const cube of state.cubes) {
      const tab = document.createElement("div");
      tab.className = "cube-tab";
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
      keepHeteroH: state.keepHeteroH
    });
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
    const size = viewerInitialized ? Viewer.exportSize(state.pngScale) : null;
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

    Viewer.exportPNG(pngOptions())
      .then((dataUrl) => {
        downloadDataUrl(dataUrl, `${state.fileBaseName}${isoTag()}.png`);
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

    const blobPromise = Viewer.exportPNG(pngOptions())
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
          const dataUrl = await Viewer.exportPNG(pngOptions());

          const tag = isoTag();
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
        const zipName = files.length === 1 ? files[0].name.replace(/\.png$/, "") : `mo-viewer-images${isoTag()}`;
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
    return n === 4 ? { cols: 2, rows: 2 } : { cols: n, rows: 1 }; // auto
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
    return `${base}${isoTag()}.png`;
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
        const raw = await Viewer.renderRaw({ scale });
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
    for (const r of raws) for (const e of r.legendElements) if (!legendElements.includes(e)) legendElements.push(e);
    return Viewer.composeGrid(
      raws.map((r, i) => ({ dataUrl: r.dataUrl, label: combineLabel(combine.order[i]).trim() })),
      {
        cols,
        rows,
        letters: el.combineLetters.checked,
        labelScale: combine.labelScale,
        scale: Math.min(...raws.map((r) => r.effScale)) || scale,
        legendElements,
        axesQuat: raws[0].axesQuat,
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
    try {
      const ids = combine.order.slice();
      await renderCombinePanels(ids, 1, true, (i, n) => {
        el.combineStatus.textContent = `Rendering preview ${i}/${n}…`;
      });
    } catch (err) {
      el.combineStatus.textContent = "Preview failed: " + err.message;
    } finally {
      combine.rendering = false;
      updateCombineControls();
    }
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
    const f = state.pngScale / (raws.length ? Math.min(...raws.map((r) => r.effScale)) || 1 : 1);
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
      iso: { ...state.iso },
      bondTolerancePct: state.bondTolerancePct,
      bondRadius: state.bondRadius,
      showLegend: state.showLegend,
      legendScale: state.legendScale,
      keepHeteroH: state.keepHeteroH,
      hiRes: state.hiRes,
      showAxes: state.showAxes,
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

  init();
})();
