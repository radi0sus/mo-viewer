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
    exportPngBtn: document.getElementById("export-png"),
    copyPngBtn: document.getElementById("copy-png"),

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
      if (state.cubes.length < 2) return;
      e.preventDefault();
      stepCube(e.key === "ArrowRight" ? 1 : -1);
    });

    el.resetViewBtn.addEventListener("click", () => Viewer.resetView());

    // Isovalue/opacity/color changes only touch renderIso3D() — never
    // renderMolecule3D(). Each call is a marching-cubes rebuild over
    // the full cube grid, not free for larger grids — so no rebuild
    // happens while dragging at all, only once you let go ("change").
    // "input" just updates the live label text, which is free.
    el.isoValue.addEventListener("input", () => {
      state.iso.isovalue = UI.isoSliderToValue(parseInt(el.isoValue.value, 10));
      el.isoValueLabel.textContent = UI.formatIso(state.iso.isovalue);
    });
    el.isoValue.addEventListener("change", () => renderIso3D());

    el.isoOpacity.addEventListener("input", () => {
      state.iso.opacity = parseFloat(el.isoOpacity.value);
      el.isoOpacityLabel.textContent = state.iso.opacity.toFixed(2);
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
      el.bondToleranceLabel.textContent = `${pct}%`;
      Viewer.setBondTolerance(pct);
      renderMolecule3D();
    });

    el.bondRadius.addEventListener("input", () => {
      state.bondRadius = parseFloat(el.bondRadius.value);
      el.bondRadiusLabel.textContent = `${state.bondRadius.toFixed(2)} Å`;
      debouncedRenderMolecule3D();
    });

    el.legendToggle.addEventListener("change", () => {
      state.showLegend = el.legendToggle.checked;
      renderMolecule3D();
    });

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

    el.saveSettingsBtn.addEventListener("click", () => saveSettingsToFile());
    el.loadSettingsBtn.addEventListener("click", () => el.settingsFileInput.click());
    el.settingsFileInput.addEventListener("change", (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) loadSettingsFromFile(file);
      el.settingsFileInput.value = "";
    });
    el.resetSettingsBtn.addEventListener("click", () => resetSettings());

    window.addEventListener("resize", () => Viewer.resize());

    const darkModeQuery = window.matchMedia("(prefers-color-scheme: dark)");
    darkModeQuery.addEventListener("change", () => {
      if (viewerInitialized) Viewer.updateBackgroundColor();
    });

    el.isoValueLabel.textContent = UI.formatIso(state.iso.isovalue);
    el.isoOpacityLabel.textContent = state.iso.opacity.toFixed(2);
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
    if (firstId !== null) activateCube(firstId);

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

  // Same atoms in the same places → it's another orbital of the same
  // molecule, so the camera can stay where it is.
  function sameGeometry(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i].element !== b[i].element) return false;
      if (Math.abs(a[i].x - b[i].x) > 1e-3 || Math.abs(a[i].y - b[i].y) > 1e-3 || Math.abs(a[i].z - b[i].z) > 1e-3) return false;
    }
    return true;
  }

  function activateCube(id) {
    const cube = state.cubes.find((c) => c.id === id);
    if (!cube) return;
    if (state.activeId === id && state.rawCubeText === cube.raw) {
      updateTabSelection();
      return;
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
    renderIso3D();
    updateTabSelection();

    requestAnimationFrame(() => {
      requestAnimationFrame(() => Viewer.resize());
    });
  }

  function stepCube(delta) {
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
          closeCube(cube.id);
        } else {
          activateCube(cube.id);
        }
      });
      tab.addEventListener("auxclick", (e) => {
        if (e.button === 1) { e.preventDefault(); closeCube(cube.id); }
      });
      tab.addEventListener("keydown", (e) => {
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
  function renderIso3D() {
    if (!viewerInitialized || !state.rawCubeText) return;

    // Already built for this cube with exactly these settings (e.g. when
    // switching back to a tab) → just show the cached surfaces, no
    // spinner, no rebuild.
    if (Viewer.hasCachedIso(state.activeId, state.iso, state.hiRes)) {
      Viewer.renderIso(state.iso, null, state.activeId, state.hiRes);
      return;
    }

    // addVolumetricData()/addIsosurface() run marching cubes
    // synchronously and block the main thread, so a spinner started
    // right before it wouldn't actually get painted without yielding
    // first. Two nested rAFs guarantee a paint has happened (first
    // rAF: browser is about to paint; second rAF: that paint already
    // happened) before the heavy, blocking call runs.
    showIsoSpinner();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const hiResVolume = getHiResVolume();
        Viewer.renderIso(state.iso, hiResVolume, state.activeId, state.hiRes && !!hiResVolume);
        hideIsoSpinner();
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
  function exportPNG() {
    if (!viewerInitialized) return;
    const originalLabel = el.exportPngBtn.textContent;
    el.exportPngBtn.disabled = true;
    el.exportPngBtn.textContent = "Rendering…";

    Viewer.exportPNG({ scale: 3, dpi: 300 })
      .then((dataUrl) => {
        downloadDataUrl(dataUrl, `${state.fileBaseName}.png`);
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

    const blobPromise = Viewer.exportPNG({ scale: 3, dpi: 300 })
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
    el.isoValueLabel.textContent = UI.formatIso(state.iso.isovalue);
    el.isoOpacity.value = state.iso.opacity;
    el.isoOpacityLabel.textContent = state.iso.opacity.toFixed(2);
    el.isoShowPos.checked = state.iso.showPos;
    el.isoShowNeg.checked = state.iso.showNeg;
    el.isoColorPos.value = state.iso.posColor;
    el.isoColorNeg.value = state.iso.negColor;

    el.bondTolerance.value = state.bondTolerancePct;
    el.bondToleranceLabel.textContent = `${state.bondTolerancePct}%`;
    el.bondRadius.value = state.bondRadius;
    el.bondRadiusLabel.textContent = `${state.bondRadius.toFixed(2)} Å`;
    el.legendToggle.checked = state.showLegend;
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
