"use strict";

/*
  Element color/radius table and bond detection, ported from
  advanced_xyz2tab (Parser.covRadii / Parser.elementColors / Chem.findBonds).
  Kept as a separate global (Elements) to avoid clashing with the
  ORCA/Gaussian parser module.
*/
window.MOVIEWER_ELEMENTS = (() => {
  // Max covalent radii (Å) from Alvarez, SHELX and Jmol tables. Using the
  // "max" variant (rather than a single mean value) deliberately biases
  // toward longer, borderline contacts still being recognized as bonds —
  // e.g. dative/coordination bonds to transition metals (Cu-N(nitrile) at
  // ~2.33 Å) are real bonds chemically, even though they're longer than a
  // typical covalent single bond.
  const covRadii = {
    H: 0.32, D: 0.32, He: 1.50, Li: 1.52, Be: 1.11, B: 0.84, C: 0.77,
    N: 0.71, O: 0.68, F: 0.64, Ne: 1.50, Na: 1.86, Mg: 1.60,
    Al: 1.35, Si: 1.20, P: 1.10, S: 1.05, Cl: 1.02, Ar: 1.57,
    K: 2.27, Ca: 1.97, Sc: 1.70, Ti: 1.60, V: 1.53, Cr: 1.39,
    Mn: 1.61, Fe: 1.52, Co: 1.50, Ni: 1.50, Cu: 1.52, Zn: 1.45,
    Ga: 1.26, Ge: 1.22, As: 1.21, Se: 1.22, Br: 1.21, Kr: 1.91,
    Rb: 2.48, Sr: 2.15, Y: 1.90, Zr: 1.75, Nb: 1.64, Mo: 1.54,
    Tc: 1.47, Ru: 1.46, Rh: 1.45, Pd: 1.50, Ag: 1.59, Cd: 1.69,
    In: 1.63, Sn: 1.46, Sb: 1.46, Te: 1.47, I: 1.40, Xe: 1.98,
    Cs: 2.65, Ba: 2.17, La: 2.07, Ce: 2.04, Pr: 2.03, Nd: 2.01,
    Pm: 1.99, Sm: 1.98, Eu: 2.00, Gd: 1.96, Tb: 1.94, Dy: 1.92,
    Ho: 1.92, Er: 1.89, Tm: 1.90, Yb: 1.94, Lu: 1.87, Hf: 1.75,
    Ta: 1.70, W: 1.62, Re: 1.51, Os: 1.44, Ir: 1.41, Pt: 1.50,
    Au: 1.50, Hg: 1.70, Tl: 1.64, Pb: 1.60, Bi: 1.60, Po: 1.68,
    At: 1.70, Rn: 2.40, Fr: 2.80, Ra: 2.21, Ac: 2.15, Th: 2.06,
    Pa: 2.00, U: 1.96, Np: 1.90, Pu: 1.87, Am: 1.80, Cm: 1.80,
    Bk: 1.80, Cf: 1.80
  };

  const elementColors = {
    H: "#ffffff", C: "#c0c0c0", N: "#0000ff", O: "#00ff00", F: "#90e050",
    Cl: "#1ff01f", Br: "#a62929", I: "#940094", S: "#ffff30", P: "#ff8000",
    Fe: "#e06633", Cu: "#c88033", Zn: "#7d80b0", Co: "#f090a0", Ni: "#50d050",
    Mn: "#9c7ac7", Cr: "#8a99c7", Ti: "#bfc2c7", Ca: "#3dff00", Na: "#ab5cf2",
    Mg: "#8aff00", Al: "#bfa6a6", Si: "#f0c8a0", default: "#ff69b4"
  };

  // Standard CPK colors are tuned for a light/white viewer background.
  // A few of them (carbon above all — it's usually the most common
  // element on screen) are dark grays that nearly disappear against the
  // dark --viewer-bg (#232b33). Only the offenders get a lighter
  // dark-mode variant; everything else keeps its normal CPK color since
  // it already reads fine on a dark background.
  const elementColorsDark = {
    C: "#9a9a9a"
  };

  function prefersDarkMode() {
    return (
      typeof window !== "undefined" &&
      window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
    );
  }

  function getCovRadius(element) {
    return covRadii[element] || 1.5;
  }

  // Single source of truth for the default sphere radius shown both in
  // the initial render (viewer.js, when no per-element override exists
  // yet) and as the slider's starting value (app.js/ui.js). These used
  // to be two separate formulas (0.35x uncapped vs. 0.4x clamped) that
  // drifted apart — e.g. for H the render used ~0.112 Å while the
  // slider showed 0.20 Å — so toggling an element (which writes the
  // slider's currently-displayed value back into the override map)
  // visibly changed its size. Keep this as the only place the scaling
  // factor/clamp range is defined.
  function getDefaultSphereRadius(element) {
    const scaled = getCovRadius(element) * 0.4;
    return Math.min(Math.max(scaled, 0.2), 0.9);
  }

  function getColor(element) {
    if (prefersDarkMode() && elementColorsDark[element]) {
      return elementColorsDark[element];
    }
    return elementColors[element] || elementColors.default;
  }

  function distance(a, b) {
    const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z;
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  // tolerancePct e.g. 8 => 8%
  function findBonds(atoms, tolerancePct = 8) {
    const tol = 1 + tolerancePct / 100;
    const bonds = [];

    for (let i = 0; i < atoms.length; i++) {
      for (let j = i + 1; j < atoms.length; j++) {
        const ri = getCovRadius(atoms[i].element);
        const rj = getCovRadius(atoms[j].element);
        const maxDist = (ri + rj) * tol;
        const dist = distance(atoms[i], atoms[j]);

        if (dist <= maxDist) {
          bonds.push({ i: atoms[i].index, j: atoms[j].index, dist });
        }
      }
    }

    return bonds;
  }

  return { getCovRadius, getDefaultSphereRadius, getColor, findBonds, distance };
})();
