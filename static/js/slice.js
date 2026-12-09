"use strict";

/*
  2D slice / contour map ("projection map") through a cube field.

  Pure math + drawing, no DOM state of its own (slice-view.js owns the
  on-screen pane, app.js decides which plane is used).

  Pipeline:
    1. buildField(): parse the cube's voxel values once and turn them into
       interpolating cubic B-spline coefficients — the same C2 spline the
       high-res isosurface uses (cube-supersample.js), but over the WHOLE
       grid and WITHOUT the Gaussian denoise, so the map is exact at every
       grid point. Works for any (also non-orthogonal) grid vectors.
    2. sampleField(): evaluate that spline on a fine square grid in the
       plane (≈ 0.02–0.04 Å spacing, far below the cube's own spacing).
    3. contour(): marching squares per level; crossing points are keyed
       by grid edge, so the segments join into exact polylines (needed
       for clean dashes on the negative lines).
    4. drawMap(): band fill (per output pixel, bilinear from the samples,
       so it stays smooth at any export size), contour lines, node line,
       bonds and atoms, all in plane coordinates (Å) → crisp at any scale.

  Plane coordinates: the plane is P + s·u + t·v (Å), u/v orthonormal,
  n = u × v points toward the viewer. On a map u is right, v is up.
*/
window.MOVIEWER_SLICE = (() => {
  const Cube = window.MOVIEWER_CUBE;
  const SS = window.MOVIEWER_SUPERSAMPLE;
  const BOHR = Cube.BOHR_TO_ANGSTROM;
  let nextFieldId = 1;

  // ---------- small vector helpers ----------
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const mul = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => Math.hypot(a[0], a[1], a[2]);
  const unit = (a) => { const l = norm(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

  // rows → inverse (3x3)
  function inv3(m) {
    const [a, b, c] = m[0], [d, e, f] = m[1], [g, h, i] = m[2];
    const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
    const det = a * A + b * B + c * C;
    if (Math.abs(det) < 1e-14) throw new Error("Cube grid vectors are degenerate.");
    const k = 1 / det;
    return [
      [A * k, -(b * i - c * h) * k, (b * f - c * e) * k],
      [B * k, (a * i - c * g) * k, -(a * f - c * d) * k],
      [C * k, -(a * h - b * g) * k, (a * e - b * d) * k]
    ];
  }
  const mv = (m, v) => [dot(m[0], v), dot(m[1], v), dot(m[2], v)];

  // ---------- 1. field ----------
  function buildField(rawText) {
    const g = Cube.parseGridValues(rawText);
    const [nx, ny, nz] = g.counts;
    const vals = g.values; // fresh Float64Array, prefiltered in place
    let maxAbs = 0;
    for (let i = 0; i < vals.length; i++) {
      const a = Math.abs(vals[i]);
      if (a > maxAbs) maxAbs = a;
    }
    SS.prefilterBox(vals, nx, ny, nz);

    const O = g.origin.map(Number);
    const a = g.vectors[0].map(Number), b = g.vectors[1].map(Number), c = g.vectors[2].map(Number);
    // p_bohr − O = i·a + j·b + k·c  →  columns a, b, c
    const A = [[a[0], b[0], c[0]], [a[1], b[1], c[1]], [a[2], b[2], c[2]]];

    const corners = [];
    for (const i of [0, nx - 1]) for (const j of [0, ny - 1]) for (const k of [0, nz - 1]) {
      const p = add(O, add(mul(a, i), add(mul(b, j), mul(c, k))));
      corners.push(mul(p, BOHR));
    }

    return {
      id: nextFieldId++,
      coef: new Float32Array(vals),
      nx, ny, nz,
      origin: O,
      Ainv: inv3(A),
      corners, // 8 grid corners in Å
      maxAbs
    };
  }

  // ---------- 2. sampling ----------
  /*
    Evaluates the field on an nu × nv grid: sample (i, j) sits at
    P0 + i·d·u + j·d·v (Å). Returns Float32Array (row j, column i);
    NaN outside the cube grid.
  */
  function sampleField(field, P0, u, v, d, nu, nv) {
    const { coef, nx, ny, nz, origin, Ainv } = field;
    const mirror = SS.mirrorIdx;
    const toFrac = (pA) => mv(Ainv, sub(mul(pA, 1 / BOHR), origin));
    const F0 = toFrac(P0);
    const FU = mv(Ainv, mul(u, d / BOHR));
    const FV = mv(Ainv, mul(v, d / BOHR));

    const out = new Float32Array(nu * nv);
    const wx = new Float64Array(4), wy = new Float64Array(4), wz = new Float64Array(4);
    const ix = new Int32Array(4), iy = new Int32Array(4), iz = new Int32Array(4);
    const eps = 1e-6;
    const syz = ny * nz;
    let maxAbs = 0;

    const weights = (t, w) => {
      const t2 = t * t, t3 = t2 * t, s = 1 - t;
      w[0] = (s * s * s) / 6;
      w[1] = (3 * t3 - 6 * t2 + 4) / 6;
      w[2] = (-3 * t3 + 3 * t2 + 3 * t + 1) / 6;
      w[3] = t3 / 6;
    };
    const indices = (i0, n, idx, mult) => {
      for (let m = 0; m < 4; m++) {
        const ii = i0 - 1 + m;
        idx[m] = (ii >= 0 && ii < n ? ii : mirror(ii, n)) * mult;
      }
    };

    for (let j = 0; j < nv; j++) {
      for (let i = 0; i < nu; i++) {
        const fx = F0[0] + i * FU[0] + j * FV[0];
        const fy = F0[1] + i * FU[1] + j * FV[1];
        const fz = F0[2] + i * FU[2] + j * FV[2];
        if (fx < -eps || fy < -eps || fz < -eps || fx > nx - 1 + eps || fy > ny - 1 + eps || fz > nz - 1 + eps) {
          out[j * nu + i] = NaN;
          continue;
        }
        const x0 = Math.min(Math.floor(fx), nx - 1), y0 = Math.min(Math.floor(fy), ny - 1), z0 = Math.min(Math.floor(fz), nz - 1);
        weights(fx - x0, wx); weights(fy - y0, wy); weights(fz - z0, wz);
        indices(x0, nx, ix, syz); indices(y0, ny, iy, nz); indices(z0, nz, iz, 1);
        let sum = 0;
        for (let a = 0; a < 4; a++) {
          let sa = 0;
          for (let b = 0; b < 4; b++) {
            const base = ix[a] + iy[b];
            sa += wy[b] * (wz[0] * coef[base + iz[0]] + wz[1] * coef[base + iz[1]] + wz[2] * coef[base + iz[2]] + wz[3] * coef[base + iz[3]]);
          }
          sum += wx[a] * sa;
        }
        out[j * nu + i] = sum;
        const ab = Math.abs(sum);
        if (ab > maxAbs) maxAbs = ab;
      }
    }
    return { vals: out, maxAbs };
  }

  /*
    Region of the plane worth showing: the atoms' extent (projected) plus
    a margin, intersected with the cube grid's projected box. Coordinates
    are relative to the plane point P.
  */
  function planeExtent(P, u, v, atoms, field, margin = 4) {
    let a0 = Infinity, a1 = -Infinity, b0 = Infinity, b1 = -Infinity;
    for (const at of atoms) {
      const r = [at.x - P[0], at.y - P[1], at.z - P[2]];
      const s = dot(r, u), t = dot(r, v);
      a0 = Math.min(a0, s); a1 = Math.max(a1, s);
      b0 = Math.min(b0, t); b1 = Math.max(b1, t);
    }
    let g0 = Infinity, g1 = -Infinity, h0 = Infinity, h1 = -Infinity;
    for (const c of field.corners) {
      const r = sub(c, P);
      const s = dot(r, u), t = dot(r, v);
      g0 = Math.min(g0, s); g1 = Math.max(g1, s);
      h0 = Math.min(h0, t); h1 = Math.max(h1, t);
    }
    let e = Number.isFinite(a0)
      ? { u0: Math.max(a0 - margin, g0), u1: Math.min(a1 + margin, g1), v0: Math.max(b0 - margin, h0), v1: Math.min(b1 + margin, h1) }
      : null;
    if (!e || e.u1 - e.u0 < 0.5 || e.v1 - e.v0 < 0.5) e = { u0: g0, u1: g1, v0: h0, v1: h1 };
    // keep a sensible minimum size (single atoms, tiny molecules)
    const minSize = 4;
    for (const [lo, hi] of [["u0", "u1"], ["v0", "v1"]]) {
      if (e[hi] - e[lo] < minSize) {
        const m = (e[hi] + e[lo]) / 2;
        e[lo] = m - minSize / 2; e[hi] = m + minSize / 2;
      }
    }
    return e;
  }

  // ---------- levels ----------
  /*
    Logarithmic levels ±iso · 2^(j / density). Two independent settings:
      down     how far below the isovalue the lines reach (lowest level =
               iso / down) — this sets how large the drawn regions are
      density  lines per halving (1 = ×2 steps, 2 = ×√2, 3 = ×∛2, …) —
               more lines without larger regions
    The isovalue itself is always one of the levels (drawn bold). Above it
    the levels continue up to the largest |value| in the plane.
  */
  function contourLevels(maxAbs, isovalue, down = 8, density = 2) {
    const iso = Math.abs(isovalue) || 0.01;
    const m = Math.max(1, Math.round(density));
    const jLow = -Math.round(Math.log2(Math.max(1, down)) * m);
    let jTop = maxAbs > iso ? Math.floor(Math.log2(maxAbs / iso) * m + 1e-9) : 0;
    jTop = Math.min(jTop, jLow + 60); // keep it sane for very peaked fields
    const levels = [];
    for (let j = jLow; j <= jTop; j++) levels.push(iso * Math.pow(2, j / m));
    return { levels, lowest: levels[0], base: levels[0], iso, down, density: m };
  }

  // ---------- 3. marching squares ----------
  // Corners a=(i,j) b=(i+1,j) c=(i+1,j+1) d=(i,j+1); edges
  // 0 bottom (a–b), 1 right (b–c), 2 top (d–c), 3 left (a–d).
  const CASES = [
    [], [[3, 0]], [[0, 1]], [[3, 1]], [[1, 2]], null, [[0, 2]], [[3, 2]],
    [[2, 3]], [[0, 2]], null, [[1, 2]], [[1, 3]], [[0, 1]], [[3, 0]], []
  ];

  /*
    Per-cell min / max of a sample grid, computed once per grid (cached by
    the array itself): a level can only cross cells with min ≤ level < max,
    so all other cells are skipped without looking at their corners. Cells
    touching NaN (outside the cube) get an empty range.
  */
  const cellRangeCache = new WeakMap();
  function cellRange(vals, nu, nv) {
    let r = cellRangeCache.get(vals);
    if (r) return r;
    const nc = (nu - 1) * (nv - 1);
    const mn = new Float32Array(nc), mx = new Float32Array(nc);
    let c = 0;
    for (let j = 0; j < nv - 1; j++) {
      const r0 = j * nu, r1 = r0 + nu;
      for (let i = 0; i < nu - 1; i++, c++) {
        const a = vals[r0 + i], b = vals[r0 + i + 1], d = vals[r1 + i], e = vals[r1 + i + 1];
        if (a !== a || b !== b || d !== d || e !== e) { mn[c] = Infinity; mx[c] = -Infinity; continue; }
        mn[c] = Math.min(a, b, d, e);
        mx[c] = Math.max(a, b, d, e);
      }
    }
    r = { mn, mx };
    cellRangeCache.set(vals, r);
    return r;
  }

  // Reused scratch arrays, indexed by grid-edge id. A "stamp" per call
  // marks which entries are valid, so nothing has to be cleared between
  // calls (this replaced two Maps — the main cost of contouring).
  let ws = null;
  function workspace(E) {
    if (!ws || ws.E < E) {
      ws = {
        E, stamp: 0,
        pStamp: new Int32Array(E), px: new Float32Array(E), py: new Float32Array(E),
        eStamp: new Int32Array(E), e1: new Int32Array(E), e2: new Int32Array(E)
      };
    }
    return ws;
  }

  /*
    Returns an array of polylines (Float32Array [x0, y0, x1, y1, …]) in
    sample-index coordinates. `mask` (optional Uint8Array per cell):
    0 = skip that cell.
  */
  function contour(vals, nu, nv, level, mask) {
    const nH = nu * nv;
    const w = workspace(2 * nH);
    const st = ++w.stamp;
    const { pStamp, px, py, eStamp, e1, e2 } = w;
    const { mn, mx } = cellRange(vals, nu, nv);
    const segA = [], segB = [];

    const link = (e, s) => {
      if (eStamp[e] !== st) { eStamp[e] = st; e1[e] = s; e2[e] = -1; }
      else e2[e] = s;
    };

    const ncu = nu - 1;
    for (let j = 0, c = 0; j < nv - 1; j++) {
      for (let i = 0; i < ncu; i++, c++) {
        if (mx[c] <= level || mn[c] > level) continue; // no crossing in this cell
        if (mask && !mask[c]) continue;
        const ia = j * nu + i;
        const va = vals[ia], vb = vals[ia + 1], vc = vals[ia + nu + 1], vd = vals[ia + nu];
        const code = (va > level ? 1 : 0) | (vb > level ? 2 : 0) | (vc > level ? 4 : 0) | (vd > level ? 8 : 0);
        if (code === 0 || code === 15) continue;
        let segs = CASES[code];
        if (!segs) {
          const center = (va + vb + vc + vd) / 4 > level;
          if (code === 5) segs = center ? [[0, 1], [2, 3]] : [[3, 0], [1, 2]];
          else segs = center ? [[3, 0], [1, 2]] : [[0, 1], [2, 3]];
        }
        // edges: 0 bottom H(i,j), 1 right V(i+1,j), 2 top H(i,j+1), 3 left V(i,j)
        const E0 = ia, E1 = nH + ia + 1, E2 = ia + nu, E3 = nH + ia;
        for (let k = 0; k < segs.length; k++) {
          const p = segs[k];
          const ea = p[0] === 0 ? E0 : p[0] === 1 ? E1 : p[0] === 2 ? E2 : E3;
          const eb = p[1] === 0 ? E0 : p[1] === 1 ? E1 : p[1] === 2 ? E2 : E3;
          const s = segA.length;
          segA.push(ea); segB.push(eb);
          link(ea, s); link(eb, s);
        }
      }
    }

    const point = (id) => {
      if (pStamp[id] === st) return;
      pStamp[id] = st;
      let i0, j0, i1, j1;
      if (id < nH) { j0 = (id / nu) | 0; i0 = id - j0 * nu; i1 = i0 + 1; j1 = j0; }
      else { const r = id - nH; j0 = (r / nu) | 0; i0 = r - j0 * nu; i1 = i0; j1 = j0 + 1; }
      const v0 = vals[j0 * nu + i0], v1 = vals[j1 * nu + i1];
      const t = v1 === v0 ? 0.5 : Math.min(1, Math.max(0, (level - v0) / (v1 - v0)));
      px[id] = i0 + (i1 - i0) * t;
      py[id] = j0 + (j1 - j0) * t;
    };

    // join segments into polylines
    const nS = segA.length;
    const used = new Uint8Array(nS);
    const lines = [];
    const nextSeg = (e, s) => {
      if (eStamp[e] !== st) return -1;
      const a = e1[e], b = e2[e];
      if (a !== s && a >= 0 && !used[a]) return a;
      if (b !== s && b >= 0 && !used[b]) return b;
      return -1;
    };
    const chain = [];
    for (let s0 = 0; s0 < nS; s0++) {
      if (used[s0]) continue;
      used[s0] = 1;
      // backward from segA, then forward from segB
      const back = [segA[s0]];
      for (let e = segA[s0], s = s0; ;) {
        const t = nextSeg(e, s);
        if (t < 0) break;
        used[t] = 1;
        e = segA[t] === e ? segB[t] : segA[t];
        s = t;
        back.push(e);
      }
      chain.length = 0;
      for (let k = back.length - 1; k >= 0; k--) chain.push(back[k]);
      chain.push(segB[s0]);
      for (let e = segB[s0], s = s0; ;) {
        const t = nextSeg(e, s);
        if (t < 0) break;
        used[t] = 1;
        e = segA[t] === e ? segB[t] : segA[t];
        s = t;
        chain.push(e);
      }
      const arr = new Float32Array(chain.length * 2);
      for (let k = 0; k < chain.length; k++) {
        const id = chain[k];
        point(id);
        arr[2 * k] = px[id];
        arr[2 * k + 1] = py[id];
      }
      lines.push(arr);
    }
    return lines;
  }

  /*
    Cells where a node line (ψ = 0) is meaningful: some |ψ| ≥ threshold
    within `radius` samples. Without this the zero line also traces the
    numerical noise far away from the molecule.
  */
  function nodeMask(vals, nu, nv, threshold, radius) {
    const big = new Uint8Array(nu * nv);
    for (let k = 0; k < big.length; k++) big[k] = Math.abs(vals[k]) >= threshold ? 1 : 0;
    // separable dilation (box), rows then columns, via prefix sums
    const tmp = new Uint8Array(nu * nv);
    for (let j = 0; j < nv; j++) {
      let run = -1e9;
      for (let i = 0; i < nu; i++) { if (big[j * nu + i]) run = i; if (i - run <= radius) tmp[j * nu + i] = 1; }
      run = 1e9;
      for (let i = nu - 1; i >= 0; i--) { if (big[j * nu + i]) run = i; if (run - i <= radius) tmp[j * nu + i] = 1; }
    }
    const dil = new Uint8Array(nu * nv);
    for (let i = 0; i < nu; i++) {
      let run = -1e9;
      for (let j = 0; j < nv; j++) { if (tmp[j * nu + i]) run = j; if (j - run <= radius) dil[j * nu + i] = 1; }
      run = 1e9;
      for (let j = nv - 1; j >= 0; j--) { if (tmp[j * nu + i]) run = j; if (run - j <= radius) dil[j * nu + i] = 1; }
    }
    const mask = new Uint8Array((nu - 1) * (nv - 1));
    for (let j = 0; j < nv - 1; j++) for (let i = 0; i < nu - 1; i++) {
      mask[j * (nu - 1) + i] = dil[j * nu + i] & dil[j * nu + i + 1] & dil[(j + 1) * nu + i] & dil[(j + 1) * nu + i + 1];
    }
    return mask;
  }

  // ---------- 4. drawing ----------
  function hexToRgb(hex) {
    const h = String(hex || "#000").replace("#", "");
    const f = h.length === 3 ? h.split("").map((c) => c + c).join("") : h.padEnd(6, "0");
    return [parseInt(f.slice(0, 2), 16), parseInt(f.slice(2, 4), 16), parseInt(f.slice(4, 6), 16)];
  }

  function luminance(hex) {
    const [r, g, b] = hexToRgb(hex);
    return 0.299 * r + 0.587 * g + 0.114 * b;
  }

  /*
    map:  { s: {vals, nu, nv, u0, v0, d}, levels, contours: [{level, sign, bold, lines}],
            nodeLines, atoms: [{u, v, dist, element, color, radius}], bonds: [[a, b]] }
    view: { W, H, scale (px per Å), cu, cv (Å at canvas centre) }
    style:{ bg, ink, lineScale, fill: "off"|"bands"|"smooth", posColor, negColor,
            showPos, showNeg, atomDist }
  */
  function drawMap(ctx, map, view, style) {
    const { W, H, scale, cu, cv } = view;
    const ls = style.lineScale || 1;
    const toX = (u) => W / 2 + (u - cu) * scale;
    const toY = (v) => H / 2 - (v - cv) * scale;

    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = style.bg;
    ctx.fillRect(0, 0, W, H);
    if (map && style.fill !== "off" && map.levels) drawFill(ctx, map, view, style);
    if (!map) { ctx.restore(); return; }

    const { s } = map;
    const sx = (i) => toX(s.u0 + i * s.d);
    const sy = (j) => toY(s.v0 + j * s.d);
    const strokeLines = (lines) => {
      ctx.beginPath();
      for (const L of lines) {
        ctx.moveTo(sx(L[0]), sy(L[1]));
        for (let k = 2; k < L.length; k += 2) ctx.lineTo(sx(L[k]), sy(L[k + 1]));
      }
      ctx.stroke();
    };

    ctx.lineJoin = "round";
    ctx.lineCap = "round";

    if (map.nodeLines && map.nodeLines.length) {
      ctx.strokeStyle = style.ink;
      ctx.globalAlpha = 0.6;
      ctx.setLineDash([0.1 * ls, 3 * ls]); // dotted (round caps)
      ctx.lineCap = "round";
      ctx.lineWidth = 1.4 * ls;
      strokeLines(map.nodeLines);
      ctx.globalAlpha = 1;
    }

    for (const c of map.contours) {
      ctx.strokeStyle = c.sign > 0 ? style.posColor : style.negColor;
      ctx.lineWidth = (c.bold ? 2.6 : 1.15) * ls;
      ctx.lineCap = c.sign > 0 ? "round" : "butt";
      ctx.setLineDash(c.sign > 0 ? [] : c.bold ? [7 * ls, 4 * ls] : [4.5 * ls, 3 * ls]);
      strokeLines(c.lines);
    }
    ctx.setLineDash([]);
    ctx.lineCap = "round";

    // bonds, then atoms (nearer to the plane = more opaque)
    const fade = (d) => (style.atomDist > 0 ? 1 - 0.55 * Math.min(1, d / style.atomDist) : 1);
    ctx.strokeStyle = style.ink;
    ctx.lineWidth = 2.2 * ls;
    for (const [a, b] of map.bonds) {
      const A = map.atoms[a], B = map.atoms[b];
      ctx.globalAlpha = 0.75 * Math.min(fade(A.dist), fade(B.dist));
      ctx.beginPath();
      ctx.moveTo(toX(A.u), toY(A.v));
      ctx.lineTo(toX(B.u), toY(B.v));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    const sorted = map.atoms.map((a, i) => i).sort((i, j) => map.atoms[j].dist - map.atoms[i].dist);
    for (const i of sorted) {
      const a = map.atoms[i];
      const x = toX(a.u), y = toY(a.v);
      const r = Math.max(3.5 * ls, a.radius * scale);
      ctx.globalAlpha = fade(a.dist);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = a.color;
      ctx.fill();
      ctx.lineWidth = 1.1 * ls;
      ctx.strokeStyle = "#333333";
      ctx.stroke();
      const fs = Math.max(8 * ls, Math.min(r * 1.1, 13 * ls));
      ctx.font = `600 ${fs}px sans-serif`;
      ctx.textBaseline = "middle";
      if (r >= 6.5 * ls) {
        ctx.textAlign = "center";
        ctx.fillStyle = luminance(a.color) > 150 ? "#1a1a1a" : "#ffffff";
        ctx.fillText(a.element, x, y + 0.5 * ls);
      } else {
        ctx.textAlign = "left";
        ctx.fillStyle = style.ink;
        ctx.fillText(a.element, x + r + 2 * ls, y - r);
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  /*
    Fill at a reduced resolution (style.fillScale < 1): computed into an
    offscreen canvas and scaled up smoothly. On screen the fill is computed
    per CSS pixel instead of per device pixel (¼ of the work on a retina
    display) and at half that while the map is moving; the contour lines
    drawn on top hide the softer band edges. Exports use full resolution.
  */
  let fillCanvas = null;
  function drawFill(ctx, map, view, style) {
    const f = style.fillScale || 1;
    if (f >= 0.999) return drawFillDirect(ctx, map, view, style);
    const w = Math.max(1, Math.round(view.W * f)), h = Math.max(1, Math.round(view.H * f));
    if (!fillCanvas) fillCanvas = document.createElement("canvas");
    if (fillCanvas.width !== w || fillCanvas.height !== h) { fillCanvas.width = w; fillCanvas.height = h; }
    const fctx = fillCanvas.getContext("2d", { willReadFrequently: true });
    fctx.setTransform(1, 0, 0, 1, 0, 0);
    fctx.fillStyle = style.bg;
    fctx.fillRect(0, 0, w, h);
    drawFillDirect(fctx, map, { W: w, H: h, scale: view.scale * (w / view.W), cu: view.cu, cv: view.cv }, style);
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(fillCanvas, 0, 0, w, h, 0, 0, view.W, view.H);
    ctx.restore();
  }

  // Band (or smooth) fill, computed per output pixel from the samples.
  function drawFillDirect(ctx, map, view, style) {
    const { W, H, scale, cu, cv } = view;
    const { vals, nu, nv, u0, v0, d } = map.s;
    const lv = map.levels;
    const n = lv.levels.length;
    if (!n) return;
    const lowest = lv.lowest;
    const bg = hexToRgb(style.bgHex || "#ffffff");
    const pos = hexToRgb(style.posColor), neg = hexToRgb(style.negColor);
    const aMin = 0.07, aMax = 0.55;
    const smooth = style.fill === "smooth";
    const showPos = style.showPos !== false, showNeg = style.showNeg !== false;

    // Only the canvas region covered by the samples
    const x0 = Math.max(0, Math.floor(W / 2 + (u0 - cu) * scale));
    const x1 = Math.min(W, Math.ceil(W / 2 + (u0 + (nu - 1) * d - cu) * scale));
    const y0 = Math.max(0, Math.floor(H / 2 - (v0 + (nv - 1) * d - cv) * scale));
    const y1 = Math.min(H, Math.ceil(H / 2 - (v0 - cv) * scale));
    if (x1 <= x0 || y1 <= y0) return;
    const w = x1 - x0, h = y1 - y0;
    const img = ctx.getImageData(x0, y0, w, h);
    const px = img.data;

    // "From iso": only regions inside the isovalue line are filled — the
    // filled areas are then exactly the lobes of the 3D isosurface; the
    // lines below the isovalue stay as unfilled outlines.
    const fromIso = style.fill === "iso";
    const k0 = fromIso ? Math.max(0, lv.levels.findIndex((l) => Math.abs(l - lv.iso) < lv.iso * 1e-9)) : 0;
    const fillFrom = fromIso ? lv.iso : lowest;
    // per-band colors, premixed with the background
    const band = (rgb, b) => {
      const a = fromIso
        ? 0.22 + (aMax - 0.22) * (n - 1 - k0 > 0 ? (b - 1 - k0) / (n - 1 - k0) : 1)
        : aMin + (aMax - aMin) * (n > 1 ? (b - 1) / (n - 1) : 1);
      return [bg[0] + (rgb[0] - bg[0]) * a, bg[1] + (rgb[1] - bg[1]) * a, bg[2] + (rgb[2] - bg[2]) * a];
    };
    const posB = [null], negB = [null];
    for (let b = 1; b <= n; b++) { posB.push(band(pos, b)); negB.push(band(neg, b)); }
    // band index for |value|: number of levels ≤ |value|
    const bandOf = (av) => {
      let b = 0;
      while (b < n && av >= lv.levels[b]) b++;
      return b;
    };

    const fis = new Float32Array(w);
    for (let x = 0; x < w; x++) fis[x] = ((cu + (x0 + x + 0.5 - W / 2) / scale) - u0) / d;
    const span = Math.log2(lv.levels[n - 1] / lowest) || 1;

    for (let y = 0; y < h; y++) {
      const fj = ((cv - (y0 + y + 0.5 - H / 2) / scale) - v0) / d;
      if (fj < 0 || fj > nv - 1) continue;
      const j0 = Math.min(nv - 2, Math.floor(fj)), ty = fj - j0;
      const r0 = j0 * nu, r1 = r0 + nu;
      for (let x = 0; x < w; x++) {
        const fi = fis[x];
        if (fi < 0 || fi > nu - 1) continue;
        const i0 = Math.min(nu - 2, Math.floor(fi)), tx = fi - i0;
        const a = vals[r0 + i0], b = vals[r0 + i0 + 1], c = vals[r1 + i0], e = vals[r1 + i0 + 1];
        const val = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + e * tx) * ty;
        if (val !== val) continue; // NaN: outside the grid
        const av = Math.abs(val);
        if (av < (smooth ? lowest * 0.5 : fillFrom * (1 - 1e-9))) continue;
        const positive = val > 0;
        if (positive ? !showPos : !showNeg) continue;
        let col;
        if (smooth) {
          const t = Math.max(0, Math.min(1, Math.log2(av / lowest) / span));
          const al = av < lowest ? aMin * (av / lowest - 0.5) * 2 : aMin + (aMax - aMin) * t;
          const rgb = positive ? pos : neg;
          col = [bg[0] + (rgb[0] - bg[0]) * al, bg[1] + (rgb[1] - bg[1]) * al, bg[2] + (rgb[2] - bg[2]) * al];
        } else {
          col = (positive ? posB : negB)[bandOf(av)];
        }
        const o = (y * w + x) * 4;
        px[o] = col[0]; px[o + 1] = col[1]; px[o + 2] = col[2]; px[o + 3] = 255;
      }
    }
    ctx.putImageData(img, x0, y0);
  }

  // ---------- scale bar ----------
  function niceLength(pxPerA, targetPx) {
    const cands = [0.2, 0.5, 1, 2, 5, 10, 20, 50];
    let best = cands[0];
    for (const c of cands) if (c * pxPerA <= targetPx) best = c;
    return best;
  }

  // Draws a scale bar whose RIGHT end is at (xRight, yBase). Returns its width.
  function drawScaleBar(ctx, xRight, yBase, pxPerA, k, ink, targetPx) {
    const len = niceLength(pxPerA, targetPx || 90 * k);
    const w = len * pxPerA;
    ctx.save();
    ctx.strokeStyle = ink;
    ctx.fillStyle = ink;
    ctx.lineWidth = 2 * k;
    ctx.lineCap = "butt";
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(xRight - w, yBase - 5 * k);
    ctx.lineTo(xRight - w, yBase);
    ctx.lineTo(xRight, yBase);
    ctx.lineTo(xRight, yBase - 5 * k);
    ctx.stroke();
    ctx.font = `${12 * k}px sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.fillText(`${len} Å`, xRight - w / 2, yBase - 4 * k);
    ctx.restore();
    return w;
  }

  function scaleBarSize(pxPerA, k, targetPx) {
    const len = niceLength(pxPerA, targetPx || 90 * k);
    return { width: Math.max(len * pxPerA, 34 * k), height: 24 * k, length: len };
  }

  return {
    buildField, sampleField, planeExtent, contourLevels, contour, nodeMask,
    drawMap, drawScaleBar, scaleBarSize, niceLength,
    vec: { dot, sub, add, mul, cross, norm, unit }
  };
})();
