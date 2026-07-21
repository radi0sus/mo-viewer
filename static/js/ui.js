"use strict";

/*
  DOM-building helpers that don't own any state themselves — app.js
  holds the state and passes callbacks in, this module just renders
  markup and reads values back out of it. Kept separate from app.js
  mainly because the per-element panel is rebuilt from scratch every
  time a new file loads (different element set), which is a distinct
  enough chunk of DOM wrangling to keep out of the main glue code.
*/
window.MOVIEWER_UI = (() => {
  // Isovalue slider: exposed to the user as a plain 0-100 integer
  // slider, but mapped onto a log scale internally. Orbital isosurfaces
  // are typically drawn around 0.01-0.05, density/ELF-style cubes can
  // need anywhere from 0.1 down to 0.0005 — a linear slider can't cover
  // that whole span with usable resolution at the small end, so we map
  // the slider position exponentially across [ISO_MIN, ISO_MAX].
  const ISO_MIN = 0.0005;
  const ISO_MAX = 1;
  const ISO_LOG_MIN = Math.log10(ISO_MIN);
  const ISO_LOG_MAX = Math.log10(ISO_MAX);

  function isoSliderToValue(sliderPos) {
    const t = sliderPos / 100;
    const logVal = ISO_LOG_MIN + t * (ISO_LOG_MAX - ISO_LOG_MIN);
    return Math.pow(10, logVal);
  }

  function isoValueToSlider(value) {
    const clamped = Math.min(Math.max(value, ISO_MIN), ISO_MAX);
    const t = (Math.log10(clamped) - ISO_LOG_MIN) / (ISO_LOG_MAX - ISO_LOG_MIN);
    return Math.round(t * 100);
  }

  function formatIso(value) {
    if (value >= 0.01) return value.toFixed(3);
    return value.toExponential(1);
  }

  /*
    Builds one row per distinct element in the loaded structure, with
    a radius slider and a color picker. Existing overrides (radiusMap /
    colorMap) seed the initial values; onChange(element, {radius, color})
    fires on every input so app.js can re-render immediately.
  */
  function buildElementPanel(containerEl, elements, defaults, overrides, onChange) {
    if (!elements.length) {
      containerEl.innerHTML = '<p class="no-file-hint">Load a file to adjust per-element radius, color, and visibility.</p>';
      return;
    }

    const priority = { H: 0, C: 1 };
    const sorted = [...elements].sort((a, b) => {
      const pa = priority[a] ?? 2;
      const pb = priority[b] ?? 2;
      if (pa !== pb) return pa - pb;
      return a.localeCompare(b);
    });

    containerEl.innerHTML = "";
    const list = document.createElement("div");
    list.className = "element-list";

    for (const el of sorted) {
      const defaultRadius = defaults.radius(el);
      const defaultColor = defaults.color(el);
      const currentRadius = overrides.radius.has(el) ? overrides.radius.get(el) : defaultRadius;
      const currentColor = overrides.color.has(el) ? overrides.color.get(el) : defaultColor;
      const isVisible = !overrides.hidden.has(el);

      const row = document.createElement("div");
      row.className = "element-row";
      row.innerHTML = `
        <label class="switch element-visibility"><input type="checkbox" class="el-visible" ${isVisible ? "checked" : ""} /><span class="switch-slider"></span></label>
        <span class="element-symbol">${el}</span>
        <input type="range" class="el-radius" min="0.1" max="1.2" step="0.01" value="${currentRadius}" />
        <span class="value-label el-radius-label">${currentRadius.toFixed(2)} Å</span>
        <input type="color" class="el-color" value="${currentColor}" />
      `;

      const visibleInput = row.querySelector(".el-visible");
      const radiusInput = row.querySelector(".el-radius");
      const radiusLabel = row.querySelector(".el-radius-label");
      const colorInput = row.querySelector(".el-color");

      visibleInput.addEventListener("change", () => {
        onChange(el, { radius: parseFloat(radiusInput.value), color: colorInput.value, visible: visibleInput.checked });
      });

      radiusInput.addEventListener("input", () => {
        const r = parseFloat(radiusInput.value);
        radiusLabel.textContent = `${r.toFixed(2)} Å`;
        onChange(el, { radius: r, color: colorInput.value, visible: visibleInput.checked });
      });

      colorInput.addEventListener("input", () => {
        onChange(el, { radius: parseFloat(radiusInput.value), color: colorInput.value, visible: visibleInput.checked });
      });

      list.appendChild(row);
    }

    containerEl.appendChild(list);
  }

  return { isoSliderToValue, isoValueToSlider, formatIso, buildElementPanel };
})();
