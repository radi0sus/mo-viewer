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

  // Slider positions are snapped to 2 significant digits (0.06, 0.055,
  // 0.0012 …) so dragging yields "round" isovalues you can quote in a
  // caption. Exact values can still be typed into the number field.
  function isoSliderToValue(sliderPos) {
    const t = sliderPos / 100;
    const logVal = ISO_LOG_MIN + t * (ISO_LOG_MAX - ISO_LOG_MIN);
    return Number(Math.pow(10, logVal).toPrecision(2));
  }

  function isoValueToSlider(value) {
    const clamped = Math.min(Math.max(value, ISO_MIN), ISO_MAX);
    const t = (Math.log10(clamped) - ISO_LOG_MIN) / (ISO_LOG_MAX - ISO_LOG_MIN);
    return Math.round(t * 100);
  }

  function formatIso(value) {
    return String(Number(value.toPrecision(4)));
  }

  // Accepts "0.02", "0,02" (German decimal comma), "2e-3", "8 %", "0.07 Å".
  function parseNumber(text) {
    const cleaned = String(text).trim().replace(",", ".").replace(/[^0-9eE.+\-]/g, "");
    if (cleaned === "") return NaN;
    return Number(cleaned);
  }

  /*
    Turns a read-only value readout (<span class="value-label">) into an
    editable number field that stays in sync with its slider.

      format(v)        → text shown in the field
      min / max        → typed values are clamped to this range (may be
                         wider than the slider's own range)
      step(v, dir)     → value for ↑ / ↓ (dir = +1 / -1); Shift = ×10
      onCommit(v)      → called on Enter / leaving the field / ↑ ↓

    Escape restores the previous value. Returns { set(v), input }.
  */
  function numberField(labelEl, { unit = "", format = String, min = -Infinity, max = Infinity, step, onCommit }) {
    const wrap = document.createElement("span");
    wrap.className = "num-field-wrap";
    const input = document.createElement("input");
    input.type = "text";
    input.inputMode = "decimal";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.className = "num-field";
    if (labelEl.id) input.id = labelEl.id;
    const aria = labelEl.getAttribute("aria-label");
    if (aria) input.setAttribute("aria-label", aria);
    wrap.appendChild(input);
    // Always present (empty if there's no unit) so all sliders in a
    // panel end at the same x position.
    const u = document.createElement("span");
    u.className = "num-field-unit";
    u.textContent = unit;
    wrap.appendChild(u);
    labelEl.replaceWith(wrap);

    let current = NaN;
    const set = (v) => {
      current = v;
      input.value = format(v);
      input.classList.remove("invalid");
    };
    const commit = (v) => {
      const clamped = Math.min(max, Math.max(min, v));
      set(clamped);
      onCommit(clamped);
    };

    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        input.blur(); // blur fires "change", which commits
      } else if (e.key === "Escape") {
        e.preventDefault();
        set(current);
        input.blur();
      } else if ((e.key === "ArrowUp" || e.key === "ArrowDown") && step) {
        e.preventDefault();
        const base = parseNumber(input.value);
        let v = Number.isFinite(base) ? base : current;
        const dir = e.key === "ArrowUp" ? 1 : -1;
        const n = e.shiftKey ? 10 : 1;
        for (let i = 0; i < n; i++) v = step(v, dir);
        commit(v);
      }
    });
    input.addEventListener("input", () => {
      input.classList.toggle("invalid", !Number.isFinite(parseNumber(input.value)));
    });
    input.addEventListener("change", () => {
      const v = parseNumber(input.value);
      if (!Number.isFinite(v) || v === current) { set(current); return; }
      commit(v);
    });
    input.addEventListener("focus", () => input.select());

    return { set, input };
  }

  const linearStep = (size, digits) => (v, dir) => Number((v + dir * size).toFixed(digits));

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
        <span class="value-label el-radius-label" aria-label="${el} radius in Å"></span>
        <input type="color" class="el-color" value="${currentColor}" />
      `;

      const visibleInput = row.querySelector(".el-visible");
      const radiusInput = row.querySelector(".el-radius");
      const radiusLabel = row.querySelector(".el-radius-label");
      const colorInput = row.querySelector(".el-color");

      // The typed radius may lie outside the slider's range, so the
      // value of record is kept here, not read back from the slider.
      let radiusValue = currentRadius;
      const emit = () => onChange(el, { radius: radiusValue, color: colorInput.value, visible: visibleInput.checked });

      const radiusField = numberField(radiusLabel, {
        unit: "Å",
        format: (v) => v.toFixed(2),
        min: 0.02,
        max: 3,
        step: linearStep(0.01, 2),
        onCommit: (r) => {
          radiusValue = r;
          radiusInput.value = r;
          emit();
        }
      });
      radiusField.set(currentRadius);

      visibleInput.addEventListener("change", emit);

      radiusInput.addEventListener("input", () => {
        radiusValue = parseFloat(radiusInput.value);
        radiusField.set(radiusValue);
        emit();
      });

      colorInput.addEventListener("input", emit);

      list.appendChild(row);
    }

    containerEl.appendChild(list);
  }

  return { isoSliderToValue, isoValueToSlider, formatIso, parseNumber, numberField, linearStep, buildElementPanel };
})();
