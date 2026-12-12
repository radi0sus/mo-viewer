"use strict";

/*
  Arithmetic on cube grids ("Math…" dialog, "Flip sign").

    readGrid(raw)              → voxel values + grid header (Bohr) + dV
    stats(grid)                → Σv·dV, Σv²·dV, … and a guess whether the
                                 cube holds a density (≥ 0) or an orbital
    compareGrids(gA, gB)       → "same" | "different" (resample needed)
    resample(gSrc, gDst)       → gSrc's values on gDst's grid points
                                 (interpolating cubic B-spline, the same C2
                                 spline the slice map uses; 0 outside)
    compute(op, gA, gB, a, b)  → Float64Array on A's grid
                                   "lin":  a·A + b·B   (B may be null → a·A)
                                   "mul":  A·B
                                   "sq":   A²
    overlap(gA, valsB)         → ∫A·B dV on A's grid
    writeCube(rawA, values, …) → cube text: A's header and atoms, new values
    flipSign(raw)              → same file with every voxel value negated
                                 (text-level, exact, undone by flipping again)

  Values are in atomic units as in the file (orbitals in bohr^-3/2,
  densities in bohr^-3), so integrals use the voxel volume in bohr³.
*/
window.MOVIEWER_CUBEMATH = (() => {
  const Cube = window.MOVIEWER_CUBE;
  const SS = window.MOVIEWER_SUPERSAMPLE;

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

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

  function readGrid(raw) {
    const g = Cube.parseGridValues(raw);
    const [a, b, c] = g.vectors.map((v) => v.map(Number));
    g.origin = g.origin.map(Number);
    g.vectors = [a, b, c];
    g.dV = Math.abs(dot(a, cross(b, c))); // bohr³
    return g;
  }

  // Integrals and a guess of what the cube holds. A density has (almost)
  // no negative values; tiny negative noise from the program is allowed.
  function stats(g, values = g.values) {
    let sum = 0, sum2 = 0, pos = 0, neg = 0, min = Infinity, max = -Infinity;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      sum += v;
      sum2 += v * v;
      if (v > 0) pos += v; else neg -= v;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const dV = g.dV;
    return {
      int: sum * dV,        // ∫v dV
      int2: sum2 * dV,      // ∫v² dV
      min, max,
      density: pos > 0 && neg <= 1e-4 * pos
    };
  }

  // Same grid = same point counts, origin and spacing vectors (to 1e-4
  // bohr, i.e. well below any print precision used by ORCA / Gaussian).
  function compareGrids(gA, gB) {
    const close = (x, y) => Math.abs(x - y) <= 1e-4 * Math.max(1, Math.abs(x), Math.abs(y));
    for (let i = 0; i < 3; i++) {
      if (gA.counts[i] !== gB.counts[i]) return "different";
      if (!close(gA.origin[i], gB.origin[i])) return "different";
      for (let k = 0; k < 3; k++) if (!close(gA.vectors[i][k], gB.vectors[i][k])) return "different";
    }
    return "same";
  }

  // gSrc's field at every grid point of gDst. Outside gSrc's box the
  // orbital is taken as 0 (cube boxes are chosen so it has decayed there).
  function resample(gSrc, gDst) {
    const [nx, ny, nz] = gSrc.counts;
    const coef = SS.prefilterBox(Float64Array.from(gSrc.values), nx, ny, nz);
    const [a, b, c] = gSrc.vectors;
    const Ainv = inv3([[a[0], b[0], c[0]], [a[1], b[1], c[1]], [a[2], b[2], c[2]]]);
    const mv = (v) => [dot(Ainv[0], v), dot(Ainv[1], v), dot(Ainv[2], v)];
    const O = gSrc.origin;
    const [da, db, dc] = gDst.vectors;
    const F0 = mv([gDst.origin[0] - O[0], gDst.origin[1] - O[1], gDst.origin[2] - O[2]]);
    const FA = mv(da), FB = mv(db), FC = mv(dc);

    const [mx, my, mz] = gDst.counts;
    const out = new Float64Array(mx * my * mz);
    const mirror = SS.mirrorIdx;
    const syz = ny * nz;
    const wx = new Float64Array(4), wy = new Float64Array(4), wz = new Float64Array(4);
    const ix = new Int32Array(4), iy = new Int32Array(4), iz = new Int32Array(4);
    const eps = 1e-6;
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

    let o = 0;
    for (let i = 0; i < mx; i++) {
      for (let j = 0; j < my; j++) {
        for (let k = 0; k < mz; k++, o++) {
          const fx = F0[0] + i * FA[0] + j * FB[0] + k * FC[0];
          const fy = F0[1] + i * FA[1] + j * FB[1] + k * FC[1];
          const fz = F0[2] + i * FA[2] + j * FB[2] + k * FC[2];
          if (fx < -eps || fy < -eps || fz < -eps || fx > nx - 1 + eps || fy > ny - 1 + eps || fz > nz - 1 + eps) continue;
          const x0 = Math.min(Math.max(Math.floor(fx), 0), nx - 1);
          const y0 = Math.min(Math.max(Math.floor(fy), 0), ny - 1);
          const z0 = Math.min(Math.max(Math.floor(fz), 0), nz - 1);
          weights(fx - x0, wx); weights(fy - y0, wy); weights(fz - z0, wz);
          indices(x0, nx, ix, syz); indices(y0, ny, iy, nz); indices(z0, nz, iz, 1);
          let sum = 0;
          for (let p = 0; p < 4; p++) {
            let sp = 0;
            for (let q = 0; q < 4; q++) {
              const base = ix[p] + iy[q];
              sp += wy[q] * (wz[0] * coef[base + iz[0]] + wz[1] * coef[base + iz[1]] + wz[2] * coef[base + iz[2]] + wz[3] * coef[base + iz[3]]);
            }
            sum += wx[p] * sp;
          }
          out[o] = sum;
        }
      }
    }
    return out;
  }

  // B's values on A's grid (resampled only when the grids differ).
  function valuesOnGrid(gA, gB) {
    return compareGrids(gA, gB) === "same" ? gB.values : resample(gB, gA);
  }

  function compute(op, gA, valsB, a = 1, b = 1) {
    const A = gA.values;
    const out = new Float64Array(A.length);
    if (op === "sq") {
      for (let i = 0; i < A.length; i++) out[i] = A[i] * A[i];
    } else if (op === "mul") {
      for (let i = 0; i < A.length; i++) out[i] = A[i] * valsB[i];
    } else if (valsB) {
      for (let i = 0; i < A.length; i++) out[i] = a * A[i] + b * valsB[i];
    } else {
      for (let i = 0; i < A.length; i++) out[i] = a * A[i];
    }
    return out;
  }

  function overlap(gA, valsB) {
    const A = gA.values;
    let s = 0;
    for (let i = 0; i < A.length; i++) s += A[i] * valsB[i];
    return s * gA.dV;
  }

  // ---------- writing ----------
  // Gaussian/ORCA style: " -1.23456E-05", 6 values per line, a new line
  // after every z-run (as cubegen and orca_plot write it).
  function fmt(v) {
    if (!Number.isFinite(v) || Math.abs(v) < 1e-99) v = 0;
    const s = Math.abs(v).toExponential(5); // "1.23456e-5"
    const e = s.indexOf("e");
    const ex = parseInt(s.slice(e + 1), 10);
    const ea = Math.abs(ex);
    return (v < 0 ? " -" : "  ") + s.slice(0, e) + "E" + (ex < 0 ? "-" : "+") + (ea < 10 ? "0" : "") + ea;
  }

  function cleanComment(s) {
    return String(s || "").replace(/[\r\n]+/g, " ").slice(0, 200);
  }

  function writeCube(rawA, values, counts, comment1, comment2) {
    const lines = rawA.split(/\r\n|\r|\n/);
    const head = lines[2].trim().split(/\s+/);
    const natoms = Math.abs(Math.round(Number(head[0])));
    const out = [cleanComment(comment1), cleanComment(comment2)];
    // multi-orbital files (negative atom count): written as a single-value cube
    out.push(Number(head[0]) < 0 ? lines[2].replace(/-\s*(\d)/, " $1") : lines[2]);
    for (let i = 3; i < 6 + natoms; i++) out.push(lines[i]);

    const nz = counts[2];
    const rows = counts[0] * counts[1];
    let o = 0;
    let buf = "";
    for (let r = 0; r < rows; r++) {
      for (let k = 0; k < nz; k++, o++) {
        buf += fmt(values[o]);
        if (k % 6 === 5 || k === nz - 1) {
          out.push(buf);
          buf = "";
        }
      }
    }
    return out.join("\n") + "\n";
  }

  // Character offset where the voxel values start (after header, atom
  // lines and — for multi-orbital files — the MO-index line).
  function dataOffset(raw) {
    const re = /\r\n|\r|\n/g;
    let lineNo = 0, pos = 0, natoms = null, multi = false, stopAt = Infinity;
    let m;
    while ((m = re.exec(raw))) {
      const line = raw.slice(pos, m.index);
      lineNo++;
      pos = m.index + m[0].length;
      if (lineNo === 3) {
        const n = Number(line.trim().split(/\s+/)[0]);
        natoms = Math.abs(Math.round(n));
        multi = n < 0;
        stopAt = 6 + natoms + (multi ? 1 : 0);
      }
      if (lineNo >= stopAt) return pos;
    }
    throw new Error("Cube file is too short.");
  }

  // Negates every voxel value in the text itself: "-" is removed, "+" or
  // nothing becomes "-". Exponent signs (E-05) are not touched since they
  // don't start a token. Flipping twice gives back the original text.
  function flipSign(raw) {
    const start = dataOffset(raw);
    const data = raw.slice(start).replace(/(^|\s)([-+]?)(?=[0-9.])/g, (m, ws, sign) => ws + (sign === "-" ? "" : "-"));
    return raw.slice(0, start) + data;
  }

  return { readGrid, stats, compareGrids, resample, valuesOnGrid, compute, overlap, writeCube, flipSign, fmt };
})();
