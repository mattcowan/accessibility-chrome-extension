// Color contrast checker: WCAG 1.4.3 (AA), 1.4.6 (AAA) and APCA (a WCAG 3
// draft, never a WCAG 2.2 requirement, so `warn`). Needs checkers/lib/contrast.js
// and overlay.js. Runs in every frame.
//   __a11yCheckers.contrast({checks: {aa, aaa, apca}, draw}) ->
//     {items: [table rows, one per element with a problem], findings, measured, truncated}
//
// For each element that shows text: the text color (with its alpha) over the
// background made by blending the background colors of the element and its
// ancestors (through shadow hosts) until one is opaque, else white (the
// canvas). Opacity is blended in: below the background it fades the text;
// on or above it, text and background fade together into what is behind.
// When the picture is not certain — a background image or gradient, a filter,
// a blend mode, a text shadow or stroke, opacity over a semi-transparent or
// painted layer, or another element under the text — the element gets ONE
// `review` (the measured ratio is given as a hint). WAVE skips these cases;
// a skip reads as "no problem", so they are reviews here.
if (!globalThis.__a11yContrastCheck) {
  globalThis.__a11yContrastCheck = true;

  globalThis.__a11yCheckers = globalThis.__a11yCheckers || {};

  (function () {
    const F = globalThis.__a11yFindings;
    const C = globalThis.__a11yContrast;
    const TOOL = 'contrast';
    const WHITE = { r: 255, g: 255, b: 255, a: 1 };
    const MAX_ELEMENTS = 5000;
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TITLE', 'OPTION', 'OPTGROUP', 'HEAD']);
    const MEDIA_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'SVG', 'PICTURE', 'IFRAME', 'OBJECT', 'EMBED']);
    // Inputs whose value is shown as text in the field.
    const TEXT_INPUTS = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number', 'button', 'submit', 'reset']);
    // The extension's own page layers are not page content.
    const isTool = (el) => !!(el.closest && el.closest('[id^="__a11y"], .__a11y-live-panel'));

    // The flat-tree (rendered) parent: a slotted node is painted inside its
    // slot, so follow assignedSlot first; a node directly in a shadow root
    // goes to the host.
    const composedParent = (el) => el.assignedSlot || el.parentElement || (el.parentNode && el.parentNode.host) || null;

    function composedContains(anc, el) {
      for (let n = el; n; n = composedParent(n)) if (n === anc) return true;
      return false;
    }

    // ------------------------------------------------------- text sources

    // The label a submit or reset button shows when it has no value.
    const DEFAULT_LABEL = { submit: 'Submit', reset: 'Reset' };

    function shownValue(el) {
      if (el.value) return el.value;
      return el.tagName === 'INPUT' ? DEFAULT_LABEL[(el.getAttribute('type') || '').toLowerCase()] || '' : '';
    }

    // Each element with its own non-blank text nodes, in every open shadow
    // root, plus fields that show a value or a placeholder, and the selected
    // option of a <select>. A <textarea> is measured as a field: its child
    // text node is only the initial value and has no client rects.
    function collectSources(root, out) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const seen = new Set();
      let direct = null; // text directly in this shadow root (no parent element)
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        if (!n.textContent.trim()) continue;
        const el = n.parentElement;
        if (!el) {
          // Its style and its reveal target are the host's.
          if (root.host) {
            if (!direct) {
              direct = { el: root.host, kind: 'text', nodes: [] };
              out.push(direct);
            }
            direct.nodes.push(n);
          }
          continue;
        }
        if (el.tagName === 'TEXTAREA' || seen.has(el)) continue;
        seen.add(el);
        out.push({ el, kind: 'text' });
      }
      for (const el of root.querySelectorAll('input, textarea')) {
        if (el.tagName === 'INPUT' && !TEXT_INPUTS.has((el.getAttribute('type') || '').toLowerCase())) continue;
        if (shownValue(el)) out.push({ el, kind: 'value' });
        else if (el.placeholder) out.push({ el, kind: 'placeholder' });
      }
      for (const el of root.querySelectorAll('select')) {
        const opt = el.selectedOptions && el.selectedOptions[0];
        if (opt && opt.text.trim() && !el.multiple && el.size <= 1) out.push({ el, kind: 'select' });
      }
      for (const host of root.querySelectorAll('*')) {
        if (host.shadowRoot) collectSources(host.shadowRoot, out);
      }
    }

    // A text source's own text nodes: its element's direct text children, or
    // the nodes that sit directly in a shadow root (`nodes`).
    const textNodes = (src) =>
      src.nodes || [...src.el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());

    function textOf(src) {
      const t =
        src.kind === 'placeholder' ? src.el.placeholder
        : src.kind === 'value' ? (src.el.type === 'password' ? '•••' : shownValue(src.el))
        : src.kind === 'select' ? src.el.selectedOptions[0].text
        : textNodes(src).map((n) => n.textContent).join(' ');
      const s = t.replace(/\s+/g, ' ').trim();
      return s.length > 60 ? `${s.slice(0, 57)}…` : s;
    }

    // ------------------------------------------------------------ hidden

    // The boxes the text paints into (text node rects, or the field's box).
    function textRects(src) {
      if (src.kind !== 'text') return [...src.el.getClientRects()];
      const rects = [];
      for (const n of textNodes(src)) {
        const r = document.createRange();
        r.selectNodeContents(n);
        rects.push(...r.getClientRects());
      }
      return rects;
    }

    // Not shown: display/visibility/opacity 0 (checkVisibility), a font size
    // of 0, no painted box, a screen-reader-only clip (a 1px box with
    // overflow hidden, clip, clip-path inset), or placed outside the page.
    const VIS = { checkOpacity: true, checkVisibilityCSS: true };
    function hidden(src, style) {
      const el = src.el;
      const contents = style.display === 'contents';
      if (contents) {
        // No box of its own, so checkVisibility() is false although its text
        // renders. Its own visibility decides (it can be visible inside a
        // visibility: hidden ancestor, as CSS allows); the nearest ancestor
        // with a box is checked for a box and opacity only, not visibility.
        if (style.visibility !== 'visible') return true;
        let box = composedParent(el);
        while (box && getComputedStyle(box).display === 'contents') box = composedParent(box);
        if (box && box.checkVisibility && !box.checkVisibility({ checkOpacity: true })) return true;
      } else if (el.checkVisibility && !el.checkVisibility(VIS)) {
        return true;
      }
      if (parseFloat(style.fontSize) === 0) return true;
      const rects = textRects(src).filter((r) => r.width >= 1 && r.height >= 1);
      if (!rects.length) return true;
      // Stops below <body>: a body with no height (absolutely placed content)
      // and overflow-x: hidden would otherwise hide every text on the page.
      for (let n = el; n && n !== document.body && n !== document.documentElement; n = composedParent(n)) {
        const s = n === el ? style : getComputedStyle(n);
        // A display: contents element has a 0×0 rect and clips nothing.
        if (s.display === 'contents') continue;
        const box = n.getBoundingClientRect();
        const tiny = box.width <= 2 || box.height <= 2;
        if (tiny && (s.overflow !== 'visible' || s.clip !== 'auto')) return true;
        if (/inset\(\s*(50|100)%/.test(s.clipPath)) return true;
      }
      // Outside the page's scrollable area (text-indent: -9999px). Measured
      // against the root box, not with scrollX: in an RTL page scrollX is
      // negative and the scrollable area grows to the LEFT of the root box,
      // so a `right + scrollX <= 0` test hid in-view text (the same trap as
      // in css-position.js).
      const root = document.documentElement;
      const rr = root.getBoundingClientRect();
      const width = Math.max(root.scrollWidth, root.clientWidth);
      const left = getComputedStyle(root).direction === 'rtl' ? rr.right - width : rr.left;
      const r = rects[0];
      return r.right <= left || r.left >= left + width || r.bottom <= rr.top;
    }

    // 1.4.3 does not apply to inactive user interface components: a disabled
    // control and its label. Other text in a <fieldset disabled> (its legend,
    // help text) is not a control and is still checked.
    // aria-disabled counts only on a control (a wrapper div with
    // aria-disabled="true" around a form section is not an inactive component).
    const DISABLED_CONTROL = 'button:disabled, input:disabled, select:disabled, textarea:disabled';
    const ARIA_CONTROL = `${F.INTERACTIVE_SELECTOR}, [role="textbox"], [role="combobox"], [role="slider"], [role="spinbutton"], [role="menuitemcheckbox"], [role="menuitemradio"]`;
    function disabled(el) {
      if (el.closest(DISABLED_CONTROL)) return true;
      const aria = el.closest('[aria-disabled="true"]');
      if (aria && aria.matches(ARIA_CONTROL)) return true;
      // The label of a disabled control, native or aria-disabled.
      const label = el.closest('label');
      const control = label && label.control;
      return !!(control && (control.disabled || control.getAttribute('aria-disabled') === 'true'));
    }

    // -------------------------------------------------------- the colors

    const DARK_CANVAS = { r: 18, g: 18, b: 18, a: 1 }; // Chrome's dark Canvas (verified 2026-12-07)
    // The reason a subframe's canvas gives: the run loop folds every text
    // with it into one '(page)' review per frame.
    const FRAME_BARE = 'the frame has no background of its own, so the page behind the frame shows through';

    // The color under everything when no element paints an opaque background:
    // the browser's canvas, which is dark when the page's used color scheme is
    // dark. A <meta name="color-scheme"> does not show in the computed
    // property (it reads "normal"), so the meta tag is read too. In a frame,
    // the canvas is usually transparent: the parent page shows through.
    function canvasColor(unsure) {
      if (window !== window.top) {
        unsure.push(FRAME_BARE);
        return WHITE;
      }
      let scheme = getComputedStyle(document.documentElement).colorScheme || 'normal';
      if (scheme === 'normal') {
        const meta = document.querySelector('meta[name="color-scheme"]');
        if (meta) scheme = meta.content || 'normal';
      }
      const words = scheme.toLowerCase().split(/\s+/);
      const dark = words.includes('dark') && (!words.includes('light') || matchMedia('(prefers-color-scheme: dark)').matches);
      return dark ? DARK_CANVAS : WHITE;
    }

    // -> {fg, bg (opaque), rawAlpha, painted, baseEl, unsure: [reasons]}.
    // painted: the glyphs show by a means other than their fill color (a
    // background clipped to the text, a stroke), so a transparent fill is not
    // invisible text.
    function colorsOf(src, style) {
      const unsure = [];
      const pseudo = src.kind === 'placeholder' ? getComputedStyle(src.el, '::placeholder') : style;
      let fg = C.parseColor(pseudo.color);
      const fill = pseudo.webkitTextFillColor;
      if (fill && fill !== pseudo.color) {
        const f = C.parseColor(fill);
        if (f) fg = f;
      }
      if (!fg) return null;
      // A faded placeholder (::placeholder { opacity: .5 }) is common.
      if (src.kind === 'placeholder') {
        const op = parseFloat(pseudo.opacity);
        if (op < 1) fg = { ...fg, a: fg.a * op };
      }
      // "Soft" reasons: a shadow or stroke matters only when the measured
      // colors fail (the run loop decides). A stroke on a transparent fill
      // measures as text on its own background, which fails, so it stays.
      const soft = [];
      if (pseudo.textShadow && pseudo.textShadow !== 'none') soft.push('it has a text shadow');
      const stroke = parseFloat(pseudo.webkitTextStrokeWidth) > 0;
      if (stroke) soft.push('it has a text stroke');
      const clipText = style.backgroundClip === 'text' || style.webkitBackgroundClip === 'text';
      if (clipText) unsure.push('its color comes from a background clipped to the text');
      const painted = stroke || clipText;

      const tag = (n) => `<${n.tagName.toLowerCase()}>`;
      const styleOf = (n) => (n === src.el ? style : getComputedStyle(n));
      const bgImage = (n, s) =>
        unsure.push(`${tag(n)} has a background ${/gradient\(/.test(s.backgroundImage) ? 'gradient' : 'image'}`);

      // A filter or blend mode anywhere above the text changes what shows.
      for (let n = src.el; n; n = composedParent(n)) {
        const s = styleOf(n);
        if (s.display === 'contents') continue; // no box: paints nothing
        if (s.filter !== 'none' || (s.backdropFilter && s.backdropFilter !== 'none')) unsure.push(`${tag(n)} has a CSS filter`);
        if (s.mixBlendMode !== 'normal') unsure.push(`${tag(n)} has a blend mode`);
      }

      // 1. Background layers from the element up, until an opaque one (base).
      // Opacity met on the way fades the text into the background under it;
      // a semi-transparent layer INSIDE such a faded group fades too, which
      // this model does not follow, so that is a review.
      const layers = [];
      let base = null;
      let baseEl = null;
      let opacity = 1;
      let innerLayer = false;
      let imageSeen = false;
      for (let n = src.el; n; n = composedParent(n)) {
        const s = styleOf(n);
        // display: contents generates no box, so its background, opacity and
        // filter paint nothing (its inherited text styles still apply).
        if (s.display === 'contents') continue;
        if (s.backgroundImage !== 'none') {
          bgImage(n, s);
          imageSeen = true;
        }
        const bg = C.parseColor(s.backgroundColor);
        if (bg && bg.a >= 1) {
          base = bg;
          baseEl = n;
          break; // its own opacity is step 2
        }
        if (bg && bg.a > 0) {
          layers.push(bg);
          if (opacity === 1) innerLayer = true;
        }
        const op = parseFloat(s.opacity);
        if (op < 1) {
          if (innerLayer) unsure.push(`${tag(n)} has opacity ${op}`);
          opacity *= op;
        }
        if (imageSeen) break;
      }
      // No opaque background up to the root: the canvas shows (not after an
      // image, where the walk stopped early and the image is the unknown).
      let bg = base || (imageSeen ? WHITE : canvasColor(unsure));
      for (let i = layers.length - 1; i >= 0; i--) bg = C.blend(layers[i], bg);
      let fgOut = C.blend(fg, bg, opacity);

      // 2. Opacity on the base element or above it fades the text AND its
      // background together into what is under the faded element (a card at
      // opacity 0.9). Exact when nothing between the base and the outermost
      // faded element paints; otherwise a review.
      let faded = false;
      if (baseEl && !imageSeen) {
        let outer = 1;
        let top = null;
        for (let m = baseEl; m; m = composedParent(m)) {
          const sm = styleOf(m);
          if (sm.display === 'contents') continue; // its opacity applies to no box
          const op = parseFloat(sm.opacity);
          if (op < 1) {
            outer *= op;
            top = m;
          }
        }
        if (top) {
          let between = false;
          for (let m = composedParent(baseEl); m && m !== composedParent(top); m = composedParent(m)) {
            const s = styleOf(m);
            if (s.display === 'contents') continue;
            if (s.backgroundImage !== 'none' || (C.parseColor(s.backgroundColor) || { a: 0 }).a > 0) between = true;
          }
          const under = between ? null : backgroundFrom(composedParent(top), unsure);
          if (!under) {
            unsure.push(`${tag(top)} has opacity ${Math.round(outer * 1000) / 1000}`);
          } else {
            fgOut = C.blend(fgOut, under, outer);
            bg = C.blend(bg, under, outer);
            faded = true;
          }
        }
      }
      // faded: the base is translucent after compositing, so what is under it
      // shows through, and the overlap search must not stop at it.
      return { fg: fgOut, rawAlpha: fg.a * opacity, painted, bg, baseEl, faded, unsure, soft };
    }

    // The opaque color that the background layers from `start` up make (the
    // canvas when none is opaque), or null after a background image (noted).
    function backgroundFrom(start, unsure) {
      const layers = [];
      let color = null;
      for (let n = start; n; n = composedParent(n)) {
        const s = getComputedStyle(n);
        if (s.display === 'contents') continue;
        if (s.backgroundImage !== 'none') {
          unsure.push(`a faded element is over <${n.tagName.toLowerCase()}>, which has a background image`);
          return null;
        }
        const c = C.parseColor(s.backgroundColor);
        if (c && c.a >= 1) {
          color = c;
          break;
        }
        if (c && c.a > 0) layers.push(c);
      }
      if (!color) color = canvasColor(unsure);
      for (let i = layers.length - 1; i >= 0; i--) color = C.blend(layers[i], color);
      return color;
    }

    const paints = (e, s) =>
      MEDIA_TAGS.has(e.tagName.toUpperCase()) ||
      s.backgroundImage !== 'none' ||
      (C.parseColor(s.backgroundColor) || { a: 0 }).a > 0;

    // Elements that paint (media, a background image or color), except fixed
    // and sticky ones, which stay in the window and cannot sit under text
    // outside it. Not only positioned ones: a hero <img> in normal flow with
    // absolutely placed text over it is the common case. In normal flow, the
    // text's own line boxes do not overlap other boxes (floats wrap around
    // them), so this adds little noise. Built once per run, only when text
    // outside the window needs it.
    function offWindowPainters() {
      const all = [];
      F.collectMatching(document, '*', all);
      const out = [];
      for (const e of all) {
        if (isTool(e)) continue;
        const s = getComputedStyle(e);
        if (s.position === 'fixed' || s.position === 'sticky') continue;
        if (!paints(e, s)) continue;
        if (e.checkVisibility && !e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
        const r = e.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        out.push({ e, r });
      }
      return out;
    }

    // The box test: a painting element that overlaps the first line's box
    // and is neither an ancestor nor a descendant of the text's element. With
    // an opaque base background, only elements inside the base count: the
    // base covers whatever is behind it (in the window, the paint-order walk
    // stops at the base for the same reason, so both paths agree).
    function boxOverlap(src, r, baseEl, run) {
      if (!run.painters) run.painters = offWindowPainters();
      for (const { e, r: pr } of run.painters) {
        // The cheap box test first: most painters do not overlap the text.
        if (!(pr.left < r.right && pr.right > r.left && pr.top < r.bottom && pr.bottom > r.top)) continue;
        if (composedContains(e, src.el) || composedContains(src.el, e)) continue;
        if (baseEl && !composedContains(baseEl, e)) continue;
        return `it may sit over another element (<${e.tagName.toLowerCase()}>)`;
      }
      return null;
    }

    // An element under the text that is not one of its ancestors (an image
    // placed under a heading). In the window: the elements at the text's
    // center, in paint order. Outside it (elementsFromPoint sees only the
    // window), and for text with pointer-events: none (elementsFromPoint
    // leaves it out; a floating label is the usual case): the box test.
    function overlapReason(src, baseEl, run, style) {
      const rects = textRects(src).filter((r) => r.width >= 1 && r.height >= 1);
      if (!rects.length) return null;
      const r = rects[0];
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return boxOverlap(src, r, baseEl, run);
      const root = src.el.getRootNode();
      const stack = (root.elementsFromPoint ? root : document).elementsFromPoint(x, y);
      const at = stack.findIndex((e) => e === src.el || composedContains(src.el, e));
      if (at === -1) {
        if (style.pointerEvents === 'none') return boxOverlap(src, r, baseEl, run);
        return null; // something covers the text; not a contrast question
      }
      // The element itself (or the hit descendant's ancestor at `at`) paints
      // the opaque base: nothing under it shows through.
      if (baseEl) {
        const bi = stack.indexOf(baseEl);
        if (bi !== -1 && bi <= at) return null;
      }
      for (const e of stack.slice(at + 1)) {
        if (isTool(e)) continue;
        if (composedContains(e, src.el)) {
          if (e === baseEl) return null;
          continue;
        }
        if (paints(e, getComputedStyle(e))) return `it sits over another element (<${e.tagName.toLowerCase()}>)`;
      }
      return null;
    }

    // -------------------------------------------------------------- run

    const fmt = (n) => (Math.floor(n * 100) / 100).toFixed(2); // never rounds 4.499 up to 4.50

    globalThis.__a11yCheckers.contrast = function contrast(arg) {
      const checks = (arg && arg.checks) || { aa: true, aaa: false, apca: true };
      const draw = !!(arg && arg.draw);
      const items = [];
      const findings = [];
      const sources = [];
      collectSources(document, sources);
      let measured = 0;
      let truncated = false;
      let bareCount = 0;
      const toDraw = [];
      const run = { painters: null };
      // A new Run replaces this checker's badges (a fixed color must not keep
      // its old fail badge); other checkers' badges stay.
      if (draw) {
        for (const b of document.querySelectorAll('#__a11y-overlay [data-a11y-contrast]')) b.remove();
      }

      const textDone = new Set();
      for (const src of sources) {
        const el = src.el;
        if (SKIP_TAGS.has(el.tagName) || isTool(el)) continue;
        // One measured text source per element: a host can have both its own
        // light text and text directly in its shadow root, and they share one
        // selector (one fingerprint). The first one that is MEASURED counts:
        // light text that is not rendered (no slot) must not block the
        // shadow text, so the mark is set only after the eligibility checks.
        if (src.kind === 'text' && textDone.has(el)) continue;
        // SVG text is painted with `fill`, not `color`: out of scope.
        if (el.closest('svg')) continue;
        const style = getComputedStyle(el);
        if (hidden(src, style) || disabled(el)) continue;
        const colors = colorsOf(src, style);
        // Transparent text shows nothing, unless a clipped background or a
        // stroke paints the glyphs (gradient text): that is a review.
        if (!colors || (colors.rawAlpha === 0 && !colors.painted)) continue;
        if (measured >= MAX_ELEMENTS) {
          truncated = true;
          break;
        }
        if (src.kind === 'text') textDone.add(el);
        measured++;
        // A base made translucent by group opacity shows what is under it, so
        // the overlap search does not stop at it then.
        const over = overlapReason(src, colors.faded ? null : colors.baseEl, run, style);
        if (over) colors.unsure.push(over);

        // A placeholder can have its own font (a 12px placeholder in a 24px
        // field): its size and weight set the threshold.
        const fontStyle = src.kind === 'placeholder' ? getComputedStyle(src.el, '::placeholder') : style;
        const size = parseFloat(fontStyle.fontSize);
        const weight = parseInt(fontStyle.fontWeight, 10) || 400;
        const large = C.isLargeText(size, weight);
        const ratio = C.wcagRatio(colors.fg, colors.bg);
        const lc = C.apcaLc(colors.fg, colors.bg);
        const level = C.apcaLevel(size, weight);
        // Text smaller or thinner than every size APCA lists is judged
        // against Lc 90, the highest listed level (decided by Matt
        // 2026-12-08): a warn on every 12px footnote, whatever its contrast,
        // was a typography rule, not a contrast verdict.
        const needLc = level.lc === null ? 90 : level.lc;
        const what = src.kind === 'placeholder' ? 'Placeholder text' : 'Text';
        const desc =
          `${what} ${C.hex(colors.fg)} on ${C.hex(colors.bg)}, ${Math.round(size * 10) / 10}px weight ${weight}` +
          `${large ? ' (large text)' : ''}: ${fmt(ratio)}:1, APCA Lc ${lc.toFixed(1)}.`;

        const aaMin = large ? 3 : 4.5;
        const aaaMin = large ? 4.5 : 7;
        // A text shadow or stroke can only be judged by eye, but when the
        // measured colors pass every check that is on, the text passes as
        // it is: a review there is noise (a 21:1 pair with a faint shadow).
        const passesAll =
          (!checks.aa || ratio >= aaMin) &&
          (!checks.aaa || ratio >= aaaMin) &&
          (!checks.apca || Math.abs(lc) >= needLc);
        const unsure = [...new Set([...colors.unsure, ...(passesAll ? [] : colors.soft)])];
        // A frame with no background of its own: the page behind the frame
        // shows through, so no text in it can be judged. ONE '(page)' review
        // per frame (below) in place of a review per text; the table keeps
        // the rows, marked '?'.
        const bare = unsure.includes(FRAME_BARE);

        const result = { aa: 'pass', aaa: 'pass', apca: 'pass' };
        const out = [];
        if (unsure.length) {
          for (const k of ['aa', 'aaa', 'apca']) if (checks[k]) result[k] = 'review';
          if (bare) {
            bareCount++;
          } else {
            // Always 1.4.3, whatever checks are on: the fingerprint is
            // tool|wcag|selector, and a key that followed the checkboxes would
            // reset this element's diff history when they change.
            out.push({
              wcag: '1.4.3',
              severity: 'review',
              details:
                `${desc} The tool cannot be sure of the colors: ${unsure.join('; ')}. ` +
                'The numbers use the nearest background color. Check the contrast where the text is lightest against what is behind it ' +
                `(WCAG 1.4.3 needs ${aaMin}:1${checks.aaa ? `, 1.4.6 needs ${aaaMin}:1` : ''}` +
                `${checks.apca ? `, APCA needs Lc ${needLc}` : ''}).`,
            });
          }
        } else {
          if (checks.aa && ratio < aaMin) {
            result.aa = 'fail';
            out.push({
              wcag: '1.4.3', severity: 'fail',
              details: `${desc} WCAG 1.4.3 (AA) needs at least ${aaMin}:1 for ${large ? 'large' : 'normal'} text.`,
            });
          }
          if (checks.aaa && ratio < aaaMin) {
            result.aaa = 'fail';
            out.push({
              wcag: '1.4.6', severity: 'fail',
              details: `${desc} WCAG 1.4.6 (AAA) needs at least ${aaaMin}:1 for ${large ? 'large' : 'normal'} text.`,
            });
          }
          if (checks.apca && Math.abs(lc) < needLc) {
            result.apca = 'warn';
            const px = `${Math.round(size * 10) / 10}px text at weight ${weight}`;
            let why;
            if (level.lc === null) {
              why =
                `The text is smaller or thinner than any size APCA lists` +
                `${level.smallest ? ` (Lc 90 lists ${level.smallest}px at this weight)` : ' (no level lists this weight)'}, ` +
                'so it is judged against Lc 90, the highest listed level. Larger or heavier text also helps. ';
            } else if (level.lc === 90) {
              why = `For ${px}, the only APCA level that applies is Lc 90, the preferred level for body text (Lc 75 applies to larger or heavier text). `;
            } else {
              why = `APCA (0.0.98G-4g) needs at least Lc ${level.lc} for ${px}. `;
            }
            out.push({
              wcag: 'APCA', severity: 'warn',
              details: `${desc} ${why}APCA is a WCAG 3 draft, not a WCAG 2.2 requirement.`,
            });
          }
        }
        if (!out.length && !bare) continue;
        const worst = bare ? 'review' : out.some((f) => f.severity === 'fail') ? 'fail' : out.some((f) => f.severity === 'warn') ? 'warn' : 'review';
        for (const f of out) findings.push(F.makeFinding({ tool: TOOL, wcag: f.wcag, severity: f.severity, el, details: f.details }));
        items.push({
          selector: globalThis.__a11ySelector(el),
          text: textOf(src) || `<${el.tagName.toLowerCase()}>`,
          kind: src.kind,
          fg: C.hex(colors.fg),
          bg: C.hex(colors.bg),
          size: Math.round(size * 10) / 10,
          weight,
          large,
          ratio: Math.floor(ratio * 100) / 100,
          lc: Math.round(lc * 10) / 10,
          apcaLevel: needLc,
          unsure: unsure.length > 0,
          result,
          severity: worst,
        });
        toDraw.push({ el, label: unsure.length ? '?' : fmt(ratio), severity: worst });
      }

      // Badges after the loop: each badge changes the DOM, and the loop reads
      // layout (getComputedStyle, client rects) for the next element.
      if (draw && globalThis.__a11yOverlay) {
        for (const d of toDraw) globalThis.__a11yOverlay.badge(d.el, d.label, d.severity).dataset.a11yContrast = '';
      }

      // '(page)' notes, one finding per frame (the popup merges the frames'
      // notes into one, so tool|wcag|(page) stays unique). Always 1.4.3.
      const notes = [];
      if (bareCount) {
        notes.push(
          `${bareCount} text element${bareCount === 1 ? '' : 's'} in this frame ${bareCount === 1 ? 'has' : 'have'} no background color, and the frame has none of its own, so the page behind the frame shows through. ` +
            'The tool cannot know that color. Check the contrast of the frame\'s text against the page around the frame (WCAG 1.4.3); the table lists the elements with "?".'
        );
      }
      if (truncated) {
        notes.push(`This frame has more than ${MAX_ELEMENTS} elements with text. Only the first ${MAX_ELEMENTS} were checked; check the rest by hand.`);
      }
      if (notes.length) {
        findings.push(F.makeFinding({ tool: TOOL, wcag: '1.4.3', severity: 'review', el: null, details: notes.join(' ') }));
      }
      return { items, findings, measured, truncated };
    };
  })();
}
