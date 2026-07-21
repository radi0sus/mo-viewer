"use strict";

/*
  Gaussian cube file parser.

  Design decision: 3Dmol's addVolumetricData() already parses the full
  cube grid natively when given format "cube" — including the header —
  so we do NOT hand-roll a NX*NY*NZ voxel-value parser ourselves. That
  would be a lot of surface area (and a lot of numbers) to get subtly
  wrong for no benefit. Instead this module only extracts what 3Dmol's
  volumetric parser does NOT expose back to us: the atom list, so we
  can build our own xyz-style Model and reuse the exact same
  render/click/legend pipeline as ModeViz (custom radii, custom colors,
  clickable atoms, bond detection with the tolerance slider).

  The raw file text is kept as-is and handed to viewer.js untouched for
  the volumetric pass.

  Cube format reference (atomic units, Bohr):
    line 1-2: comments
    line 3:   NATOMS  ORIGIN_X ORIGIN_Y ORIGIN_Z
              (NATOMS < 0 => this is a multi-orbital cube; an extra
              line listing the MO indices follows the atom block,
              before the volumetric data starts)
    line 4-6: NVOXELS_i  AXIS_i_X AXIS_i_Y AXIS_i_Z   (i = 1..3)
    next |NATOMS| lines: ATOMIC_NUMBER  CHARGE  X  Y  Z
    (optional MO-index line if NATOMS was negative)
    remainder: volumetric data, whitespace/newline separated floats

  Known limitation (v1): multi-orbital cube files (NATOMS < 0, several
  MOs packed into one file) are detected and flagged, but only the
  single-value-per-voxel case is actually rendered. Most ORCA/Gaussian
  cubegen exports are one MO per file, which is the common case this
  targets first.
*/
window.MOVIEWER_CUBE = (() => {
  const BOHR_TO_ANGSTROM = 0.529177210903;

  // Minimal atomic-number -> symbol table, covers H through Cf (98),
  // matching the span of Elements.covRadii in chem.js.
  const PERIODIC_TABLE = [
    null, "H", "He", "Li", "Be", "B", "C", "N", "O", "F", "Ne",
    "Na", "Mg", "Al", "Si", "P", "S", "Cl", "Ar", "K", "Ca",
    "Sc", "Ti", "V", "Cr", "Mn", "Fe", "Co", "Ni", "Cu", "Zn",
    "Ga", "Ge", "As", "Se", "Br", "Kr", "Rb", "Sr", "Y", "Zr",
    "Nb", "Mo", "Tc", "Ru", "Rh", "Pd", "Ag", "Cd", "In", "Sn",
    "Sb", "Te", "I", "Xe", "Cs", "Ba", "La", "Ce", "Pr", "Nd",
    "Pm", "Sm", "Eu", "Gd", "Tb", "Dy", "Ho", "Er", "Tm", "Yb",
    "Lu", "Hf", "Ta", "W", "Re", "Os", "Ir", "Pt", "Au", "Hg",
    "Tl", "Pb", "Bi", "Po", "At", "Rn", "Fr", "Ra", "Ac", "Th",
    "Pa", "U", "Np", "Pu", "Am", "Cm", "Bk", "Cf"
  ];

  function elementSymbol(atomicNumber) {
    const z = Math.round(atomicNumber);
    return PERIODIC_TABLE[z] || `X${z}`;
  }

  class CubeParseError extends Error {}

  /*
    Returns:
      {
        atoms: [{ index, element, x, y, z }],   // x/y/z in Angstrom
        isMultiOrbital: boolean,
        gridInfo: { voxelCounts: [nx, ny, nz], voxelVectors: [...] },
        raw: <original file text, unmodified>
      }
  */
  function parse(text) {
    if (!text || typeof text !== "string") {
      throw new CubeParseError("Empty or invalid file content.");
    }

    const lines = text.split(/\r\n|\r|\n/);
    if (lines.length < 6) {
      throw new CubeParseError(
        "File is too short to be a valid cube file (expected at least a 2-line header, atom-count line, and 3 grid-axis lines)."
      );
    }

    // Line 3 (index 2): NATOMS ORIGIN_X ORIGIN_Y ORIGIN_Z
    const headerLine = splitNumbers(lines[2]);
    if (headerLine.length < 4) {
      throw new CubeParseError(
        `Line 3 should list atom count and origin (4 numbers), found: "${lines[2].trim()}"`
      );
    }
    const rawNatoms = headerLine[0];
    const isMultiOrbital = rawNatoms < 0;
    const natoms = Math.abs(Math.round(rawNatoms));

    // Lines 4-6 (index 3-5): NVOXELS axis_x axis_y axis_z, one per axis
    const voxelCounts = [];
    const voxelVectors = [];
    for (let i = 0; i < 3; i++) {
      const parts = splitNumbers(lines[3 + i]);
      if (parts.length < 4) {
        throw new CubeParseError(`Malformed grid-axis line ${4 + i}: "${lines[3 + i].trim()}"`);
      }
      voxelCounts.push(Math.round(parts[0]));
      voxelVectors.push(parts.slice(1, 4));
    }

    // Atom block starts at line index 6, one line per atom:
    // ATOMIC_NUMBER  CHARGE  X  Y  Z  (Bohr)
    const atomStart = 6;
    if (lines.length < atomStart + natoms) {
      throw new CubeParseError(
        `Header declares ${natoms} atoms but the file doesn't have enough lines for them.`
      );
    }

    const atoms = [];
    for (let i = 0; i < natoms; i++) {
      const parts = splitNumbers(lines[atomStart + i]);
      if (parts.length < 5) {
        throw new CubeParseError(`Malformed atom line ${atomStart + i + 1}: "${lines[atomStart + i].trim()}"`);
      }
      const [atomicNumber, , xB, yB, zB] = parts;
      atoms.push({
        index: i,
        element: elementSymbol(atomicNumber),
        x: xB * BOHR_TO_ANGSTROM,
        y: yB * BOHR_TO_ANGSTROM,
        z: zB * BOHR_TO_ANGSTROM
      });
    }

    return {
      atoms,
      isMultiOrbital,
      gridInfo: { voxelCounts, voxelVectors },
      raw: text
    };
  }

  function splitNumbers(line) {
    return line
      .trim()
      .split(/\s+/)
      .filter((s) => s.length > 0)
      .map(Number);
  }

  return { parse, CubeParseError, elementSymbol };
})();
