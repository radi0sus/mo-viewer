"use strict";

/*
  The 2D slice pane: owns its <canvas>, the 2D zoom/pan, the hover
  readout and the off-screen render used by Export / Copy / Save all /
  Combine. What to show comes from app.js through getters (see init()):

    getField()      → prepared field of the active cube (slice.js), or null
    getFrame()      → { c, u, v, n } plane frame (Å / unit vectors), or null
    getStyle()      → { iso, down, density, fill, nodeLine, atomDist, offset, … }
    getMolecule()   → { atoms, bonds, visible: Set, colorOf(el), radiusOf(el) }
    getRawSizeCss() → { width, height } of the area an export is based on

  Sampling the plane is the expensive part; results are cached by
  (field, plane, extent, resolution). While the 3D view is being rotated
  (plane follows the view) a coarse grid is used and the fine one follows
  ~0.2 s after the movement stops.
*/
window.MOVIEWER_SLICEVIEW = (() => {
  const Slice = window.MOVIEWER_SLICE;
  const V = Slice.vec;

  const RES_FULL = 520;
  const RES_QUICK = 170;

  let host = null, canvas = null, ctx = null;
  let infoEl = null, readoutEl = null, msgEl = null, legendEl = null;
  let src = null;
  const pan = { zoom: 1, du: 0, dv: 0 };
  let lastMap = null, lastView = null;

  // tiny LRU caches (screen + export resolutions side by side)
  const sampleCache = [];
  const contourCache = [];
  function cacheGet(arr, key) {
    const i = arr.findIndex((e) => e.key === key);
    if (i < 0) return null;
    const [e] = arr.splice(i, 1);
    arr.unshift(e);
    return e.value;
  }
  function cachePut(arr, key, value, max = 3) {
    arr.unshift({ key, value });
    if (arr.length > max) arr.length = max;
  }
  function clearCache() {
    sampleCache.length = 0;
    contourCache.length = 0;
  }

  function init(hostEl, getters) {
    host = hostEl;
    src = getters;
    canvas = document.createElement("canvas");
    canvas.className = "slice-canvas";
    ctx = canvas.getContext("2d", { willReadFrequently: true });
    host.appendChild(canvas);

    infoEl = document.createElement("div");
    infoEl.className = "slice-info";
    readoutEl = document.createElement("div");
    readoutEl.className = "slice-readout";
    msgEl = document.createElement("div");
    msgEl.className = "slice-msg";
    msgEl.hidden = true;
    // Element legend like in 3D (Show legend / Legend size), listing the
    // elements actually drawn in the map.
    legendEl = document.createElement("div");
    legendEl.className = "viewer-legend slice-legend";
    host.append(infoEl, readoutEl, msgEl, legendEl);

    installInteraction();
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => requestRender(false)).observe(host);
    }
  }

  const isVisible = () => !!host && host.offsetParent !== null && host.clientWidth > 0;

  // ---------- plane / map computation ----------
  function planeInfo() {
    if (!src) return null;
    const fr = src.getFrame();
    if (!fr) return null;
    if (fr.error) return { error: fr.error };
    let field;
    try {
      field = src.getField();
    } catch (err) {
      return { error: "Could not read the cube grid: " + (err.message || String(err)) };
    }
    if (!field) return null;
    const st = src.getStyle();
    const mol = src.getMolecule();
    const P = V.add(fr.c, V.mul(fr.n, st.offset || 0));
    const ext = Slice.planeExtent(P, fr.u, fr.v, mol.atoms, field);
    return { field, fr, st, mol, P, ext };
  }

  const num = (x) => (Math.round(x * 1e5) / 1e5).toString();

  function computeMap(res) {
    const info = planeInfo();
    if (!info || info.error) return info;
    const { field, fr, st, mol, P, ext } = info;

    const w = ext.u1 - ext.u0, h = ext.v1 - ext.v0;
    const d = Math.max(w, h) / (res - 1);
    const nu = Math.max(2, Math.ceil(w / d) + 1);
    const nv = Math.max(2, Math.ceil(h / d) + 1);
    const sKey = [field.id, res, ...P, ...fr.u, ...fr.v, ext.u0, ext.v0, ext.u1, ext.v1].map((x) => (typeof x === "number" ? num(x) : x)).join(",");

    let s = cacheGet(sampleCache, sKey);
    if (!s) {
      const P0 = V.add(P, V.add(V.mul(fr.u, ext.u0), V.mul(fr.v, ext.v0)));
      const r = Slice.sampleField(field, P0, fr.u, fr.v, d, nu, nv);
      s = { vals: r.vals, maxAbs: r.maxAbs, nu, nv, u0: ext.u0, v0: ext.v0, d };
      cachePut(sampleCache, sKey, s);
    }

    const iso = st.iso || {};
    const lv = Slice.contourLevels(s.maxAbs, iso.isovalue, st.down, st.density);
    const empty = !(s.maxAbs >= lv.lowest);
    const showPos = iso.showPos !== false, showNeg = iso.showNeg !== false;
    const cKey = [sKey, lv.levels.map(num).join("/"), showPos, showNeg, !!st.nodeLine].join("|");

    let c = cacheGet(contourCache, cKey);
    if (!c) {
      const contours = [];
      if (!empty) {
        for (const L of lv.levels) {
          const bold = Math.abs(L - lv.iso) < lv.iso * 1e-9;
          if (showPos) contours.push({ level: L, sign: 1, bold, lines: Slice.contour(s.vals, nu, nv, L) });
          if (showNeg) contours.push({ level: -L, sign: -1, bold, lines: Slice.contour(s.vals, nu, nv, -L) });
        }
      }
      // thin lines first, the bold isovalue line on top
      contours.sort((a, b) => (a.bold === b.bold ? 0 : a.bold ? 1 : -1));
      let nodeLines = [];
      if (st.nodeLine && !empty) {
        const mask = Slice.nodeMask(s.vals, nu, nv, lv.lowest, Math.max(1, Math.ceil(0.6 / d)));
        nodeLines = Slice.contour(s.vals, nu, nv, 0, mask);
      }
      // Region with anything drawn (|value| ≥ lowest level) → used to fit the view.
      let box = null;
      if (!empty) {
        let i0 = nu, i1 = -1, j0 = nv, j1 = -1;
        const thr = lv.lowest;
        for (let j = 0; j < nv; j++) {
          const row = j * nu;
          for (let i = 0; i < nu; i++) {
            if (Math.abs(s.vals[row + i]) >= thr) {
              if (i < i0) i0 = i;
              if (i > i1) i1 = i;
              if (j < j0) j0 = j;
              if (j > j1) j1 = j;
            }
          }
        }
        if (i1 >= 0) box = { u0: s.u0 + i0 * d, u1: s.u0 + i1 * d, v0: s.v0 + j0 * d, v1: s.v0 + j1 * d };
      }
      c = { contours, nodeLines, box };
      cachePut(contourCache, cKey, c);
    }

    // atoms close to the plane
    // atomFilter: "all" | "outer" (inside the outermost contour) |
    // "iso" (inside the bold isovalue contour). The value is read at the
    // atom's position in the map (bilinear from the samples); only lobes
    // that are switched on count. Nothing drawn (nodal plane) → all shown.
    const filter = st.atomFilter || "all";
    const thr = filter === "iso" ? lv.iso : lv.lowest;
    const valueAt = (u, v) => {
      const fi = (u - s.u0) / s.d, fj = (v - s.v0) / s.d;
      if (!(fi >= 0 && fj >= 0 && fi <= nu - 1 && fj <= nv - 1)) return NaN;
      const i0 = Math.min(nu - 2, Math.floor(fi)), j0 = Math.min(nv - 2, Math.floor(fj));
      const tx = fi - i0, ty = fj - j0, at = (i, j) => s.vals[j * nu + i];
      return (at(i0, j0) * (1 - tx) + at(i0 + 1, j0) * tx) * (1 - ty) + (at(i0, j0 + 1) * (1 - tx) + at(i0 + 1, j0 + 1) * tx) * ty;
    };
    const inOrbital = (u, v) => {
      if (filter === "all" || empty) return true;
      const val = valueAt(u, v);
      if (!(Math.abs(val) >= thr)) return false;
      return val > 0 ? showPos : showNeg;
    };
    const atoms = [];
    const localIdx = new Map();
    const maxDist = Math.max(0, st.atomDist || 0) + 1e-6;
    for (const a of mol.atoms) {
      if (mol.visible && !mol.visible.has(a.index)) continue;
      const r = [a.x - P[0], a.y - P[1], a.z - P[2]];
      const dist = Math.abs(V.dot(r, fr.n));
      if (dist > maxDist) continue;
      const au = V.dot(r, fr.u), av = V.dot(r, fr.v);
      if (!inOrbital(au, av)) continue;
      localIdx.set(a.index, atoms.length);
      atoms.push({
        index: a.index,
        element: a.element,
        u: au,
        v: av,
        dist,
        color: mol.colorOf(a.element),
        radius: Math.min(0.55, Math.max(0.12, mol.radiusOf(a.element) * 0.6))
      });
    }
    const bonds = [];
    for (const b of mol.bonds || []) {
      const i = localIdx.get(b.i), j = localIdx.get(b.j);
      if (i !== undefined && j !== undefined) bonds.push([i, j]);
    }

    // Fit region: drawn contours ∪ shown atoms, plus a small margin.
    let fit = c.box ? { ...c.box } : null;
    for (const a of atoms) {
      const r = a.radius + 0.3;
      if (!fit) fit = { u0: a.u - r, u1: a.u + r, v0: a.v - r, v1: a.v + r };
      fit.u0 = Math.min(fit.u0, a.u - r); fit.u1 = Math.max(fit.u1, a.u + r);
      fit.v0 = Math.min(fit.v0, a.v - r); fit.v1 = Math.max(fit.v1, a.v + r);
    }
    if (fit) {
      const m = 0.4;
      fit = { u0: fit.u0 - m, u1: fit.u1 + m, v0: fit.v0 - m, v1: fit.v1 + m };
      for (const [lo, hi] of [["u0", "u1"], ["v0", "v1"]]) {
        if (fit[hi] - fit[lo] < 3) { const mid = (fit[hi] + fit[lo]) / 2; fit[lo] = mid - 1.5; fit[hi] = mid + 1.5; }
      }
    } else {
      fit = { ...ext };
    }

    return {
      s, ext, fit, P, frame: fr,
      levels: empty ? null : lv,
      levelInfo: lv,
      empty,
      contours: c.contours,
      nodeLines: c.nodeLines,
      atoms, bonds, style: st
    };
  }

  // lock (optional): { pxPerCss, cu, cv } — reuse another render's framing
  // exactly (Combine / Save all: same scale and centre in every panel).
  // While the map is turned with Alt + drag, scale and centre are held
  // fixed (rotLock) so the picture turns in place instead of re-fitting on
  // every step; at the end the lock is converted back to zoom/pan.
  let rotLock = null, unlockPending = false;

  function viewFor(map, W, H, k, lock) {
    if (lock) return { W, H, scale: lock.pxPerCss * k, cu: lock.cu, cv: lock.cv };
    if (rotLock) return { W, H, scale: rotLock.pxPerCss * k, cu: rotLock.cu, cv: rotLock.cv };
    const e = map.fit || map.ext;
    const pad = 14 * k;
    const fit = Math.min((W - 2 * pad) / (e.u1 - e.u0), (H - 2 * pad) / (e.v1 - e.v0));
    return {
      W, H,
      scale: Math.max(1e-6, fit * pan.zoom),
      cu: (e.u0 + e.u1) / 2 + pan.du,
      cv: (e.v0 + e.v1) / 2 + pan.dv
    };
  }

  function drawStyle(map, k, onScreen) {
    const st = map.style;
    const iso = st.iso || {};
    const css = getComputedStyle(document.documentElement);
    const bg = onScreen ? (css.getPropertyValue("--viewer-bg").trim() || "#ffffff") : "#ffffff";
    const ink = onScreen ? (css.getPropertyValue("--text").trim() || "#1a1a1a") : "#1a1a1a";
    return {
      bg, bgHex: bg, ink,
      lineScale: k,
      fill: st.fill || "bands",
      posColor: iso.posColor || "#3050f8",
      negColor: iso.negColor || "#ff0d0d",
      showPos: iso.showPos !== false,
      showNeg: iso.showNeg !== false,
      atomDist: st.atomDist
    };
  }

  // ---------- on-screen rendering ----------
  // While zooming / panning the fill is computed coarser; ~0.2 s after the
  // last step one sharp render follows.
  let interacting = false, interactTimer = 0;
  function markInteracting() {
    interacting = true;
    clearTimeout(interactTimer);
    interactTimer = setTimeout(() => { interacting = false; requestRender(false); }, 200);
  }

  let raf = 0, idleTimer = 0, pendingFull = false;

  function requestRender(quick = false) {
    if (!host) return;
    if (quick) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => requestRender(false), 220);
    } else {
      pendingFull = true;
    }
    if (!raf) {
      raf = requestAnimationFrame(() => {
        raf = 0;
        const full = pendingFull;
        pendingFull = false;
        render(!full);
      });
    }
  }

  function render(quick) {
    if (!isVisible()) return;
    const rect = host.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(1, Math.round(rect.width * dpr));
    const H = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }

    let map = null;
    try {
      map = computeMap(quick ? RES_QUICK : RES_FULL);
    } catch (err) {
      map = { error: err.message || String(err) };
    }

    if (!map || map.error) {
      lastMap = null;
      const css = getComputedStyle(document.documentElement);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.fillStyle = css.getPropertyValue("--viewer-bg").trim() || "#ffffff";
      ctx.fillRect(0, 0, W, H);
      infoEl.textContent = "";
      legendEl.innerHTML = "";
      showMessage(map && map.error ? map.error : "");
      return;
    }

    if (rotLock && unlockPending && !quick) {
      const e = map.fit || map.ext;
      const pad = 14 * dpr;
      const fit = Math.min((W - 2 * pad) / (e.u1 - e.u0), (H - 2 * pad) / (e.v1 - e.v0));
      pan.zoom = Math.min(40, Math.max(0.05, (rotLock.pxPerCss * dpr) / fit));
      pan.du = rotLock.cu - (e.u0 + e.u1) / 2;
      pan.dv = rotLock.cv - (e.v0 + e.v1) / 2;
      rotLock = null;
      unlockPending = false;
    }
    const view = viewFor(map, W, H, dpr);
    const style = drawStyle(map, dpr, true);
    // fill per CSS pixel (not per device pixel); half that while moving
    style.fillScale = (quick || interacting ? 0.5 : 1) / dpr;
    Slice.drawMap(ctx, map, view, style);
    if (map.style.showScaleBar) Slice.drawScaleBar(ctx, W - 14 * dpr, H - 12 * dpr, view.scale, dpr, style.ink);
    renderLegend(map);
    lastMap = map;
    lastView = { ...view, dpr };

    const lv = map.levelInfo;
    const st = map.style;
    const off = Number(st.offset || 0);
    infoEl.textContent =
      (lv.down > 1
        ? `Contours from ±${fmt(lv.lowest)} (isovalue ÷ ${lv.down}), ${lv.density} per halving · bold ±${fmt(lv.iso)}`
        : `Contours from the isovalue ±${fmt(lv.iso)} (bold) upward, ${lv.density} per halving`) +
      (off ? ` · offset ${off > 0 ? "+" : ""}${off.toFixed(2)} Å` : "");
    infoEl.title = infoEl.textContent;
    showMessage(
      map.empty
        ? `|value| ≤ ${fmt(map.s.maxAbs)} everywhere in this plane — a nodal plane? Try an offset (e.g. 0.5–1 Å) or a lower isovalue.`
        : ""
    );
  }

  function mapElements(map) {
    const out = [];
    for (const a of map.atoms) if (!out.includes(a.element)) out.push(a.element);
    return out;
  }

  function renderLegend(map) {
    const st = map.style;
    const els = st.showLegend ? mapElements(map) : [];
    const prio = { H: 0, C: 1 };
    els.sort((a, b) => ((prio[a] ?? 2) - (prio[b] ?? 2)) || a.localeCompare(b));
    legendEl.style.setProperty("--legend-scale", String(st.legendScale || 1));
    const colorOf = src.getMolecule().colorOf;
    legendEl.innerHTML = els.map((e) =>
      `<div class="viewer-legend-item"><span class="viewer-legend-swatch" style="background:${colorOf(e)}"></span><span>${e}</span></div>`
    ).join("");
  }

  function showMessage(text) {
    msgEl.textContent = text;
    msgEl.hidden = !text;
  }

  function fmt(x) {
    if (!Number.isFinite(x) || x === 0) return "0";
    const a = Math.abs(x);
    if (a >= 0.001 && a < 1000) return String(Number(x.toPrecision(3)));
    return x.toExponential(1).replace("e", "e");
  }

  // ---------- export render ----------
  /*
    Renders the current 2D view off-screen at `scale` × the on-screen
    size (white background, no scale bar — the caller adds it outside the
    map). Resolves { dataUrl, effScale, pxPerA, width, height }.
  */
  function renderRaw({ scale = 3, maxDim = 8192, lock = null } = {}) {
    return new Promise((resolve, reject) => {
      try {
        const size = src.getRawSizeCss();
        let W = Math.round(size.width * scale), H = Math.round(size.height * scale);
        if (W > maxDim || H > maxDim) {
          const f = maxDim / Math.max(W, H);
          W = Math.round(W * f);
          H = Math.round(H * f);
        }
        W = Math.max(2, W); H = Math.max(2, H);
        const k = W / Math.max(1, size.width);
        const res = Math.max(RES_FULL, Math.min(1000, Math.round(Math.max(W, H) / 5)));
        const map = computeMap(res);
        if (!map || map.error) throw new Error(map && map.error ? map.error : "No slice available.");
        const c = document.createElement("canvas");
        c.width = W;
        c.height = H;
        const cx = c.getContext("2d", { willReadFrequently: true });
        // The on-screen view was fitted with a 14 px pad per css pixel; keep
        // the same framing by using the css size as reference.
        const view = viewFor(map, W, H, k, lock);
        Slice.drawMap(cx, map, view, drawStyle(map, k, false));
        resolve({
          dataUrl: c.toDataURL("image/png"), effScale: k, pxPerA: view.scale, width: W, height: H, empty: map.empty,
          elements: mapElements(map),
          lock: { pxPerCss: view.scale / k, cu: view.cu, cv: view.cv }
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  // Corners (Å, 3D) of the visible plane region — for the plane shown in 3D.
  // Uses the fitted region (drawn contours ∪ shown atoms), not the whole
  // sampled area, so the plane in 3D is about as big as the map's content.
  function planeCorners() {
    const map = computeMap(RES_QUICK);
    if (!map || map.error) return null;
    const { P, frame: fr } = map;
    const ext = map.fit || map.ext;
    const at = (s, t) => V.add(P, V.add(V.mul(fr.u, s), V.mul(fr.v, t)));
    return {
      corners: [at(ext.u0, ext.v0), at(ext.u1, ext.v0), at(ext.u1, ext.v1), at(ext.u0, ext.v1)],
      normal: fr.n
    };
  }

  function resetView() {
    rotLock = null;
    unlockPending = false;
    pan.zoom = 1;
    pan.du = 0;
    pan.dv = 0;
    requestRender(false);
  }

  // ---------- interaction: wheel zoom, drag pan, double-click reset, readout ----------
  function installInteraction() {
    let drag = null;

    const toCanvas = (e) => {
      const r = canvas.getBoundingClientRect();
      const dpr = lastView ? lastView.dpr : window.devicePixelRatio || 1;
      return { x: (e.clientX - r.left) * dpr, y: (e.clientY - r.top) * dpr };
    };

    canvas.addEventListener("wheel", (e) => {
      if (!lastView || !lastMap) return;
      e.preventDefault();
      const { x, y } = toCanvas(e);
      const v = lastView;
      const uAt = v.cu + (x - v.W / 2) / v.scale;
      const vAt = v.cv - (y - v.H / 2) / v.scale;
      const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015));
      const newZoom = Math.min(40, Math.max(0.2, pan.zoom * factor));
      const newScale = v.scale * (newZoom / pan.zoom);
      pan.zoom = newZoom;
      const e0 = lastMap.fit || lastMap.ext;
      pan.du = uAt - (x - v.W / 2) / newScale - (e0.u0 + e0.u1) / 2;
      pan.dv = vAt + (y - v.H / 2) / newScale - (e0.v0 + e0.v1) / 2;
      markInteracting();
      requestRender(false);
    }, { passive: false });

    // pointer angle around the pane centre, counter-clockwise positive
    const pointerAngle = (e) => {
      const r = canvas.getBoundingClientRect();
      return (Math.atan2(-(e.clientY - (r.top + r.height / 2)), e.clientX - (r.left + r.width / 2)) * 180) / Math.PI;
    };
    const wrap180 = (d) => ((d + 540) % 360) - 180;

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !lastView) return;
      canvas.setPointerCapture(e.pointerId);
      if (e.altKey && src.onRotate) {
        // Alt (Option on a Mac) + drag: turn the map in its plane
        e.preventDefault();
        rotLock = { pxPerCss: lastView.scale / lastView.dpr, cu: lastView.cu, cv: lastView.cv };
        unlockPending = false;
        drag = { rot: true, ang: pointerAngle(e) };
        canvas.classList.add("rotating");
        return;
      }
      drag = { x: e.clientX, y: e.clientY };
      canvas.classList.add("dragging");
    });
    canvas.addEventListener("pointermove", (e) => {
      if (drag && drag.rot) {
        const now = pointerAngle(e);
        const d = wrap180(now - drag.ang);
        drag.ang = now;
        if (Math.abs(d) < 1e-3) return;
        // map coordinates of every point turn by d → so does the view centre
        const c = Math.cos((d * Math.PI) / 180), s = Math.sin((d * Math.PI) / 180);
        const { cu, cv } = rotLock;
        rotLock.cu = c * cu - s * cv;
        rotLock.cv = s * cu + c * cv;
        src.onRotate(d);
        return;
      }
      if (drag && lastView) {
        const dpr = lastView.dpr;
        pan.du -= ((e.clientX - drag.x) * dpr) / lastView.scale;
        pan.dv += ((e.clientY - drag.y) * dpr) / lastView.scale;
        drag = { x: e.clientX, y: e.clientY };
        markInteracting();
        requestRender(false);
        return;
      }
      updateReadout(e);
    });
    const endDrag = () => {
      const wasRot = drag && drag.rot;
      drag = null;
      canvas.classList.remove("dragging", "rotating");
      if (wasRot) {
        unlockPending = true;
        requestRender(false);
        if (src.onRotateEnd) src.onRotateEnd();
      }
    };
    // "rotate" cursor while Alt / Option is held
    const setAlt = (on) => canvas.classList.toggle("alt-held", on);
    window.addEventListener("keydown", (e) => { if (e.key === "Alt") setAlt(true); });
    window.addEventListener("keyup", (e) => { if (e.key === "Alt") setAlt(false); });
    window.addEventListener("blur", () => setAlt(false));
    canvas.addEventListener("pointerup", endDrag);
    canvas.addEventListener("pointercancel", endDrag);
    canvas.addEventListener("pointerleave", () => { readoutEl.textContent = ""; });
    canvas.addEventListener("dblclick", () => resetView());

    function updateReadout(e) {
      if (!lastMap || !lastView) { readoutEl.textContent = ""; return; }
      const { x, y } = toCanvas(e);
      const v = lastView;
      const u = v.cu + (x - v.W / 2) / v.scale;
      const w = v.cv - (y - v.H / 2) / v.scale;
      const s = lastMap.s;
      const fi = (u - s.u0) / s.d, fj = (w - s.v0) / s.d;
      if (fi < 0 || fj < 0 || fi > s.nu - 1 || fj > s.nv - 1) { readoutEl.textContent = ""; return; }
      const i0 = Math.min(s.nu - 2, Math.floor(fi)), j0 = Math.min(s.nv - 2, Math.floor(fj));
      const tx = fi - i0, ty = fj - j0;
      const at = (i, j) => s.vals[j * s.nu + i];
      const val = (at(i0, j0) * (1 - tx) + at(i0 + 1, j0) * tx) * (1 - ty) + (at(i0, j0 + 1) * (1 - tx) + at(i0 + 1, j0 + 1) * tx) * ty;
      readoutEl.textContent = Number.isFinite(val) ? `value ${val >= 0 ? "+" : "−"}${fmt(Math.abs(val))}` : "";
    }
  }

  return { init, requestRender, renderRaw, planeCorners, resetView, clearCache, isVisible };
})();
