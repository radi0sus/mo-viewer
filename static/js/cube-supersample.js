"use strict";

/*
  Optional "high-resolution isosurface" feature.

  Problem it solves: a cube file can have a perfectly fine overall grid
  (e.g. 120^3) while the region that actually crosses a given isovalue
  near a steep feature (a metal center's spin density, say) spans only
  a handful of voxels. Marching cubes can only be as smooth as the
  local voxel density of the surface, so that region renders as a
  faceted "pillow" no matter how fine the grid is everywhere else.
  Laplacian smoothing (see viewer.js's `smoothness` option) can round
  the vertices that exist, but can't add geometry that was never there.

  What this module does about it, and why it's cheap enough to use:
    1. Parse the raw voxel grid once (cube-import.js:parseGridValues).
    2. Find the bounding box of "non-negligible" voxels only (relative
       to the field's own peak magnitude) instead of supersampling the
       whole cube — cube files are usually padded with empty space
       around the molecule, so this alone is often a big cut.
    3. Trilinearly interpolate just that trimmed box onto a finer grid.
    4. Hand the result to 3Dmol as a plain volume-data object via
       viewer.addIsosurface(volumeObj, style) — SKIPPING
       addVolumetricData()'s cube-text parser entirely. Round-tripping
       through a reformatted cube-text string was the actual bottleneck
       in testing (the string formatting cost more than the math), not
       the interpolation itself.

  Cost model: this runs once, when the user turns "High-resolution
  isosurface" on (and is cached from then on for that file) — never on
  every isovalue-slider tick. See app.js.
*/
window.MOVIEWER_SUPERSAMPLE = (() => {
  const Cube = window.MOVIEWER_CUBE;
  const BOHR = Cube.BOHR_TO_ANGSTROM;

  /*
    Interpolating cubic B-spline (Unser / Thévenaz).

    History: plain trilinear interpolation kinks in SLOPE at every
    original grid plane ("wrinkled apple"). Catmull-Rom fixed the slope,
    but its CURVATURE still jumps at every grid plane — and the lighting
    of a smooth surface is very sensitive to curvature, so faint
    "valleys" in the rhythm of the original grid stayed visible.

    A cubic B-spline is C2 — value, slope AND curvature are continuous —
    so the surface carries no trace of the original grid. On its own a
    B-spline would smooth the data (it doesn't pass through the grid
    values); prefiltering the values into B-spline coefficients first
    makes it interpolating again: the field still matches the cube file
    exactly at every grid point, so the surface doesn't shrink or soften.

    Prefilter: one causal + one anti-causal recursive pass per line
    (pole z = √3 − 2), mirror boundary conditions; evaluation: the four
    cubic B-spline weights below. Both are O(n), separable per axis.
  */
  const BSPLINE_POLE = Math.sqrt(3) - 2; // ≈ -0.2679
  const BSPLINE_GAIN = 6;               // (1 - z)(1 - 1/z)

  // In-place prefilter of one line: arr[off + i*stride], i = 0 … n-1.
  function prefilterLine(arr, off, stride, n) {
    if (n < 2) return;
    const z = BSPLINE_POLE;
    for (let i = 0; i < n; i++) arr[off + i * stride] *= BSPLINE_GAIN;

    // causal initialisation (mirror boundary, truncated sum)
    const horizon = Math.min(n, 30); // |z|^30 ≈ 1e-17
    let sum = arr[off];
    let zk = z;
    for (let i = 1; i < horizon; i++) {
      sum += zk * arr[off + i * stride];
      zk *= z;
    }
    arr[off] = sum;
    for (let i = 1; i < n; i++) arr[off + i * stride] += z * arr[off + (i - 1) * stride];

    // anti-causal initialisation + pass
    const last = off + (n - 1) * stride;
    arr[last] = (z / (z * z - 1)) * (arr[last] + z * arr[last - stride]);
    for (let i = n - 2; i >= 0; i--) {
      const o = off + i * stride;
      arr[o] = z * (arr[o + stride] - arr[o]);
    }
  }

  // Coefficients along all three axes of a [nx][ny][nz] box (k fastest).
  function prefilterBox(vals, nx, ny, nz) {
    for (let i = 0; i < nx; i++) for (let j = 0; j < ny; j++) prefilterLine(vals, (i * ny + j) * nz, 1, nz);
    for (let i = 0; i < nx; i++) for (let k = 0; k < nz; k++) prefilterLine(vals, i * ny * nz + k, nz, ny);
    for (let j = 0; j < ny; j++) for (let k = 0; k < nz; k++) prefilterLine(vals, j * nz + k, ny * nz, nx);
    return vals;
  }

  // Cubic B-spline evaluation from four neighbouring coefficients,
  // t in [0,1] between c1 and c2.
  function bspline1D(c0, c1, c2, c3, t) {
    const t2 = t * t, t3 = t2 * t, u = 1 - t;
    return (
      u * u * u * c0 +
      (3 * t3 - 6 * t2 + 4) * c1 +
      (-3 * t3 + 3 * t2 + 3 * t + 1) * c2 +
      t3 * c3
    ) / 6;
  }

  // Mirror index (matches the prefilter's boundary condition).
  function mirrorIdx(i, n) {
    if (n === 1) return 0;
    const period = 2 * (n - 1);
    i = ((i % period) + period) % period;
    return i < n ? i : period - i;
  }

  /*
    Separable 3D Gaussian blur, applied to the trimmed box BEFORE
    upsampling. This is the actual denoising step: no interpolation
    scheme (linear, cubic, spline, whatever) can remove noise that's
    already baked into the original voxel values, since interpolation
    by definition passes exactly through the given data points. A
    Gaussian blur is a genuine low-pass filter — it trades a little
    fidelity to the raw numbers for suppressing the kind of small-scale
    numerical noise a DFT integration grid tends to leave in (spin
    density especially, since it's a difference of two nearly-equal
    densities that amplifies relative noise). sigma is in units of
    original grid cells; sigma <= 0 skips this step entirely.
  */
  function gaussianKernel1D(sigma) {
    const radius = Math.max(1, Math.ceil(sigma * 3));
    const weights = new Float64Array(2 * radius + 1);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
      const w = Math.exp(-(i * i) / (2 * sigma * sigma));
      weights[i + radius] = w;
      sum += w;
    }
    for (let i = 0; i < weights.length; i++) weights[i] /= sum;
    return { weights, radius };
  }

  function smoothBox(boxVals, bnx, bny, bnz, sigma) {
    if (!(sigma > 0)) return boxVals;
    const { weights, radius } = gaussianKernel1D(sigma);

    function clampIdx(v, n) { return v < 0 ? 0 : v > n - 1 ? n - 1 : v; }

    // Pass along k (fastest axis)
    let tmp = new Float64Array(boxVals.length);
    for (let i = 0; i < bnx; i++) {
      for (let j = 0; j < bny; j++) {
        const base = (i * bny + j) * bnz;
        for (let k = 0; k < bnz; k++) {
          let acc = 0;
          for (let d = -radius; d <= radius; d++) {
            acc += boxVals[base + clampIdx(k + d, bnz)] * weights[d + radius];
          }
          tmp[base + k] = acc;
        }
      }
    }

    // Pass along j
    let tmp2 = new Float64Array(boxVals.length);
    for (let i = 0; i < bnx; i++) {
      for (let k = 0; k < bnz; k++) {
        for (let j = 0; j < bny; j++) {
          let acc = 0;
          for (let d = -radius; d <= radius; d++) {
            const cj = clampIdx(j + d, bny);
            acc += tmp[(i * bny + cj) * bnz + k] * weights[d + radius];
          }
          tmp2[(i * bny + j) * bnz + k] = acc;
        }
      }
    }

    // Pass along i
    const out = new Float64Array(boxVals.length);
    for (let j = 0; j < bny; j++) {
      for (let k = 0; k < bnz; k++) {
        for (let i = 0; i < bnx; i++) {
          let acc = 0;
          for (let d = -radius; d <= radius; d++) {
            const ci = clampIdx(i + d, bnx);
            acc += tmp2[(ci * bny + j) * bnz + k] * weights[d + radius];
          }
          out[(i * bny + j) * bnz + k] = acc;
        }
      }
    }

    return out;
  }

  /*
    options:
      factor        - supersampling factor per axis (2 or 3 recommended;
                      cost grows roughly with factor^3)
      marginCells   - extra original-grid cells kept around the trimmed
                      box, so the finer grid has clean interpolation
                      margin and isn't visibly clipped
      relThreshold  - voxels with |value| below relThreshold * max|value|
                      are treated as "empty" for the purpose of finding
                      the trim box (not for rendering — the actual
                      isovalue the user picks is applied later, as
                      always, in viewer.js)
      smoothSigma   - Gaussian denoise strength in original-grid-cell
                      units, applied BEFORE upsampling (0 = off, the
                      raw values are interpolated as-is). This is what
                      actually removes "wrinkled apple" noise; the
                      spline step alone only avoids ADDING new
                      creases at cell boundaries, it can't remove noise
                      already present in the data.

    Returns a plain object shaped like 3Dmol's VolumeData
    ({ origin: {x,y,z}, size: {x,y,z}, unit: {x,y,z}, matrix: null,
    data: Float32Array }), already in Angstrom, ready to pass straight
    into viewer.addIsosurface(). Only handles orthogonal (axis-aligned)
    cube grids — the vast majority of ORCA/Gaussian cubegen output —
    matching the same limitation cube-import.js already documents.

    Pipeline: trim -> optional Gaussian denoise (smoothSigma) -> B-spline
    prefilter -> three separable 1D cubic B-spline passes (z, then y,
    then x) to reach the finer grid with no trace of the original grid
    (C2-continuous, still exact at the original grid points).
  */
  function buildHighResVolumeData(rawCubeText, options = {}) {
    const { factor = 2, marginCells = 2, relThreshold = 0.002, smoothSigma = 0.35 } = options;

    const grid = Cube.parseGridValues(rawCubeText);
    const { origin, counts, vectors, values } = grid;
    const [nx, ny, nz] = counts;

    // Orthogonal-grid check, same assumption cube-import.js makes.
    const [ax, ay, az] = vectors[0].map(Number);
    const [bx, by, bz] = vectors[1].map(Number);
    const [cx, cy, cz] = vectors[2].map(Number);
    const isOrthogonal = ay === 0 && az === 0 && bx === 0 && bz === 0 && cx === 0 && cy === 0;
    if (!isOrthogonal) {
      throw new Error("High-resolution isosurface currently only supports orthogonal (axis-aligned) cube grids.");
    }

    // 1. bounding box of non-negligible voxels
    let maxAbs = 0;
    for (let i = 0; i < values.length; i++) {
      const a = Math.abs(values[i]);
      if (a > maxAbs) maxAbs = a;
    }
    const eps = Math.max(1e-8, relThreshold * maxAbs);

    let iMin = nx, iMax = -1, jMin = ny, jMax = -1, kMin = nz, kMax = -1;
    let idx = 0;
    for (let i = 0; i < nx; i++) {
      for (let j = 0; j < ny; j++) {
        for (let k = 0; k < nz; k++, idx++) {
          if (Math.abs(values[idx]) > eps) {
            if (i < iMin) iMin = i;
            if (i > iMax) iMax = i;
            if (j < jMin) jMin = j;
            if (j > jMax) jMax = j;
            if (k < kMin) kMin = k;
            if (k > kMax) kMax = k;
          }
        }
      }
    }

    // Field is uniformly ~zero (shouldn't normally happen) — nothing
    // sensible to supersample, so signal the caller to fall back.
    if (iMax < 0) return null;

    iMin = Math.max(0, iMin - marginCells);
    jMin = Math.max(0, jMin - marginCells);
    kMin = Math.max(0, kMin - marginCells);
    iMax = Math.min(nx - 1, iMax + marginCells);
    jMax = Math.min(ny - 1, jMax + marginCells);
    kMax = Math.min(nz - 1, kMax + marginCells);

    const bnx = iMax - iMin + 1;
    const bny = jMax - jMin + 1;
    const bnz = kMax - kMin + 1;

    // Extract the trimmed box into its own local-indexed array so the
    // (optional) Gaussian pass and the B-spline passes both work
    // against a compact, contiguous buffer instead of re-deriving
    // global indices + clamping on every read.
    let boxVals = new Float64Array(bnx * bny * bnz);
    {
      let o = 0;
      for (let bi = 0; bi < bnx; bi++) {
        const i = iMin + bi;
        for (let bj = 0; bj < bny; bj++) {
          const j = jMin + bj;
          for (let bk = 0; bk < bnz; bk++, o++) {
            boxVals[o] = values[(i * ny + j) * nz + (kMin + bk)];
          }
        }
      }
    }

    boxVals = smoothBox(boxVals, bnx, bny, bnz, smoothSigma);

    // Grid values -> B-spline coefficients (see prefilterLine).
    boxVals = prefilterBox(boxVals, bnx, bny, bnz);

    function boxAt(bi, bj, bk) {
      return boxVals[(mirrorIdx(bi, bnx) * bny + mirrorIdx(bj, bny)) * bnz + mirrorIdx(bk, bnz)];
    }

    const fnx = (bnx - 1) * factor + 1;
    const fny = (bny - 1) * factor + 1;
    const fnz = (bnz - 1) * factor + 1;

    // Pass 1: upsample along z (fastest axis) only, at the original
    // (local) i, j resolution -> temp1[bnx][bny][fnz]
    const temp1 = new Float64Array(bnx * bny * fnz);
    {
      let o = 0;
      for (let bi = 0; bi < bnx; bi++) {
        for (let bj = 0; bj < bny; bj++) {
          for (let fk = 0; fk < fnz; fk++, o++) {
            const gk = fk / factor;
            const k0 = Math.floor(gk);
            const t = gk - k0;
            temp1[o] = bspline1D(
              boxAt(bi, bj, k0 - 1), boxAt(bi, bj, k0), boxAt(bi, bj, k0 + 1), boxAt(bi, bj, k0 + 2), t
            );
          }
        }
      }
    }

    function temp1At(bi, bj, fk) {
      return temp1[(bi * bny + mirrorIdx(bj, bny)) * fnz + fk];
    }

    // Pass 2: upsample along y using temp1 -> temp2[bnx][fny][fnz]
    const temp2 = new Float64Array(bnx * fny * fnz);
    {
      let o = 0;
      for (let bi = 0; bi < bnx; bi++) {
        for (let fj = 0; fj < fny; fj++) {
          const gj = fj / factor;
          const bj0 = Math.floor(gj);
          const t = gj - bj0;
          for (let fk = 0; fk < fnz; fk++, o++) {
            temp2[o] = bspline1D(
              temp1At(bi, bj0 - 1, fk), temp1At(bi, bj0, fk), temp1At(bi, bj0 + 1, fk), temp1At(bi, bj0 + 2, fk), t
            );
          }
        }
      }
    }

    function temp2At(bi, fj, fk) {
      return temp2[(mirrorIdx(bi, bnx) * fny + fj) * fnz + fk];
    }

    // Pass 3: upsample along x using temp2 -> data[fnx][fny][fnz]
    const data = new Float32Array(fnx * fny * fnz);
    {
      let o = 0;
      for (let fi = 0; fi < fnx; fi++) {
        const gi = fi / factor;
        const bi0 = Math.floor(gi);
        const t = gi - bi0;
        for (let fj = 0; fj < fny; fj++) {
          for (let fk = 0; fk < fnz; fk++, o++) {
            data[o] = bspline1D(
              temp2At(bi0 - 1, fj, fk), temp2At(bi0, fj, fk), temp2At(bi0 + 1, fj, fk), temp2At(bi0 + 2, fj, fk), t
            );
          }
        }
      }
    }

    // 3. package as a 3Dmol VolumeData-shaped object, in Angstrom —
    // matching exactly what 3Dmol's own cube parser produces for an
    // orthogonal grid (origin/unit * BOHR_TO_ANGSTROM, matrix left
    // unset). See 3dmol.min.js's internal CUBE() parser for reference.
    const [ox, oy, oz] = origin.map(Number);
    return {
      origin: {
        x: (ox + iMin * ax + jMin * bx + kMin * cx) * BOHR,
        y: (oy + iMin * ay + jMin * by + kMin * cy) * BOHR,
        z: (oz + iMin * az + jMin * bz + kMin * cz) * BOHR
      },
      unit: {
        x: (ax / factor) * BOHR,
        y: (by / factor) * BOHR,
        z: (cz / factor) * BOHR
      },
      size: { x: fnx, y: fny, z: fnz },
      matrix: null,
      data
    };
  }

  // prefilterBox / mirrorIdx are also used by slice.js (2D contour maps),
  // which samples the same interpolating B-spline on an arbitrary plane.
  return { buildHighResVolumeData, prefilterBox, mirrorIdx };
})();
