// Color contrast math (WCAG 2.x ratio and APCA), shared by checkers/contrast.js.
// Pure functions (no DOM) except parseColor's canvas fallback, so the E2E
// script can load this file in Node and check it against known values.
//   __a11yContrast.{parseColor, blend, wcagRatio, apcaLc, apcaLevel, isLargeText, hex}
//
// APCA: our own implementation of APCA-W3 0.0.98G-4g with the published
// constants unchanged (the SA98G object in Myndex/apca-w3, src/apca-w3.js).
// The apca-w3 library is not copied: it has its own license. The levels per
// font size and weight are from "APCA in a Nutshell" (Myndex/SAPC-APCA,
// documentation/APCA_in_a_Nutshell.md), not from apca-w3's lookup table.
if (!globalThis.__a11yContrast) {
  globalThis.__a11yContrast = (function () {
    // ------------------------------------------------------------- colors

    let canvasCtx = null;

    // A computed CSS color -> {r, g, b, a} with r/g/b 0..255 (floats) and a
    // 0..1, or null. Chrome serializes legacy colors as rgb()/rgba(); a color
    // in another space (oklch(), color(display-p3 …)) keeps its own syntax,
    // so it is drawn on a 1×1 canvas and read back as sRGB (clamped).
    function parseColor(str) {
      if (!str) return null;
      const s = String(str).trim().toLowerCase();
      if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
      const m = s.match(/^rgba?\(\s*([-\d.e+]+)[\s,]+([-\d.e+]+)[\s,]+([-\d.e+]+)(?:\s*[,/]\s*([-\d.e+]+%?))?\s*\)$/);
      if (m) {
        let a = m[4] === undefined ? 1 : parseFloat(m[4]);
        if (m[4] && m[4].endsWith('%')) a /= 100;
        const c = (v) => Math.max(0, Math.min(255, parseFloat(v)));
        return { r: c(m[1]), g: c(m[2]), b: c(m[3]), a: Math.max(0, Math.min(1, a)) };
      }
      return parseByCanvas(s);
    }

    function parseByCanvas(s) {
      if (typeof OffscreenCanvas === 'undefined') return null;
      try {
        if (!canvasCtx) canvasCtx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
        const ctx = canvasCtx;
        ctx.clearRect(0, 0, 1, 1);
        // An invalid string leaves the old fillStyle, so start transparent:
        // an unknown color then reads as alpha 0 and is skipped, not as black.
        ctx.fillStyle = 'rgba(0, 0, 0, 0)';
        ctx.fillStyle = s;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
        return { r, g, b, a: a / 255 };
      } catch {
        return null;
      }
    }

    // Source-over: `top` (with its alpha times `extra`) over an opaque `under`.
    // Blending is done in sRGB values, as browsers paint, and as apca-w3's
    // alphaBlend does. The result is opaque.
    function blend(top, under, extra = 1) {
      const a = Math.max(0, Math.min(1, top.a * extra));
      return {
        r: top.r * a + under.r * (1 - a),
        g: top.g * a + under.g * (1 - a),
        b: top.b * a + under.b * (1 - a),
        a: 1,
      };
    }

    const round = (c) => ({ r: Math.round(c.r), g: Math.round(c.g), b: Math.round(c.b), a: 1 });

    function hex(c) {
      const h = (v) => Math.round(v).toString(16).padStart(2, '0');
      return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
    }

    // ------------------------------------------------------- WCAG 2.x ratio

    // Relative luminance (WCAG 2.2 definition; 0.04045 is the sRGB threshold).
    function luminance(c) {
      const lin = (v) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
    }

    // Not rounded: 4.499:1 fails 4.5:1.
    function wcagRatio(fg, bg) {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    // WCAG large text: at least 18pt (24px), or 14pt (18.67px, exactly 14 × 4/3)
    // and bold. 18.66px bold is just under 14pt, so it is not large.
    const LARGE_BOLD_PX = (14 * 4) / 3;
    function isLargeText(sizePx, weight) {
      return sizePx >= 24 || (sizePx >= LARGE_BOLD_PX - 1e-6 && weight >= 700);
    }

    // ----------------------------------------------------- APCA 0.0.98G-4g

    const SA98G = {
      mainTRC: 2.4,
      sRco: 0.2126729, sGco: 0.7151522, sBco: 0.072175,
      normBG: 0.56, normTXT: 0.57, revTXT: 0.62, revBG: 0.65,
      blkThrs: 0.022, blkClmp: 1.414,
      scaleBoW: 1.14, scaleWoB: 1.14,
      loBoWoffset: 0.027, loWoBoffset: 0.027,
      deltaYmin: 0.0005, loClip: 0.1,
    };

    // Screen luminance: a plain 2.4 power, not the piecewise sRGB curve.
    function apcaY(c) {
      const f = (v) => Math.pow(v / 255, SA98G.mainTRC);
      return SA98G.sRco * f(c.r) + SA98G.sGco * f(c.g) + SA98G.sBco * f(c.b);
    }

    // Lc for opaque text on an opaque background. Positive = dark text on a
    // light background, negative = light text on dark. Never absolute-valued
    // here; compare Math.abs(lc) with a level.
    function apcaLc(text, bg) {
      let txtY = apcaY(round(text));
      let bgY = apcaY(round(bg));
      if (!Number.isFinite(txtY) || !Number.isFinite(bgY)) return 0;
      if (txtY <= SA98G.blkThrs) txtY += Math.pow(SA98G.blkThrs - txtY, SA98G.blkClmp);
      if (bgY <= SA98G.blkThrs) bgY += Math.pow(SA98G.blkThrs - bgY, SA98G.blkClmp);
      if (Math.abs(bgY - txtY) < SA98G.deltaYmin) return 0;
      let out;
      if (bgY > txtY) {
        const sapc = (Math.pow(bgY, SA98G.normBG) - Math.pow(txtY, SA98G.normTXT)) * SA98G.scaleBoW;
        out = sapc < SA98G.loClip ? 0 : sapc - SA98G.loBoWoffset;
      } else {
        const sapc = (Math.pow(bgY, SA98G.revBG) - Math.pow(txtY, SA98G.revTXT)) * SA98G.scaleWoB;
        out = sapc > -SA98G.loClip ? 0 : sapc + SA98G.loWoBoffset;
      }
      return out * 100;
    }

    // Minimum font size (px) per weight for each level, from "APCA in a
    // Nutshell". A weight between two listed weights uses the lighter one's
    // size (the stricter reading). A weight lighter than every listed weight
    // cannot reach that level.
    const APCA_LEVELS = [
      // Lc 45: "larger, heavier text (36px normal weight or 24px bold)".
      { lc: 45, sizes: { 400: 36, 700: 24 } },
      // Lc 60: content text that is not body text.
      { lc: 60, sizes: { 200: 48, 300: 36, 400: 24, 500: 21, 600: 18, 700: 16 } },
      // Lc 75: the minimum for body text.
      { lc: 75, sizes: { 300: 24, 400: 18, 500: 16, 700: 14 } },
      // Lc 90: the preferred level for body text; the smallest sizes listed,
      // and "a minimum of 24px at weight 200" for very thin fonts.
      { lc: 90, sizes: { 200: 24, 300: 18, 400: 14 } },
    ];

    function minSize(level, weight) {
      const listed = Object.keys(level.sizes).map(Number).sort((a, b) => b - a);
      const w = listed.find((x) => x <= weight);
      return w === undefined ? null : level.sizes[w];
    }

    // -> {lc: the minimum |Lc| for this size and weight, or null when the text
    //     is smaller or thinner than any level allows; smallest: the Lc 90 size
    //     for this weight (for the message), or null}.
    function apcaLevel(sizePx, weight) {
      for (const level of APCA_LEVELS) {
        const min = minSize(level, weight);
        if (min !== null && sizePx >= min) return { lc: level.lc, smallest: null };
      }
      return { lc: null, smallest: minSize(APCA_LEVELS[APCA_LEVELS.length - 1], weight) };
    }

    return { parseColor, blend, hex, luminance, wcagRatio, isLargeText, apcaLc, apcaLevel, APCA_LEVELS };
  })();
}
