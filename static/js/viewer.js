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
    viewer.setViewChangeCallback(drawGizmo);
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
      viewer.render();
    }
    clearLegend();

    atoms = geometryAtoms || [];
    cubeRawText = cubeTextForVolume || null;
    bonds = Elements.findBonds(atoms, bondTolerancePct);
    hasZoomed = !!(options.keepView && viewer);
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
  function exportPNG({ scale = 3, dpi = 300, maxDim = 3000 } = {}) {
    if (!viewer || !containerEl) return Promise.reject(new Error("Viewer not initialized"));

    const axesQuat = axesEnabled ? getViewQuaternion() : null;

    return new Promise((resolve) => {
      // Two nested rAFs so a "rendering…" UI state (if the caller shows
      // one) actually gets painted before the synchronous resize+render
      // work below blocks the main thread.
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const prevWidth = containerEl.style.width;
          const prevHeight = containerEl.style.height;
          const rect = containerEl.getBoundingClientRect();

          let targetW = Math.round(rect.width * scale);
          let targetH = Math.round(rect.height * scale);
          if (targetW > maxDim || targetH > maxDim) {
            const shrink = maxDim / Math.max(targetW, targetH);
            targetW = Math.round(targetW * shrink);
            targetH = Math.round(targetH * shrink);
          }

          const effScale = targetW / rect.width;

          containerEl.style.width = `${targetW}px`;
          containerEl.style.height = `${targetH}px`;
          viewer.resize();
          viewer.setBackgroundColor("0xffffff", 1);
          viewer.render();

          const rawDataUrl = viewer.pngURI();

          viewer.setBackgroundColor(currentBgHex);
          containerEl.style.width = prevWidth;
          containerEl.style.height = prevHeight;
          viewer.resize();
          viewer.render();

          cropToContent(rawDataUrl)
            .then((cropped) => composeExportImage(cropped, effScale, axesQuat))
            .then((composed) => resolve(setPngDpi(composed, dpi)));
        });
      });
    });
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
  function composeExportImage(dataUrl, scale, axesQuat) {
    const wantLegend = lastShowLegend && lastLegendElements.length > 0;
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
          legend = measureLegend(measureCtx, lastLegendElements, scale);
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
    const L = {
      sorted,
      swatchD: 12 * scale,
      fontSize: 14 * scale,
      textGap: 7 * scale,
      rowHeight: 20 * scale,
      padV: 9 * scale,
      padH: 13 * scale,
      margin: 10 * scale,
      radius: 8 * scale,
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
      keepHeteroH = false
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
        if (showPos) {
          entry.shapes.push(viewer.addIsosurface(volume, { isoval: iso, color: posColor, opacity, smoothness: 2 }));
        }
        if (showNeg) {
          entry.shapes.push(viewer.addIsosurface(volume, { isoval: -iso, color: negColor, opacity, smoothness: 2 }));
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

  function renderLegend(elements, colorOverrides) {
    const el = document.getElementById("viewer-legend");
    if (!el) return;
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

  function resetView() {
    if (!viewer) return;
    viewer.zoomTo();
    viewer.zoom(0.8);
    viewer.render();
    drawGizmo();
  }

  function getAtoms() {
    return atoms;
  }

  return {
    init, load, renderMolecule, renderIso, hasCachedIso, dropIsoCache, resize, resetView, setAtomClickCallback,
    setBondTolerance, updateBackgroundColor, getAtoms, exportPNG, setAxesEnabled
  };
})();
