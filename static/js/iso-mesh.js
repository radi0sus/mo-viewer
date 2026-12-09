"use strict";

/*
  Isosurface mesh for the high-resolution volume (cube-supersample.js).

  Why not 3Dmol's own addIsosurface() for it: 3Dmol's isosurface works
  on a binary inside/outside voxel map and puts every vertex exactly
  halfway between two grid points (no interpolation by value), then
  rounds the resulting staircase with a fixed number of Laplacian
  smoothing passes. On the cube file's own grid those passes are
  enough. On the 4x finer high-res grid the same passes only reach a
  quarter of the distance, so the stair steps survive as faint terraces,
  rings and "valleys" on the surface.

  This module builds the surface properly instead:
    - marching tetrahedra (each grid cell split into 6 tetrahedra along
      its main diagonal — no lookup tables, no ambiguous cases),
    - vertices placed by LINEAR INTERPOLATION of the field along each
      edge (exactly where the field crosses the isovalue),
    - per-vertex normals from the GRADIENT of the field (central
      differences, interpolated along the edge) — so lighting follows
      the true smooth field, not the triangle facets,
    - shared vertices (each crossed grid edge yields one vertex).
  No smoothing pass is needed, and the shape isn't shrunk by one.

  build(volume, isoval) → { vertexArr, normalArr, faceArr } for
  viewer.addCustom(). volume = { origin, unit, size, data } as returned
  by buildHighResVolumeData() (orthogonal grid, Å, k fastest).
*/
window.MOVIEWER_ISOMESH = (() => {
  // Cell corners (di, dj, dk) and the 6 tetrahedra around diagonal 0–6.
  const CORNERS = [
    [0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
    [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]
  ];
  const TETS = [
    [0, 5, 1, 6], [0, 1, 2, 6], [0, 2, 3, 6],
    [0, 3, 7, 6], [0, 7, 4, 6], [0, 4, 5, 6]
  ];

  function build(volume, isoval) {
    const nx = volume.size.x, ny = volume.size.y, nz = volume.size.z;
    const data = volume.data;
    const ox = volume.origin.x, oy = volume.origin.y, oz = volume.origin.z;
    const ux = volume.unit.x, uy = volume.unit.y, uz = volume.unit.z;
    const N = nx * ny * nz;
    const sy = nz, sx = ny * nz; // index strides
    // "inside" = sign * (v - iso) > 0  (iso > 0: v above it; iso < 0: below)
    const sign = isoval >= 0 ? 1 : -1;

    const pos = [];   // flat x,y,z
    const nrm = [];   // flat nx,ny,nz
    const faces = [];
    const edgeVertex = new Map();

    const gradAt = (g, out) => {
      const k = g % nz, j = ((g - k) / nz) % ny, i = (g - k - j * nz) / sx;
      const gxp = i < nx - 1 ? data[g + sx] : data[g], gxm = i > 0 ? data[g - sx] : data[g];
      const gyp = j < ny - 1 ? data[g + sy] : data[g], gym = j > 0 ? data[g - sy] : data[g];
      const gzp = k < nz - 1 ? data[g + 1] : data[g], gzm = k > 0 ? data[g - 1] : data[g];
      out[0] = (gxp - gxm) / ((i > 0 && i < nx - 1 ? 2 : 1) * ux);
      out[1] = (gyp - gym) / ((j > 0 && j < ny - 1 ? 2 : 1) * uy);
      out[2] = (gzp - gzm) / ((k > 0 && k < nz - 1 ? 2 : 1) * uz);
      out[3] = i; out[4] = j; out[5] = k;
    };
    const ga = new Float64Array(6), gb = new Float64Array(6);

    // Vertex where the field crosses iso on grid edge a–b (global indices).
    function vertexOn(a, b) {
      const key = a < b ? a * N + b : b * N + a;
      const hit = edgeVertex.get(key);
      if (hit !== undefined) return hit;
      const va = data[a], vb = data[b];
      const t = va === vb ? 0.5 : (isoval - va) / (vb - va);
      gradAt(a, ga);
      gradAt(b, gb);
      pos.push(
        ox + (ga[3] + t * (gb[3] - ga[3])) * ux,
        oy + (ga[4] + t * (gb[4] - ga[4])) * uy,
        oz + (ga[5] + t * (gb[5] - ga[5])) * uz
      );
      // outward normal = -sign · ∇v
      let x = -sign * (ga[0] + t * (gb[0] - ga[0]));
      let y = -sign * (ga[1] + t * (gb[1] - ga[1]));
      let z = -sign * (ga[2] + t * (gb[2] - ga[2]));
      const len = Math.hypot(x, y, z) || 1;
      nrm.push(x / len, y / len, z / len);
      const id = pos.length / 3 - 1;
      edgeVertex.set(key, id);
      return id;
    }

    // Adds triangle a,b,c wound so its face normal agrees with the
    // (gradient) vertex normals.
    function tri(a, b, c) {
      if (a === b || b === c || a === c) return;
      const ax = pos[3 * a], ay = pos[3 * a + 1], az = pos[3 * a + 2];
      const e1x = pos[3 * b] - ax, e1y = pos[3 * b + 1] - ay, e1z = pos[3 * b + 2] - az;
      const e2x = pos[3 * c] - ax, e2y = pos[3 * c + 1] - ay, e2z = pos[3 * c + 2] - az;
      const fx = e1y * e2z - e1z * e2y, fy = e1z * e2x - e1x * e2z, fz = e1x * e2y - e1y * e2x;
      const mx = nrm[3 * a] + nrm[3 * b] + nrm[3 * c];
      const my = nrm[3 * a + 1] + nrm[3 * b + 1] + nrm[3 * c + 1];
      const mz = nrm[3 * a + 2] + nrm[3 * b + 2] + nrm[3 * c + 2];
      if (fx * mx + fy * my + fz * mz >= 0) faces.push(a, b, c);
      else faces.push(a, c, b);
    }

    // Quad between the pair (x, y) on one side and (u, w) on the other.
    function quad(x, y, u, w) {
      const a = vertexOn(x, u);
      const b = vertexOn(x, w);
      const c = vertexOn(y, w);
      const d = vertexOn(y, u);
      tri(a, b, c);
      tri(a, c, d);
    }

    const cornerIdx = new Int32Array(8);
    const inside = new Uint8Array(8);
    const OFF = new Int32Array(CORNERS.map((d) => d[0] * sx + d[1] * sy + d[2]));

    // inside/outside for every grid point, once (instead of 8 lookups
    // + comparisons per cell)
    const inMap = new Uint8Array(N);
    for (let g = 0; g < N; g++) inMap[g] = sign * (data[g] - isoval) > 0 ? 1 : 0;

    for (let i = 0; i < nx - 1; i++) {
      for (let j = 0; j < ny - 1; j++) {
        const base = i * sx + j * sy;
        for (let k = 0; k < nz - 1; k++) {
          const g0 = base + k;
          // quick reject: all 8 corners on the same side
          const count =
            inMap[g0] + inMap[g0 + OFF[1]] + inMap[g0 + OFF[2]] + inMap[g0 + OFF[3]] +
            inMap[g0 + OFF[4]] + inMap[g0 + OFF[5]] + inMap[g0 + OFF[6]] + inMap[g0 + OFF[7]];
          if (count === 0 || count === 8) continue;
          for (let c = 0; c < 8; c++) {
            const g = g0 + OFF[c];
            cornerIdx[c] = g;
            inside[c] = inMap[g];
          }

          for (let t = 0; t < 6; t++) {
            const T = TETS[t];
            const a0 = T[0], a1 = T[1], a2 = T[2], a3 = T[3];
            const mask = inside[a0] | (inside[a1] << 1) | (inside[a2] << 2) | (inside[a3] << 3);
            if (mask === 0 || mask === 15) continue;
            const p0 = cornerIdx[a0], p1 = cornerIdx[a1], p2 = cornerIdx[a2], p3 = cornerIdx[a3];

            switch (mask) {
              // one corner differs from the other three → one triangle
              case 1: case 14: tri(vertexOn(p0, p1), vertexOn(p0, p2), vertexOn(p0, p3)); break;
              case 2: case 13: tri(vertexOn(p1, p0), vertexOn(p1, p2), vertexOn(p1, p3)); break;
              case 4: case 11: tri(vertexOn(p2, p0), vertexOn(p2, p1), vertexOn(p2, p3)); break;
              case 8: case 7:  tri(vertexOn(p3, p0), vertexOn(p3, p1), vertexOn(p3, p2)); break;
              // two in, two out → quad (in: x,y; out: u,w)
              case 3: case 12: quad(p0, p1, p2, p3); break;
              case 5: case 10: quad(p0, p2, p1, p3); break;
              case 6: case 9:  quad(p1, p2, p0, p3); break;
            }
          }
        }
      }
    }

    const nv = pos.length / 3;
    const vertexArr = new Array(nv);
    const normalArr = new Array(nv);
    for (let v = 0; v < nv; v++) {
      vertexArr[v] = { x: pos[3 * v], y: pos[3 * v + 1], z: pos[3 * v + 2] };
      normalArr[v] = { x: nrm[3 * v], y: nrm[3 * v + 1], z: nrm[3 * v + 2] };
    }
    return { vertexArr, normalArr, faceArr: faces };
  }

  return { build };
})();
