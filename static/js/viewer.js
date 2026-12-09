"use strict";

/*
  3Dmol.js wrapper for the MO viewer. The molecule side (atom spheres,
  bicolor bonds, click handling, zoom margin, legend) is adapted
  directly from ModeViz's viewer.js. New on top of that: per-element
  radius/color/visibility overrides, isosurface rendering for +/- MO
  lobes, and per-atom label toggling on click.

  Performance note: renderMolecule() and renderIso() are deliberately
  SEPARATE entry points, each only touching its own shapes:
    - renderMolecule() rebuilds the atom model, bond cylinders, and
      labels — cheap, fine to call on every UI tweak in that area.
    - renderIso() only rebuilds the two isosurface shapes (marching
      cubes over the whole cube grid — the actually expensive part).
  Earlier this was a single render() that rebuilt everything
  (including a marching-cubes isosurface recompute) on every change —
  e.g. toggling one atom label was silently paying for a full
  isosurface rebuild too. Keeping them independent means clicking a
  label, changing bond radius, or toggling the legend no longer
  touches the isosurface at all, and dragging the isovalue slider no
  longer rebuilds the molecule.
*/
window.MOVIEWER_VIEWER = (() => {
  const Elements = window.MOVIEWER_ELEMENTS;

  let viewer = null;
  let containerEl = null;
  let model = null;
  let atoms = [];
  let bonds = [];
  let bondTolerancePct = 8;
  let hasZoomed = false;
  let onAtomClick = null;
  let cubeRawText = null;
  let currentBgHex = "#1a1a1a";

  // Shape/label handles kept around so we can remove exactly what
  // needs rebuilding instead of viewer.removeAllShapes()/removeAllLabels(),
  // which would also wipe whichever of {bonds, isosurface} we weren't
  // trying to touch.
  let bondShapes = [];
  let labelHandles = [];
  let isoShapes = [];
  // Isosurface cache, one entry per loaded cube (keyed by the cube id
  // app.js passes in): { shapes, styleKey, volume }. Switching back to a
  // cube whose surfaces were built with the same style just un-hides
  // them — no cube parsing, no marching cubes. `volume` is the parsed
  // 3Dmol VolumeData, kept so isovalue/color changes skip re-parsing
  // the (large) cube text too.
  const isoCache = new Map();
  let currentIsoKey = null;

  // Snapshot of whatever renderMolecule() last drew as the legend, kept
  // around purely so exportPNG() can redraw the same legend onto the
  // exported canvas — the on-screen legend is an HTML overlay div, not
  // part of the WebGL canvas, so pngURI() never captures it on its own.
  let lastShowLegend = false;
  // "Legend size" (1x–3x, relative to the default). Applies to the
  // on-screen legend and to every exported legend; relative, so it looks
  // the same at every PNG resolution.
  let legendScale = 1;
  let lastLegendElements = [];
  let lastLegendColorOverrides = new Map();

  // --- Axes gizmo (small rotating X/Y/Z indicator, see "Show axes") ---
  let axesEnabled = false;
  let gizmoCanvas = null;
  let gizmoCtx = null;

  // The actual molecule-frame unit vectors (1,0,0)/(0,1,0)/(0,0,1), NOT a
  // stylized/isometric remap. This matters: the whole point of the gizmo
  // is to let you check "is this atom really out along -z" against a
  // cube file's real axes, so it has to track 3Dmol's coordinate
  // convention 1:1 - molecule +x is screen-right, +y is screen-up, +z
  // points out of the screen towards the viewer, all before any
  // rotation. The live model rotation quaternion (from viewer.getView())
  // is applied on top of these every frame, since rotationGroup is the
  // parent of modelGroup in 3Dmol's scene graph (screen_vec = R(q) *
  // molecule_vec).
  const GIZMO_HOME = {
    x: { x: 1, y: 0, z: 0 },
    y: { x: 0, y: 1, z: 0 },
    z: { x: 0, y: 0, z: 1 }
  };
  const GIZMO_COLORS = { x: "#e6483c", y: "#2fae4e", z: "#2f8fe6" };

  function quatRotate(q, v) {
    const tx = 2 * (q.y * v.z - q.z * v.y);
    const ty = 2 * (q.z * v.x - q.x * v.z);
    const tz = 2 * (q.x * v.y - q.y * v.x);
    return {
      x: v.x + q.w * tx + (q.y * tz - q.z * ty),
      y: v.y + q.w * ty + (q.z * tx - q.x * tz),
      z: v.z + q.w * tz + (q.x * ty - q.y * tx)
    };
  }

  // ---- View angles (Tilt / Turn / In-plane) ----
  // The view rotation (3Dmol's getView() quaternion) maps model
  // coordinates to screen coordinates: x right, y up, z toward the
  // viewer. It is expressed as three angles about those SCREEN axes,
  // applied in a fixed order:
  //
  //     R = Rz(inPlane) · Ry(turn) · Rx(tilt)
  //
  // tilt first, turn second, in-plane last. Because the in-plane
  // rotation is applied last it always turns the picture exactly in the
  // screen plane, whatever the other two are. All angles in degrees,
  // positive = counter-clockwise looking down the axis (in-plane:
  // counter-clockwise on screen). All zero = the cube file's own axes
  // (x right, y up).
  const DEG = Math.PI / 180;

  function qMul(a, b) {
    return {
      w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
      x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
      y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
      z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w
    };
  }

  function quatFromAngles({ tilt, turn, inPlane }) {
    const hx = (tilt * DEG) / 2, hy = (turn * DEG) / 2, hz = (inPlane * DEG) / 2;
    const qx = { x: Math.sin(hx), y: 0, z: 0, w: Math.cos(hx) };
    const qy = { x: 0, y: Math.sin(hy), z: 0, w: Math.cos(hy) };
    const qz = { x: 0, y: 0, z: Math.sin(hz), w: Math.cos(hz) };
    return qMul(qz, qMul(qy, qx));
  }

  function matFromQuat(q) {
    const n = Math.hypot(q.x, q.y, q.z, q.w) || 1;
    const x = q.x / n, y = q.y / n, z = q.z / n, w = q.w / n;
    return [
      [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
      [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
      [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]
    ];
  }

  const wrap180 = (deg) => {
    let d = ((deg + 180) % 360 + 360) % 360 - 180;
    if (d === -180) d = 180;
    return d;
  };
  const angDist = (a, b) => Math.abs(wrap180(a - b));
  const round1 = (v) => Math.round(v * 10) / 10 || 0; // "|| 0" turns -0 into 0

  // Every orientation has two (tilt, turn, inPlane) triples; the one
  // closest to `prev` is returned, so values move continuously while
  // dragging with the mouse instead of flipping between equivalents.
  // At turn = ±90° (gimbal lock) tilt and in-plane can't be told apart;
  // there the previous in-plane value is kept.
  function anglesFromQuat(q, prev) {
    const m = matFromQuat(q);
    const sinTurn = Math.max(-1, Math.min(1, -m[2][0]));
    const cands = [];

    if (Math.abs(sinTurn) < 0.999999) {
      const b = Math.asin(sinTurn);
      const a = Math.atan2(m[2][1], m[2][2]);
      const g = Math.atan2(m[1][0], m[0][0]);
      cands.push([a, b, g], [a + Math.PI, Math.PI - b, g + Math.PI]);
    } else {
      const g = prev ? prev.inPlane * DEG : 0;
      const c = Math.cos(g), s = Math.sin(g);
      // M = Rz(-g) · m = Ry(b) · Rx(a)
      const M00 = c * m[0][0] + s * m[1][0];
      const M11 = -s * m[0][1] + c * m[1][1];
      const M12 = -s * m[0][2] + c * m[1][2];
      const M20 = m[2][0];
      cands.push([Math.atan2(-M12, M11), Math.atan2(-M20, M00), g]);
    }

    let best = null, bestDist = Infinity;
    for (const [a, b, g] of cands) {
      const cand = { tilt: wrap180(a / DEG), turn: wrap180(b / DEG), inPlane: wrap180(g / DEG) };
      const dist = prev
        ? angDist(cand.tilt, prev.tilt) + angDist(cand.turn, prev.turn) + angDist(cand.inPlane, prev.inPlane)
        : Math.abs(cand.turn) > 90 ? 1 : 0; // without history prefer |turn| ≤ 90
      if (dist < bestDist) { best = cand; bestDist = dist; }
    }
    return { tilt: round1(best.tilt), turn: round1(best.turn), inPlane: round1(best.inPlane) };
  }

  let viewChangeListener = null;
  let suppressViewNotify = false;
  let lastAngles = { tilt: 0, turn: 0, inPlane: 0 };

  // Optional hook fn(angles) on mouse rotation (currently unused by
  // app.js; the angle math above is what Alt + drag builds on).
  function onViewAnglesChange(fn) {
    viewChangeListener = fn;
  }

  function getViewAngles() {
    if (!viewer) return { ...lastAngles };
    lastAngles = anglesFromQuat(getViewQuaternion(), lastAngles);
    return { ...lastAngles };
  }

  function setViewAngles(angles) {
    if (!viewer) return;
    const a = {
      tilt: Number.isFinite(angles.tilt) ? angles.tilt : 0,
      turn: Number.isFinite(angles.turn) ? angles.turn : 0,
      inPlane: Number.isFinite(angles.inPlane) ? angles.inPlane : 0
    };
    const q = quatFromAngles(a);
    const view = viewer.getView();
    view[4] = q.x; view[5] = q.y; view[6] = q.z; view[7] = q.w;
    suppressViewNotify = true;
    try {
      viewer.setView(view);
      viewer.render();
    } finally {
      suppressViewNotify = false;
    }
    lastAngles = { ...a };
    drawGizmo();
    notifyView();
  }

  // Listeners for ANY view change (mouse, Best view animation, Alt + drag,
  // Reset view, align to plane) — the 2D slice follows the 3D orientation.
  const viewListeners = [];
  function onViewChange(fn) {
    viewListeners.push(fn);
  }
  function notifyView() {
    for (const fn of viewListeners) {
      try { fn(); } catch (e) { console.error(e); }
    }
  }

  function handleViewChange() {
    drawGizmo();
    notifyView();
    if (suppressViewNotify || !viewChangeListener) return;
    viewChangeListener(getViewAngles());
  }

  // Alt (Option on a Mac) + drag rotates the molecule in the screen
  // plane, like turning a sheet of paper on a desk: the angle follows
  // the pointer around the centre of the viewer. Captured before 3Dmol
  // sees the event, so its own trackball rotation doesn't kick in.
  function installInPlaneDrag() {
    let dragging = false;
    let lastPointerAngle = 0;

    const pointerAngle = (e) => {
      const r = containerEl.getBoundingClientRect();
      // screen y grows downward; flip so counter-clockwise is positive
      return Math.atan2(-(e.clientY - (r.top + r.height / 2)), e.clientX - (r.left + r.width / 2)) / DEG;
    };

    const onDown = (e) => {
      if (!e.altKey || (e.button !== undefined && e.button !== 0)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === "mousedown") return; // handled by the pointerdown
      dragging = true;
      lastPointerAngle = pointerAngle(e);
      containerEl.classList.add("in-plane-dragging");
      getViewAngles(); // refresh lastAngles from the current view
    };
    const onMove = (e) => {
      if (!dragging) return;
      e.preventDefault();
      e.stopPropagation();
      const now = pointerAngle(e);
      const delta = wrap180(now - lastPointerAngle);
      lastPointerAngle = now;
      const next = { ...lastAngles, inPlane: wrap180(lastAngles.inPlane + delta) };
      setViewAngles(next);
      if (viewChangeListener) viewChangeListener({ tilt: round1(next.tilt), turn: round1(next.turn), inPlane: round1(next.inPlane) });
    };
    const onUp = (e) => {
      if (!dragging) return;
      dragging = false;
      containerEl.classList.remove("in-plane-dragging");
      e.stopPropagation();
    };

    for (const type of ["pointerdown", "mousedown", "touchstart"]) {
      containerEl.addEventListener(type, (e) => { if (e.altKey) onDown(e); }, { capture: true, passive: false });
    }
    window.addEventListener("pointermove", onMove, { capture: true, passive: false });
    window.addEventListener("mousemove", (e) => { if (dragging) e.stopPropagation(); }, { capture: true });
    window.addEventListener("pointerup", onUp, { capture: true });
    window.addEventListener("mouseup", (e) => { if (dragging) e.stopPropagation(); }, { capture: true });

    // Shows the "rotate in plane" cursor while Alt is held over the viewer.
    const setAltCursor = (on) => containerEl.classList.toggle("alt-held", on);
    window.addEventListener("keydown", (e) => { if (e.key === "Alt") setAltCursor(true); });
    window.addEventListener("keyup", (e) => { if (e.key === "Alt") setAltCursor(false); });
    window.addEventListener("blur", () => setAltCursor(false));
  }

  function getViewQuaternion() {
    const view = viewer.getView();
    // getView(): [posX, posY, posZ, dist, q.x, q.y, q.z, q.w, ...]
    return { x: view[4], y: view[5], z: view[6], w: view[7] };
  }

  // Core drawing routine, shared between the small live overlay canvas
  // and the (much larger, DPI-scaled) exported PNG canvas - see
  // drawGizmo() and composeExportImage() below.
  function drawAxesTriad(ctx, q, cx, cy, len, style) {
    const { lineWidth, headLen, fontSize, labelPad } = style;

    const axes = ["x", "y", "z"].map((key) => ({
      key,
      rotated: quatRotate(q, GIZMO_HOME[key]),
      color: GIZMO_COLORS[key]
    }));

    // Draw back-to-front so nearer axes overlap farther ones.
    axes.sort((a, b) => a.rotated.z - b.rotated.z);

    for (const axis of axes) {
      const endX = cx + axis.rotated.x * len;
      const endY = cy - axis.rotated.y * len;
      const depth = (axis.rotated.z + 1) / 2; // 0 (far) .. 1 (near)
      const alpha = 0.55 + depth * 0.45;

      // Cap the arrowhead length to a fraction of THIS axis's own
      // projected (screen-space) length, not a fixed pixel value - a
      // strongly foreshortened axis can project to only a few pixels,
      // and a fixed head length would then swallow the whole shaft (or
      // even overshoot past the origin), leaving no visible line and
      // making the head look like it's sitting at the wrong end instead
      // of capping off a visible shaft.
      const projLen = Math.hypot(endX - cx, endY - cy);
      const effHeadLen = Math.min(headLen, projLen * 0.45);
      const angle = Math.atan2(endY - cy, endX - cx);
      const shaftEndX = endX - effHeadLen * Math.cos(angle);
      const shaftEndY = endY - effHeadLen * Math.sin(angle);

      ctx.globalAlpha = alpha;
      ctx.strokeStyle = axis.color;
      ctx.fillStyle = axis.color;
      ctx.lineWidth = lineWidth;

      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(shaftEndX, shaftEndY);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(endX, endY);
      ctx.lineTo(
        endX - effHeadLen * Math.cos(angle - Math.PI / 6),
        endY - effHeadLen * Math.sin(angle - Math.PI / 6)
      );
      ctx.lineTo(
        endX - effHeadLen * Math.cos(angle + Math.PI / 6),
        endY - effHeadLen * Math.sin(angle + Math.PI / 6)
      );
      ctx.closePath();
      ctx.fill();

      ctx.font = `600 ${fontSize}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const labelX = cx + axis.rotated.x * (len + labelPad);
      const labelY = cy - axis.rotated.y * (len + labelPad);
      ctx.fillText(axis.key.toUpperCase(), labelX, labelY);
    }

    ctx.globalAlpha = 1;
  }

  function drawGizmo() {
    if (!axesEnabled || !gizmoCtx || !viewer) return;

    const w = gizmoCanvas.width;
    const h = gizmoCanvas.height;
    const cx = w / 2;
    const cy = h / 2;
    const len = Math.min(w, h) * 0.27;

    gizmoCtx.clearRect(0, 0, w, h);
    drawAxesTriad(gizmoCtx, getViewQuaternion(), cx, cy, len, {
      lineWidth: 2.5,
      headLen: 7,
      fontSize: 11,
      labelPad: 13
    });
  }

  function setAxesEnabled(enabled) {
    axesEnabled = enabled;
    if (!gizmoCanvas) {
      gizmoCanvas = document.getElementById("axes-gizmo");
      gizmoCtx = gizmoCanvas ? gizmoCanvas.getContext("2d") : null;
    }
    if (gizmoCanvas) gizmoCanvas.classList.toggle("visible", enabled);
    if (enabled) drawGizmo();
  }

  function init(containerId) {
    containerEl = document.getElementById(containerId);
    const css = getComputedStyle(document.documentElement);
    let bg = css.getPropertyValue("--viewer-bg").trim() || "#1a1a1a";
    currentBgHex = bg.startsWith("#") ? "0x" + bg.slice(1) : bg;

    viewer = $3Dmol.createViewer(containerEl, {
      backgroundColor: currentBgHex,
      antialias: true
    });
    viewer.setViewChangeCallback(handleViewChange);
    installInPlaneDrag();
  }

  function setAtomClickCallback(fn) {
    onAtomClick = fn;
  }

  // options.keepView: keep the current camera (rotation/zoom) instead of
  // re-centering on the new molecule. Used when switching between
  // several loaded cubes of the same structure (e.g. HOMO/LUMO), so the
  // orientation you chose carries over from one orbital to the next.
  function load(geometryAtoms, cubeTextForVolume, options = {}) {
    // A new file replaces the previous molecule entirely — wipe every
    // shape/label/model belonging to the old one from the viewer right
    // here. (Previously the handle arrays were reset to [] in this
    // function *before* renderMolecule()/renderIso() ever got a chance
    // to remove what they pointed to, so the old bonds/labels/isosurface
    // were silently left behind in the scene instead of being replaced.)
    if (viewer) {
      if (model) {
        viewer.removeModel(model);
        model = null;
      }
      for (const s of bondShapes) viewer.removeShape(s);
      for (const l of labelHandles) viewer.removeLabel(l);
      // Isosurfaces are NOT removed here — they live in isoCache and are
      // only hidden, so switching back to that cube is instant.
      for (const s of isoShapes) s.hidden = true;
      for (const s of planeShapes) viewer.removeShape(s);
      planeShapes = [];
      viewer.render();
    }
    clearLegend();

    atoms = geometryAtoms || [];
    cubeRawText = cubeTextForVolume || null;
    bonds = Elements.findBonds(atoms, bondTolerancePct);
    hasZoomed = !!(options.keepView && viewer);
    if (!options.keepView) lastBestView = null; // other molecule: start over at "top"
    bondShapes = [];
    labelHandles = [];
    isoShapes = [];
  }

  function setBondTolerance(pct) {
    bondTolerancePct = pct;
    if (atoms.length > 0) {
      bonds = Elements.findBonds(atoms, bondTolerancePct);
    }
  }

  // Returns the set of atom indices for H atoms bonded to at least one
  // non-C heavy atom (N, O, a metal, etc.) — used by the "keep H on
  // heteroatoms" option so those H's can stay visible even while
  // C-bound H's are hidden.
  function computeHeteroBondedH(allAtoms, allBonds) {
    const heteroH = new Set();
    for (const bond of allBonds) {
      const a = allAtoms[bond.i];
      const b = allAtoms[bond.j];
      if (!a || !b) continue;
      if (a.element === "H" && b.element !== "H" && b.element !== "C") heteroH.add(a.index);
      if (b.element === "H" && a.element !== "H" && a.element !== "C") heteroH.add(b.index);
    }
    return heteroH;
  }

  function resize() {
    if (!viewer) return;
    if (typeof viewer.resize === "function") viewer.resize();
    viewer.render();
  }

  function updateBackgroundColor() {
    if (!viewer) return;
    const css = getComputedStyle(document.documentElement);
    let bg = css.getPropertyValue("--viewer-bg").trim() || "#1a1a1a";
    if (bg.startsWith("#")) bg = "0x" + bg.slice(1);
    currentBgHex = bg;
    viewer.setBackgroundColor(bg);
    viewer.render();
  }

  /*
    Exports the current view as a PNG on a white background at a higher
    pixel resolution, with a pHYs chunk baked in so image viewers/print
    tools report it as 300 dpi (or whatever `dpi` is passed).

    The viewer only ever renders at its on-screen container size, so to
    get a print-quality image we temporarily blow up the container,
    resize+re-render the WebGL canvas into it, grab the pixels, then put
    everything back exactly as it was.
  */
  // Largest render size the GPU allows (both MAX_VIEWPORT_DIMS and
  // MAX_RENDERBUFFER_SIZE), capped at 8192 px to keep memory sane.
  // Previously a fixed 3000 px cap silently turned 3x/4x into less on
  // wide windows.
  let maxRenderDimCache = null;
  function glContext() {
    const r = viewer && viewer.renderer;
    return (r && (r.context || r._gl)) || null;
  }

  function maxRenderDim() {
    if (maxRenderDimCache) return maxRenderDimCache;
    let limit = 4096;
    try {
      const gl = glContext();
      if (gl) {
        const vp = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
        const rb = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
        limit = Math.min(vp ? Math.min(vp[0], vp[1]) : limit, rb || limit);
      }
    } catch (e) { /* keep fallback */ }
    maxRenderDimCache = Math.max(1024, Math.min(8192, limit));
    return maxRenderDimCache;
  }

  // Pixel size the render will have for a given factor (before the
  // auto-crop), after the GPU limit is applied.
  function exportSize(scale) {
    if (!containerEl) return null;
    const rect = containerEl.getBoundingClientRect();
    let w = Math.round(rect.width * scale);
    let h = Math.round(rect.height * scale);
    const maxDim = maxRenderDim();
    let limited = false;
    if (w > maxDim || h > maxDim) {
      const shrink = maxDim / Math.max(w, h);
      w = Math.round(w * shrink);
      h = Math.round(h * shrink);
      limited = true;
    }
    return { width: w, height: h, limited };
  }

  function exportPNG({ scale = 3, dpi = 300, maxDim } = {}) {
    if (!viewer || !containerEl) return Promise.reject(new Error("Viewer not initialized"));
    const axesQuat = axesEnabled ? getViewQuaternion() : null;
    return renderRaw({ scale, maxDim })
      .then(({ dataUrl, effScale }) =>
        cropToContent(dataUrl).then((cropped) => composeExportImage(cropped, effScale, axesQuat))
      )
      .then((composed) => setPngDpi(composed, dpi));
  }

  // Renders the current scene off-screen at `scale` × the viewer's
  // on-screen size, on white, uncropped, without legend/axes.
  // Resolves { dataUrl, effScale, legendElements, axesQuat }; effScale is
  // the factor actually used (it can be lower than asked if the GPU or
  // browser can't render that large).
  function renderRaw({ scale = 3, maxDim } = {}) {
    if (!viewer || !containerEl) return Promise.reject(new Error("Viewer not initialized"));
    if (!maxDim) maxDim = maxRenderDim();
    const legendElements = lastShowLegend ? [...lastLegendElements] : [];
    const axesQuat = axesEnabled ? getViewQuaternion() : null;

    return new Promise((resolve) => {
      // Two nested rAFs so a "rendering…" UI state (if the caller shows
      // one) actually gets painted before the synchronous resize+render
      // work below blocks the main thread.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const prevWidth = containerEl.style.width;
          const prevHeight = containerEl.style.height;
          const prevFlex = containerEl.style.flex;
          const rect = containerEl.getBoundingClientRect();

          // `scale` is meant in final image pixels per on-screen (CSS)
          // pixel of the viewer: 1x = as many pixels as the viewer shows,
          // 4x = four times that. 3Dmol itself renders at
          // max(devicePixelRatio, 2) canvas pixels per CSS pixel, so the
          // container is sized by that ratio to hit the target exactly
          // (on any screen, retina or not).
          const canvas = viewer.getCanvas();
          const pxRatio = (canvas && canvas.width && rect.width) ? canvas.width / rect.width : 1;

          let targetW = Math.round(rect.width * scale);
          let targetH = Math.round(rect.height * scale);
          if (targetW > maxDim || targetH > maxDim) {
            const shrink = maxDim / Math.max(targetW, targetH);
            targetW = Math.round(targetW * shrink);
            targetH = Math.round(targetH * shrink);
          }

          // The container is a flex item (flex: 1), which ignores an
          // explicit height — without switching that off only the width
          // grew, and since 3Dmol scales the scene by the viewport HEIGHT
          // the export came out at screen resolution whatever the factor.
          const renderAt = (w, h) => {
            containerEl.style.flex = "none";
            containerEl.style.width = `${w / pxRatio}px`;
            containerEl.style.height = `${h / pxRatio}px`;
            viewer.resize();
            viewer.setBackgroundColor("0xffffff", 1);
            viewer.render();
          };

          renderAt(targetW, targetH);

          // Browsers may silently give WebGL a smaller drawing buffer than
          // the canvas asks for (memory limits) — the render would then be
          // cut off. Detect that and render once more at a size that fits.
          const gl = glContext();
          if (gl && canvas && canvas.width && canvas.height) {
            const fitW = gl.drawingBufferWidth / canvas.width;
            const fitH = gl.drawingBufferHeight / canvas.height;
            const fit = Math.min(fitW, fitH);
            if (fit < 0.995) {
              targetW = Math.floor(targetW * fit * 0.98);
              targetH = Math.floor(targetH * fit * 0.98);
              renderAt(targetW, targetH);
            }
          }

          const effScale = targetW / rect.width;
          const rawDataUrl = viewer.pngURI();

          viewer.setBackgroundColor(currentBgHex);
          containerEl.style.width = prevWidth;
          containerEl.style.height = prevHeight;
          containerEl.style.flex = prevFlex;
          viewer.resize();
          viewer.render();

          resolve({ dataUrl: rawDataUrl, effScale, legendElements, axesQuat });
        });
      });
    });
  }

  // ---- Combined image (2–4 panels; also single 2D / 3D + 2D exports) ----
  //
  // panels: [{ label, images: [{ dataUrl, group }] }] — each panel is one
  // or more raw renders placed side by side ("3d" = renderRaw(), "2d" =
  // the slice map). The legacy shape { dataUrl, label } means one "3d"
  // image. All images of the same group have the same size.
  //
  // All images of a group get ONE common crop box (the union of everything
  // drawn in any of them, plus padding), so the molecule has the same size
  // and the same position in every panel and orbitals can be compared
  // directly — cropping each panel on its own would shift and rescale them.
  //
  //   cols, rows   grid of panels (row-major)
  //   letters      prefix labels with (a), (b), …
  //   scale        the render factor (sizes of text, gaps, legend)
  //   legendElements  union of the panels' visible elements ([] = none)
  //   axesQuat     view quaternion for the axes indicator, or null
  //   scaleBar     { pxPerA } of the 2D images → one scale bar, or null
  //   dpi          pHYs value
  //   maxDim       the final image is scaled down to fit this
  //
  // Legend, axes indicator and scale bar are drawn once, in a column at
  // the right.
  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("Could not load a rendered panel."));
      img.src = src;
    });
  }

  function contentBox(img) {
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const cx = c.getContext("2d");
    cx.drawImage(img, 0, 0);
    const { data } = cx.getImageData(0, 0, c.width, c.height);
    let minX = c.width, minY = c.height, maxX = -1, maxY = -1;
    for (let y = 0; y < c.height; y++) {
      const row = y * c.width * 4;
      for (let x = 0; x < c.width; x++) {
        const i = row + x * 4;
        if (data[i] < 250 || data[i + 1] < 250 || data[i + 2] < 250) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    return maxX < 0 ? null : { minX, minY, maxX, maxY };
  }

  async function composeGrid(panels, {
    cols, rows, letters = false, labelScale = 1, scale = 1, legendElements = [], axesQuat = null,
    scaleBar = null, dpi = 100, maxDim = 8192
  }) {
    const norm = panels.map((p) => ({
      label: p.label || "",
      images: p.images || [{ dataUrl: p.dataUrl, group: "3d" }]
    }));
    const loaded = await Promise.all(norm.map((p) => Promise.all(p.images.map((im) => loadImage(im.dataUrl)))));

    // One crop box per group (union over all panels).
    const groups = new Map();
    norm.forEach((p, i) => p.images.forEach((im, j) => {
      const img = loaded[i][j];
      let g = groups.get(im.group);
      if (!g) { g = { W: 0, H: 0, box: null }; groups.set(im.group, g); }
      g.W = Math.max(g.W, img.width);
      g.H = Math.max(g.H, img.height);
      const b = contentBox(img);
      if (b) {
        g.box = g.box
          ? { minX: Math.min(g.box.minX, b.minX), minY: Math.min(g.box.minY, b.minY), maxX: Math.max(g.box.maxX, b.maxX), maxY: Math.max(g.box.maxY, b.maxY) }
          : b;
      }
    }));
    for (const g of groups.values()) {
      const box = g.box || { minX: 0, minY: 0, maxX: g.W - 1, maxY: g.H - 1 };
      const cw0 = box.maxX - box.minX + 1, ch0 = box.maxY - box.minY + 1;
      const padX = Math.round(cw0 * 0.04), padY = Math.round(ch0 * 0.04);
      g.cropX = Math.max(0, box.minX - padX);
      g.cropY = Math.max(0, box.minY - padY);
      g.cellW = Math.min(g.W - g.cropX, cw0 + 2 * padX);
      g.cellH = Math.min(g.H - g.cropY, ch0 + 2 * padY);
    }

    const s = scale;
    const margin = Math.round(12 * s);
    const gap = Math.round(16 * s);
    const subGap = Math.round(14 * s);
    const hasLabels = norm.some((p) => p.label) || letters;
    // labelScale is relative (1x = default), so it looks the same at every
    // PNG resolution — the whole image, text included, scales with `s`.
    const fontSize = Math.round(15 * s * labelScale);
    const labelH = hasLabels ? Math.round(fontSize * 1.9) : 0;

    const sizes = norm.map((p) => {
      const gs = p.images.map((im) => groups.get(im.group));
      return {
        w: gs.reduce((acc, g) => acc + g.cellW, 0) + subGap * (gs.length - 1),
        h: Math.max(...gs.map((g) => g.cellH))
      };
    });
    const colW = Array(cols).fill(0), rowH = Array(rows).fill(0);
    sizes.forEach((sz, i) => {
      const c = i % cols, r = Math.floor(i / cols);
      colW[c] = Math.max(colW[c], sz.w);
      rowH[r] = Math.max(rowH[r], sz.h);
    });

    // Right-hand column: axes indicator on top, scale bar + legend at the bottom.
    const measureCtx = document.createElement("canvas").getContext("2d");
    const legend = legendElements.length ? measureLegend(measureCtx, legendElements, s) : null;
    const axesLen = 30 * s, axesLabelPad = 13 * s;
    const axesRadius = axesQuat ? axesLen + axesLabelPad + 10 * s : 0;
    const Slice = window.MOVIEWER_SLICE;
    const bar = scaleBar && Slice ? Slice.scaleBarSize(scaleBar.pxPerA, s) : null;
    const sideW = Math.max(legend ? legend.width : 0, axesQuat ? axesRadius * 2 : 0, bar ? bar.width + 4 * s : 0);
    const sideCol = sideW > 0 ? gap + sideW : 0;

    const gridW = colW.reduce((a, b) => a + b, 0) + (cols - 1) * gap;
    const gridH = rowH.reduce((a, b) => a + b + labelH, 0) + (rows - 1) * gap;
    const minSideH = (legend ? legend.height : 0) + (axesQuat ? axesRadius * 2 + gap : 0) + (bar ? bar.height + gap : 0);
    const outW = margin * 2 + gridW + sideCol;
    const outH = margin * 2 + Math.max(gridH, minSideH);

    // Keep the final image within maxDim (scaled as a whole).
    const fit = Math.min(1, maxDim / Math.max(outW, outH));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(outW * fit);
    canvas.height = Math.round(outH * fit);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(fit, 0, 0, fit, 0, 0);
    ctx.imageSmoothingQuality = "high";

    norm.forEach((p, i) => {
      const col = i % cols, row = Math.floor(i / cols);
      const cellX = margin + colW.slice(0, col).reduce((a, b) => a + b, 0) + col * gap;
      const cellY = margin + rowH.slice(0, row).reduce((a, b) => a + b + labelH, 0) + row * gap;
      const x = cellX + (colW[col] - sizes[i].w) / 2;
      if (hasLabels) {
        const letter = letters ? `(${String.fromCharCode(97 + i)})` : "";
        const text = [letter, p.label || ""].filter(Boolean).join(" ");
        ctx.font = `${fontSize}px sans-serif`;
        ctx.fillStyle = "#1a1a1a";
        ctx.textBaseline = "middle";
        ctx.textAlign = "center";
        ctx.fillText(text, x + sizes[i].w / 2, cellY + labelH / 2, Math.max(sizes[i].w, colW[col]));
      }
      let ix = x;
      p.images.forEach((im, j) => {
        const g = groups.get(im.group);
        const iy = cellY + labelH + (rowH[row] - g.cellH) / 2;
        ctx.drawImage(loaded[i][j], g.cropX, g.cropY, g.cellW, g.cellH, ix, iy, g.cellW, g.cellH);
        ix += g.cellW + subGap;
      });
    });

    if (sideCol) {
      const colX = margin + gridW + gap;
      if (axesQuat) {
        drawAxesTriad(ctx, axesQuat, colX + sideW / 2, margin + axesRadius, axesLen, {
          lineWidth: 2.5 * s, headLen: 7 * s, fontSize: 11 * s, labelPad: axesLabelPad
        });
      }
      let bottom = outH - margin;
      if (legend) {
        legend.x = colX;
        legend.y = bottom - legend.height;
        drawLegendOnCanvas(ctx, legend, lastLegendColorOverrides, s);
        bottom = legend.y - gap;
      }
      if (bar) {
        Slice.drawScaleBar(ctx, colX + (sideW + bar.width) / 2, bottom - 2 * s, scaleBar.pxPerA, s, "#1a1a1a");
      }
    }

    ctx.setTransform(1, 0, 0, 1, 0, 0);
    return setPngDpi(canvas.toDataURL("image/png"), dpi);
  }

  // Draws the same element-color legend shown on screen onto the
  // exported canvas, anchored to that canvas's own bottom-left corner
  // (called AFTER cropToContent, deliberately — drawing it onto the full
  // pre-crop render instead left a big blank gap between the legend, sat
  // at that canvas's corner, and the molecule wherever it happened to be
  // zoomed to). The on-screen legend is a plain HTML/CSS overlay (see
  // #viewer-legend), not part of the WebGL canvas, so pngURI() never
  // picks it up on its own — this redraws it with the Canvas 2D API
  // instead, scaled to match the export resolution.
  //
  // Legend placement: the preferred spot is still bottom-left. It only
  // moves if it would actually cover part of the molecule/isosurface —
  // checked against the real pixels of the cropped render. Fallback
  // order: the other corners (bottom-right, top-left, top-right; a
  // corner taken by the axes indicator is skipped), and if every corner
  // overlaps, the image is widened by a white strip on the left so the
  // legend sits bottom-left next to the molecule instead of on top of it.
  // legendElements: elements for the legend (2D map: the atoms drawn in
  // it); null = the 3D legend as shown on screen.
  function composeExportImage(dataUrl, scale, axesQuat, legendElements = null) {
    const elements = legendElements || (lastShowLegend ? lastLegendElements : []);
    const wantLegend = elements.length > 0;
    if (!wantLegend && !axesQuat) {
      return Promise.resolve(dataUrl);
    }
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const axesLen = 30 * scale;
        const axesLabelPad = 13 * scale;
        const axesMargin = 14 * scale;
        const axesRadius = axesLen + axesLabelPad + 10 * scale;
        const axesBox = axesQuat ? axesRadius * 2 + axesMargin : 0;

        let legend = null;
        let offsetX = 0;
        let outW = img.width;
        let outH = img.height;

        if (wantLegend) {
          const measureCtx = document.createElement("canvas").getContext("2d");
          legend = measureLegend(measureCtx, elements, scale);
          const pos = chooseLegendPosition(img, legend, scale, axesBox);
          if (pos) {
            legend.x = pos.x;
            legend.y = pos.y;
          } else {
            // Every corner overlaps → add a strip on the left.
            const gap = 10 * scale;
            offsetX = legend.width + legend.margin + gap;
            outW = img.width + offsetX;
            outH = Math.max(img.height, legend.height + legend.margin * 2);
            legend.x = legend.margin;
            legend.y = outH - legend.margin - legend.height;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, outW, outH);
        ctx.drawImage(img, offsetX, Math.round((outH - img.height) / 2));

        if (legend) {
          drawLegendOnCanvas(ctx, legend, lastLegendColorOverrides, scale);
        }
        if (axesQuat) {
          const cx = canvas.width - axesMargin - axesRadius;
          const cy = axesMargin + axesRadius;
          drawAxesTriad(ctx, axesQuat, cx, cy, axesLen, {
            lineWidth: 2.5 * scale,
            headLen: 7 * scale,
            fontSize: 11 * scale,
            labelPad: axesLabelPad
          });
        }
        resolve(canvas.toDataURL("image/png"));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  // Returns {x, y} of the first corner where the legend panel (plus a
  // small clearance) covers no rendered content, or null if none fits.
  function chooseLegendPosition(img, legend, scale, axesBox) {
    const W = img.width;
    const H = img.height;
    const m = legend.margin;
    const w = legend.width;
    const h = legend.height;
    if (w + 2 * m > W || h + 2 * m > H) return null;

    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const cx = c.getContext("2d");
    cx.drawImage(img, 0, 0);
    const { data } = cx.getImageData(0, 0, W, H);

    const clearance = Math.round(6 * scale);
    const candidates = [
      { x: m, y: H - m - h, corner: "bl" },
      { x: W - m - w, y: H - m - h, corner: "br" },
      { x: m, y: m, corner: "tl" },
      { x: W - m - w, y: m, corner: "tr" }
    ];

    for (const cand of candidates) {
      // The axes indicator lives in the top-right corner.
      if (axesBox && cand.corner === "tr") continue;
      if (axesBox && cand.x + w > W - axesBox && cand.y < axesBox) continue;
      if (regionIsBlank(data, W, H, cand.x - clearance, cand.y - clearance, w + 2 * clearance, h + 2 * clearance)) {
        return { x: cand.x, y: cand.y };
      }
    }
    return null;
  }

  // "Blank" = (almost) only white background pixels. A tiny tolerance
  // ignores stray anti-aliasing specks so they don't push the legend away.
  function regionIsBlank(data, W, H, x0, y0, w, h) {
    const xs = Math.max(0, Math.floor(x0));
    const ys = Math.max(0, Math.floor(y0));
    const xe = Math.min(W, Math.ceil(x0 + w));
    const ye = Math.min(H, Math.ceil(y0 + h));
    const area = Math.max(1, (xe - xs) * (ye - ys));
    const allowed = Math.max(2, Math.floor(area * 0.0005));
    const threshold = 245;
    let hits = 0;
    for (let y = ys; y < ye; y++) {
      let i = (y * W + xs) * 4;
      for (let x = xs; x < xe; x++, i += 4) {
        if (data[i] < threshold || data[i + 1] < threshold || data[i + 2] < threshold) {
          if (++hits > allowed) return false;
        }
      }
    }
    return true;
  }

  function roundRectPath(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function measureLegend(ctx, elements, scale) {
    const sorted = sortLegendElements(elements);
    const k = scale * legendScale; // sizes of the panel itself
    const L = {
      sorted,
      swatchD: 12 * k,
      fontSize: 14 * k,
      textGap: 7 * k,
      rowHeight: 20 * k,
      padV: 9 * k,
      padH: 13 * k,
      margin: 10 * scale, // distance to the image edge stays the same
      radius: 8 * k,
      x: 0,
      y: 0
    };
    ctx.font = `${L.fontSize}px sans-serif`;
    let maxTextWidth = 0;
    for (const symbol of sorted) {
      maxTextWidth = Math.max(maxTextWidth, ctx.measureText(symbol).width);
    }
    L.width = Math.ceil(L.padH * 2 + L.swatchD + L.textGap + maxTextWidth);
    L.height = Math.ceil(L.padV * 2 + sorted.length * L.rowHeight);
    return L;
  }

  function drawLegendOnCanvas(ctx, L, colorOverrides, scale) {
    if (!L.sorted.length) return;
    const panelX = L.x;
    const panelY = L.y;

    ctx.font = `${L.fontSize}px sans-serif`;
    ctx.textBaseline = "middle";
    // Set explicitly: a caller may have left textAlign at "center" (the
    // panel labels in composeGrid do), which drew each symbol centred on
    // its start point — i.e. half on top of its color swatch.
    ctx.textAlign = "left";

    ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
    ctx.strokeStyle = "#c0c0c0";
    ctx.lineWidth = Math.max(1, scale);
    roundRectPath(ctx, panelX, panelY, L.width, L.height, L.radius);
    ctx.fill();
    ctx.stroke();

    L.sorted.forEach((symbol, i) => {
      const color = colorOverrides.has(symbol) ? colorOverrides.get(symbol) : Elements.getColor(symbol);
      const rowCenterY = panelY + L.padV + i * L.rowHeight + L.rowHeight / 2;
      const swatchCx = panelX + L.padH + L.swatchD / 2;

      ctx.beginPath();
      ctx.arc(swatchCx, rowCenterY, L.swatchD / 2, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = "#666666";
      ctx.lineWidth = Math.max(1, scale * 0.75);
      ctx.stroke();

      ctx.fillStyle = "#1a1a1a";
      ctx.fillText(symbol, panelX + L.padH + L.swatchD + L.textGap, rowCenterY);
    });
  }

  // Crops a white-background PNG tightly around whatever isn't white,
  // plus a small padding margin — otherwise the exported image just
  // shows however much empty canvas happens to surround the molecule
  // at the on-screen zoom level, which reads as a big blank border once
  // it's on white instead of the dark viewer background.
  function cropToContent(dataUrl, paddingRatio = 0.04) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        const srcCanvas = document.createElement("canvas");
        srcCanvas.width = img.width;
        srcCanvas.height = img.height;
        const srcCtx = srcCanvas.getContext("2d");
        srcCtx.drawImage(img, 0, 0);

        const { data } = srcCtx.getImageData(0, 0, srcCanvas.width, srcCanvas.height);
        const threshold = 250; // near-white counts as empty background

        let minX = srcCanvas.width, minY = srcCanvas.height, maxX = -1, maxY = -1;
        for (let y = 0; y < srcCanvas.height; y++) {
          const rowOffset = y * srcCanvas.width * 4;
          for (let x = 0; x < srcCanvas.width; x++) {
            const i = rowOffset + x * 4;
            if (data[i] < threshold || data[i + 1] < threshold || data[i + 2] < threshold) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }

        if (maxX < minX || maxY < minY) {
          // Render came back entirely blank/white — bail out rather
          // than crop to nothing.
          resolve(dataUrl);
          return;
        }

        const contentW = maxX - minX + 1;
        const contentH = maxY - minY + 1;
        const padX = Math.round(contentW * paddingRatio);
        const padY = Math.round(contentH * paddingRatio);

        const cropX = Math.max(0, minX - padX);
        const cropY = Math.max(0, minY - padY);
        const cropW = Math.min(srcCanvas.width - cropX, contentW + padX * 2);
        const cropH = Math.min(srcCanvas.height - cropY, contentH + padY * 2);

        const outCanvas = document.createElement("canvas");
        outCanvas.width = cropW;
        outCanvas.height = cropH;
        outCanvas.getContext("2d").drawImage(srcCanvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

        resolve(outCanvas.toDataURL("image/png"));
      };
      img.onerror = () => resolve(dataUrl);
      img.src = dataUrl;
    });
  }

  /*
    Export of the 2D map alone, finished the same way as a 3D export:
    cropped to the content, the legend in a free corner (or a strip on the
    left), optionally a scale bar in a strip below (right-aligned).
      raw:  { dataUrl, effScale, pxPerA } from the slice pane's renderRaw()
  */
  function exportSliceImage(raw, { dpi = 300, legendElements = [], scaleBar = false } = {}) {
    const s = raw.effScale;
    return cropToContent(raw.dataUrl)
      .then((cropped) => composeExportImage(cropped, s, null, legendElements.length ? legendElements : []))
      .then((url) => (scaleBar && window.MOVIEWER_SLICE ? addScaleBarStrip(url, raw.pxPerA, s) : url))
      .then((url) => setPngDpi(url, dpi));
  }

  function addScaleBarStrip(dataUrl, pxPerA, s) {
    const Slice = window.MOVIEWER_SLICE;
    return loadImage(dataUrl).then((img) => {
      const bar = Slice.scaleBarSize(pxPerA, s);
      const pad = Math.round(10 * s);
      const c = document.createElement("canvas");
      c.width = Math.max(img.width, Math.ceil(bar.width + 2 * pad));
      c.height = Math.round(img.height + bar.height + pad);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0);
      Slice.drawScaleBar(ctx, c.width - pad, c.height - pad, pxPerA, s, "#1a1a1a");
      return c.toDataURL("image/png");
    });
  }

  // ---- PNG dpi metadata (pHYs chunk) ----
  // toDataURL() never lets you set physical resolution, so we splice a
  // standard pHYs chunk into the encoded PNG bytes ourselves, right after
  // IHDR (which is always exactly 33 bytes: 8-byte signature + 25-byte
  // IHDR chunk) — the canonical, spec-compliant place for it.
  let crc32Table = null;
  function crc32(bytes) {
    if (!crc32Table) {
      crc32Table = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
          c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        crc32Table[n] = c >>> 0;
      }
    }
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = crc32Table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function writeUint32BE(arr, offset, value) {
    arr[offset] = (value >>> 24) & 0xff;
    arr[offset + 1] = (value >>> 16) & 0xff;
    arr[offset + 2] = (value >>> 8) & 0xff;
    arr[offset + 3] = value & 0xff;
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  }

  function setPngDpi(dataUrl, dpi) {
    const commaIdx = dataUrl.indexOf(",");
    const header = dataUrl.slice(0, commaIdx);
    const binary = atob(dataUrl.slice(commaIdx + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

    const IHDR_END = 33; // 8-byte signature + 25-byte IHDR chunk
    const pixelsPerMeter = Math.round(dpi / 0.0254);

    const typeAndData = new Uint8Array(13); // "pHYs" + 9 bytes of data
    typeAndData.set([0x70, 0x48, 0x59, 0x73], 0);
    writeUint32BE(typeAndData, 4, pixelsPerMeter);
    writeUint32BE(typeAndData, 8, pixelsPerMeter);
    typeAndData[12] = 1; // unit specifier: 1 = meter

    const chunk = new Uint8Array(4 + 13 + 4);
    writeUint32BE(chunk, 0, 9); // chunk data length
    chunk.set(typeAndData, 4);
    writeUint32BE(chunk, 4 + 13, crc32(typeAndData));

    const out = new Uint8Array(bytes.length + chunk.length);
    out.set(bytes.subarray(0, IHDR_END), 0);
    out.set(chunk, IHDR_END);
    out.set(bytes.subarray(IHDR_END), IHDR_END + chunk.length);

    return `${header},${bytesToBase64(out)}`;
  }

  /*
    moleculeStyle:
      radiusOverrides: Map<element, radius>   (Å, sphere radius)
      colorOverrides:  Map<element, colorHex>
      hiddenElements:  Set<element>            (elements not drawn at all)
      bondRadius: number (Å, cylinder radius)
      labelledAtoms: Set<atomIndex>
      showLegend: boolean
      keepHeteroH: boolean  (when H is in hiddenElements, still show H
                             atoms bonded to a non-C heavy atom, e.g.
                             N–H/O–H/metal–H — those usually matter
                             chemically even when C–H is just clutter)
  */
  function renderMolecule(moleculeStyle = {}) {
    if (!viewer || atoms.length === 0) return;

    const {
      radiusOverrides = new Map(),
      colorOverrides = new Map(),
      hiddenElements = new Set(),
      bondRadius = 0.07,
      labelledAtoms = new Set(),
      showLegend = true,
      keepHeteroH = false,
      markedAtoms = null // Map<atomIndex, text>: picked atoms for "Plane: 3 atoms"
    } = moleculeStyle;

    if (model) viewer.removeModel(model);
    for (const s of bondShapes) viewer.removeShape(s);
    for (const l of labelHandles) viewer.removeLabel(l);
    bondShapes = [];
    labelHandles = [];

    // H atoms bonded only to a non-C heavy atom (N, O, a metal, etc.) —
    // only computed when needed, and only meaningful for H's own
    // hidden/shown state, so this has no effect on any other element.
    const heteroHIndices = keepHeteroH ? computeHeteroBondedH(atoms, bonds) : null;

    function isAtomVisible(a) {
      if (!hiddenElements.has(a.element)) return true;
      return a.element === "H" && keepHeteroH && heteroHIndices.has(a.index);
    }

    const visibleAtoms = atoms.filter(isAtomVisible);

    const xyzLines = [visibleAtoms.length.toString(), "mo-viewer"];
    for (const a of visibleAtoms) {
      xyzLines.push(`${a.element} ${a.x} ${a.y} ${a.z}`);
    }
    model = viewer.addModel(xyzLines.join("\n"), "xyz");

    // Index within the filtered xyz model differs from the atom's
    // original index whenever elements are hidden, so the click
    // callback needs a lookup back to the real atom.
    const modelIndexToAtom = visibleAtoms;

    const modelAtoms = model.selectedAtoms({});
    modelAtoms.forEach((a) => {
      a.bonds = [];
      a.bondOrder = [];
    });

    const elements = [...new Set(visibleAtoms.map((a) => a.element))];
    for (const el of elements) {
      const radius = radiusOverrides.has(el) ? radiusOverrides.get(el) : Elements.getDefaultSphereRadius(el);
      const color = colorOverrides.has(el) ? colorOverrides.get(el) : Elements.getColor(el);
      model.setStyle({ elem: el }, { sphere: { radius, color } });
    }

    // Bonds where either partner is hidden are skipped entirely,
    // matching how "hide hydrogens" behaves in most molecular viewers.
    for (const bond of bonds) {
      const a = atoms[bond.i];
      const b = atoms[bond.j];
      if (!a || !b) continue;
      if (!isAtomVisible(a) || !isAtomVisible(b)) continue;

      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 };
      const colorA = colorOverrides.has(a.element) ? colorOverrides.get(a.element) : Elements.getColor(a.element);
      const colorB = colorOverrides.has(b.element) ? colorOverrides.get(b.element) : Elements.getColor(b.element);

      bondShapes.push(viewer.addCylinder({ start: { x: a.x, y: a.y, z: a.z }, end: mid, radius: bondRadius, color: colorA, fromCap: 1, toCap: 0 }));
      bondShapes.push(viewer.addCylinder({ start: { x: b.x, y: b.y, z: b.z }, end: mid, radius: bondRadius, color: colorB, fromCap: 1, toCap: 0 }));
    }

    // Atom labels, toggled individually via click. Hidden atoms can't
    // carry a label (nothing to click to re-toggle it off), so those
    // are skipped too.
    for (const idx of labelledAtoms) {
      const a = atoms[idx];
      if (!a || !isAtomVisible(a)) continue;
      labelHandles.push(viewer.addLabel(`${a.element}${a.index + 1}`, {
        position: { x: a.x, y: a.y, z: a.z },
        backgroundColor: "black",
        backgroundOpacity: 0.6,
        fontSize: 13,
        showBackground: true,
        inFront: true
      }));
    }

    if (markedAtoms) {
      for (const [idx, text] of markedAtoms) {
        const a = atoms[idx];
        if (!a) continue;
        labelHandles.push(viewer.addLabel(text, {
          position: { x: a.x, y: a.y, z: a.z },
          backgroundColor: "#0f766e",
          backgroundOpacity: 0.9,
          fontColor: "white",
          fontSize: 13,
          showBackground: true,
          inFront: true
        }));
      }
    }

    model.setClickable({}, true, (atom) => {
      if (!atom) return;
      const atomObj = modelIndexToAtom[atom.index];
      if (!atomObj) return;
      if (onAtomClick) onAtomClick(atomObj.index);
    });

    if (!hasZoomed) {
      viewer.zoomTo();
      viewer.zoom(0.8);
      hasZoomed = true;
    }

    viewer.render();

    if (showLegend) {
      renderLegend(elements, colorOverrides);
    } else {
      clearLegend();
    }

    lastShowLegend = showLegend;
    lastLegendElements = elements;
    lastLegendColorOverrides = colorOverrides;
    drawGizmo();
  }

  /*
    isoStyle:
      isovalue: number (positive magnitude; negative lobe uses -isovalue)
      posColor / negColor: hex strings
      opacity: number 0..1
      showPos / showNeg: boolean

    hiResVolume (optional):
      A pre-built, 3Dmol-VolumeData-shaped object from
      cube-supersample.js's buildHighResVolumeData(). When present, this
      is used INSTEAD of cubeRawText via viewer.addIsosurface() directly
      — skipping addVolumetricData()'s cube-text parsing entirely, since
      the data is already numeric. When absent/null, behaves exactly as
      before (parses cubeRawText as "cube" on every call).
  */
  function isoStyleKey(isoStyle, hiRes) {
    if (!isoStyle) return "none";
    const { isovalue, posColor, negColor, opacity, showPos, showNeg } = isoStyle;
    return JSON.stringify([isovalue, posColor, negColor, opacity, showPos, showNeg, !!hiRes]);
  }

  function hideAllIso() {
    for (const entry of isoCache.values()) {
      for (const s of entry.shapes) s.hidden = true;
    }
  }

  // True when renderIso() for this cube/style would be a pure cache
  // hit — app.js uses it to skip the spinner (and the hi-res build).
  function hasCachedIso(cacheKey, isoStyle, hiRes) {
    const entry = isoCache.get(cacheKey);
    return !!(entry && entry.styleKey === isoStyleKey(isoStyle, hiRes));
  }

  function renderIso(isoStyle, hiResVolume, cacheKey = "default", hiRes = !!hiResVolume) {
    if (!viewer) return;

    hideAllIso();
    currentIsoKey = cacheKey;

    let entry = isoCache.get(cacheKey);
    if (!entry) {
      entry = { shapes: [], styleKey: null, volume: null };
      isoCache.set(cacheKey, entry);
    }

    const styleKey = isoStyleKey(isoStyle, hiRes);
    if (entry.styleKey !== styleKey) {
      for (const s of entry.shapes) viewer.removeShape(s);
      entry.shapes = [];

      let volume = hiResVolume || null;
      if (!volume && cubeRawText) {
        if (!entry.volume) entry.volume = new $3Dmol.VolumeData(cubeRawText, "cube");
        volume = entry.volume;
      }

      if (isoStyle && volume) {
        const { isovalue, posColor, negColor, opacity, showPos, showNeg } = isoStyle;
        const iso = Math.abs(isovalue);
        // The high-res volume gets an exact, interpolated mesh with
        // gradient normals (iso-mesh.js); 3Dmol's own isosurface (binary
        // voxels + fixed smoothing) leaves terraces on such a fine grid.
        // The cube's own grid keeps 3Dmol's surface, which looks right there.
        const useMesh = !!hiResVolume && !!window.MOVIEWER_ISOMESH;
        const add = (isoval, color) => {
          if (useMesh) {
            const mesh = window.MOVIEWER_ISOMESH.build(volume, isoval);
            if (!mesh.faceArr.length) return null;
            return viewer.addCustom({ ...mesh, color, opacity });
          }
          return viewer.addIsosurface(volume, { isoval, color, opacity, smoothness: 2 });
        };
        if (showPos) {
          const s = add(iso, posColor);
          if (s) entry.shapes.push(s);
        }
        if (showNeg) {
          const s = add(-iso, negColor);
          if (s) entry.shapes.push(s);
        }
      }
      entry.styleKey = styleKey;
    }

    for (const s of entry.shapes) s.hidden = false;
    isoShapes = entry.shapes;

    viewer.render();
    drawGizmo();
  }

  // Frees the cached surfaces/volume of a cube that was closed.
  function dropIsoCache(cacheKey) {
    const entry = isoCache.get(cacheKey);
    if (!entry) return;
    if (viewer) for (const s of entry.shapes) viewer.removeShape(s);
    isoCache.delete(cacheKey);
    if (currentIsoKey === cacheKey) {
      isoShapes = [];
      currentIsoKey = null;
    }
    if (viewer) viewer.render();
  }

  function sortLegendElements(elements) {
    const priority = { H: 0, C: 1 };
    return [...elements].sort((a, b) => {
      const pa = priority[a] ?? 2;
      const pb = priority[b] ?? 2;
      if (pa !== pb) return pa - pb;
      return a.localeCompare(b);
    });
  }

  function setLegendScale(k) {
    legendScale = [1, 1.5, 2, 3].includes(k) ? k : 1;
    const el = document.getElementById("viewer-legend");
    if (el) el.style.setProperty("--legend-scale", String(legendScale));
  }

  function renderLegend(elements, colorOverrides) {
    const el = document.getElementById("viewer-legend");
    if (!el) return;
    el.style.setProperty("--legend-scale", String(legendScale));
    const sorted = sortLegendElements(elements);
    el.innerHTML = sorted
      .map((symbol) => {
        const color = colorOverrides.has(symbol) ? colorOverrides.get(symbol) : Elements.getColor(symbol);
        return `
        <div class="viewer-legend-item">
          <span class="viewer-legend-swatch" style="background:${color}"></span>
          <span>${symbol}</span>
        </div>`;
      })
      .join("");
  }

  function clearLegend() {
    const el = document.getElementById("viewer-legend");
    if (el) el.innerHTML = "";
  }

  // Back to the cube file's own axes (all view angles 0), re-centred.
  function resetView() {
    if (!viewer) return;
    setViewAngles({ tilt: 0, turn: 0, inPlane: 0 });
    viewer.zoomTo();
    viewer.zoom(0.8);
    viewer.render();
    drawGizmo();
    notifyView();
  }

  // ---- Best view (principal axes) ----
  //
  // The principal axes of the atom positions (eigenvectors of their
  // covariance) are the directions in which the molecule is most / least
  // spread out. Three views are offered, cycled by repeated clicks:
  //
  //   0  "top"   — largest axis horizontal, 2nd vertical, looking along the
  //               smallest (flat molecules/ligands seen face-on)
  //   1  "front" — largest horizontal, smallest vertical
  //   2  "side"  — 2nd horizontal, smallest vertical
  //
  // Eigenvector signs are arbitrary, so each axis is oriented with a fixed
  // rule (the side carrying more atomic-number-weighted "mass" further out
  // points right / up) — the same molecule always gives the same picture.
  const BEST_VIEW_NAMES = ["top", "front", "side"];
  let lastBestView = null; // { index, q } of the last best view set
  let viewAnim = null;

  // Jacobi eigen-decomposition of a symmetric 3x3 matrix.
  function eigenSym3(a) {
    const m = a.map((r) => r.slice());
    const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (let sweep = 0; sweep < 50; sweep++) {
      const off = Math.abs(m[0][1]) + Math.abs(m[0][2]) + Math.abs(m[1][2]);
      if (off < 1e-12) break;
      for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
        if (Math.abs(m[p][q]) < 1e-15) continue;
        const theta = (m[q][q] - m[p][p]) / (2 * m[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 3; k++) {
          const mkp = m[k][p], mkq = m[k][q];
          m[k][p] = c * mkp - s * mkq;
          m[k][q] = s * mkp + c * mkq;
        }
        for (let k = 0; k < 3; k++) {
          const mpk = m[p][k], mqk = m[q][k];
          m[p][k] = c * mpk - s * mqk;
          m[q][k] = s * mpk + c * mqk;
        }
        for (let k = 0; k < 3; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
    return [0, 1, 2]
      .map((i) => ({ value: m[i][i], vector: [v[0][i], v[1][i], v[2][i]] }))
      .sort((x, y) => y.value - x.value);
  }

  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

  // Rotation matrix (rows = screen x, y, z in model coordinates) → quaternion.
  function quatFromRows(r) {
    const m00 = r[0][0], m01 = r[0][1], m02 = r[0][2];
    const m10 = r[1][0], m11 = r[1][1], m12 = r[1][2];
    const m20 = r[2][0], m21 = r[2][1], m22 = r[2][2];
    const tr = m00 + m11 + m22;
    let q;
    if (tr > 0) {
      const S = Math.sqrt(tr + 1) * 2;
      q = { w: 0.25 * S, x: (m21 - m12) / S, y: (m02 - m20) / S, z: (m10 - m01) / S };
    } else if (m00 > m11 && m00 > m22) {
      const S = Math.sqrt(1 + m00 - m11 - m22) * 2;
      q = { w: (m21 - m12) / S, x: 0.25 * S, y: (m01 + m10) / S, z: (m02 + m20) / S };
    } else if (m11 > m22) {
      const S = Math.sqrt(1 + m11 - m00 - m22) * 2;
      q = { w: (m02 - m20) / S, x: (m01 + m10) / S, y: 0.25 * S, z: (m12 + m21) / S };
    } else {
      const S = Math.sqrt(1 + m22 - m00 - m11) * 2;
      q = { w: (m10 - m01) / S, x: (m02 + m20) / S, y: (m12 + m21) / S, z: 0.25 * S };
    }
    const n = Math.hypot(q.x, q.y, q.z, q.w);
    return { x: q.x / n, y: q.y / n, z: q.z / n, w: q.w / n };
  }

  function bestViewQuat(index) {
    const pts = atoms.filter((a) => Number.isFinite(a.x));
    if (pts.length < 2) return null;
    const c = [0, 0, 0];
    for (const a of pts) { c[0] += a.x; c[1] += a.y; c[2] += a.z; }
    c[0] /= pts.length; c[1] /= pts.length; c[2] /= pts.length;
    const rel = pts.map((a) => ({ p: [a.x - c[0], a.y - c[1], a.z - c[2]], w: a.atomicNumber || 1 }));

    const cov = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const { p } of rel) {
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) cov[i][j] += p[i] * p[j];
    }
    const axes = eigenSym3(cov).map((e) => e.vector);

    // Fixed sign rule: the side with more Z-weighted cubed projection
    // (heavier and/or further out) is positive.
    const orient = (v) => {
      let skew = 0;
      for (const { p, w } of rel) skew += w * Math.pow(dot3(p, v), 3);
      if (Math.abs(skew) < 1e-9) {
        // symmetric along v: fall back to the first non-zero component
        const k = [0, 1, 2].find((i) => Math.abs(v[i]) > 1e-6) ?? 0;
        return v[k] < 0 ? v.map((x) => -x) : v;
      }
      return skew < 0 ? v.map((x) => -x) : v;
    };

    const pairs = [[0, 1], [0, 2], [1, 2]];
    const [ix, iy] = pairs[index % 3];
    const sx = orient(axes[ix]);
    const sy = orient(axes[iy]);
    const sz = cross3(sx, sy); // right-handed: z toward the viewer
    return quatFromRows([sx, sy, sz]);
  }

  function setViewQuat(q) {
    const view = viewer.getView();
    view[4] = q.x; view[5] = q.y; view[6] = q.z; view[7] = q.w;
    suppressViewNotify = true;
    try {
      viewer.setView(view);
      viewer.render();
    } finally {
      suppressViewNotify = false;
    }
    drawGizmo();
    notifyView();
  }

  function slerp(a, b, t) {
    let d = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
    let bb = b;
    if (d < 0) { d = -d; bb = { x: -b.x, y: -b.y, z: -b.z, w: -b.w }; }
    if (d > 0.9995) {
      const r = { x: a.x + t * (bb.x - a.x), y: a.y + t * (bb.y - a.y), z: a.z + t * (bb.z - a.z), w: a.w + t * (bb.w - a.w) };
      const n = Math.hypot(r.x, r.y, r.z, r.w);
      return { x: r.x / n, y: r.y / n, z: r.z / n, w: r.w / n };
    }
    const th = Math.acos(d), s = Math.sin(th);
    const wa = Math.sin((1 - t) * th) / s, wb = Math.sin(t * th) / s;
    return { x: wa * a.x + wb * bb.x, y: wa * a.y + wb * bb.y, z: wa * a.z + wb * bb.z, w: wa * a.w + wb * bb.w };
  }

  function quatClose(a, b) {
    return Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w) > 0.99999;
  }

  // Is the camera still at the orientation the last best view set?
  // (Zooming/panning don't count as leaving it.)
  function isAtBestView() {
    return !!(viewer && lastBestView && quatClose(getViewQuaternion(), lastBestView.q));
  }

  // First click → "top"; clicking again while still in a best view →
  // next of the three. Animates the rotation (~0.35 s) and re-centres.
  // Returns { index, name } of the view set, or null.
  function bestView() {
    if (!viewer) return null;
    const index = isAtBestView() ? (lastBestView.index + 1) % 3 : 0;
    const target = bestViewQuat(index);
    if (!target) return null;

    lastBestView = { index, q: target };
    viewer.zoomTo();
    viewer.zoom(0.8);
    animateToQuat(target);
    return { index, name: BEST_VIEW_NAMES[index] };
  }

  // Animated rotation (~0.35 s) to the orientation q.
  function animateToQuat(target) {
    if (viewAnim) cancelAnimationFrame(viewAnim);
    const from = getViewQuaternion();
    const duration = 350;
    const start = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // ease in-out
      setViewQuat(slerp(from, target, e));
      if (t < 1) {
        viewAnim = requestAnimationFrame(step);
      } else {
        viewAnim = null;
        setViewQuat(target);
        lastAngles = anglesFromQuat(target, lastAngles);
      }
    };
    viewAnim = requestAnimationFrame(step);
  }

  // Rotates the 3D view so that u points right, v up (n toward the
  // viewer) — "Align 3D view to plane" in the Slice section.
  function alignToFrame(u, v) {
    if (!viewer) return;
    const n = cross3(u, v);
    animateToQuat(quatFromRows([u, v, n]));
  }

  function getAtoms() {
    return atoms;
  }

  // Client (page) coordinates of an atom in the 3D view, or null.
  function atomScreenPos(index) {
    const a = atoms[index];
    if (!viewer || !a || !containerEl) return null;
    const s = viewer.modelToScreen({ x: a.x, y: a.y, z: a.z }); // already page coordinates
    return s ? { x: s.x, y: s.y } : null;
  }

  function getBonds() {
    return bonds;
  }

  function getViewQuat() {
    return viewer ? getViewQuaternion() : { x: 0, y: 0, z: 0, w: 1 };
  }

  // Indices of the atoms renderMolecule() draws with these settings.
  function visibleAtomSet(hiddenElements = new Set(), keepHeteroH = false) {
    const heteroH = keepHeteroH ? computeHeteroBondedH(atoms, bonds) : null;
    const out = new Set();
    for (const a of atoms) {
      if (!hiddenElements.has(a.element) || (a.element === "H" && keepHeteroH && heteroH.has(a.index))) out.add(a.index);
    }
    return out;
  }

  // ---- Slice plane shown in 3D (semi-transparent quad + thin frame) ----
  let planeShapes = [];
  function setSlicePlane(plane) {
    if (!viewer) return;
    for (const s of planeShapes) viewer.removeShape(s);
    planeShapes = [];
    if (plane && plane.corners && plane.corners.length === 4) {
      const P = plane.corners.map((c) => ({ x: c[0], y: c[1], z: c[2] }));
      const n = plane.normal || [0, 0, 1];
      const nn = { x: n[0], y: n[1], z: n[2] };
      // 3Dmol draws custom shapes double-sided; a second winding would
      // z-fight with the first (striped plane).
      planeShapes.push(viewer.addCustom({
        vertexArr: P,
        normalArr: [nn, nn, nn, nn],
        faceArr: [0, 1, 2, 0, 2, 3],
        color: plane.color || "#7a8a99",
        opacity: plane.opacity ?? 0.28
      }));
      for (let i = 0; i < 4; i++) {
        planeShapes.push(viewer.addCylinder({
          start: P[i], end: P[(i + 1) % 4], radius: 0.02,
          color: plane.edgeColor || "#5b6b7a", fromCap: 1, toCap: 1
        }));
      }
    }
    viewer.render();
  }

  return {
    init, load, renderMolecule, renderIso, hasCachedIso, dropIsoCache, resize, exportSize,
    getViewAngles, setViewAngles, onViewAnglesChange, bestView, isAtBestView,
    renderRaw, composeGrid, setLegendScale, resetView, setAtomClickCallback,
    setBondTolerance, updateBackgroundColor, getAtoms, exportPNG, setAxesEnabled,
    onViewChange, getViewQuat, alignToFrame, exportSliceImage, getBonds, atomScreenPos, visibleAtomSet, setSlicePlane,
    setPngDpi
  };
})();
