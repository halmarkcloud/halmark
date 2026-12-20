// Scanline art: each picture is drawn with plain canvas shapes in grey levels, sampled down to a pixel grid,
// then redrawn as horizontal black lines (darker = thicker), with a little glitch at the edges and a slow
// shimmer. Pure functions of time, no images to load.
const TAU = Math.PI * 2;

// deterministic noise so the glitch is the same on every visit
const hash = (a, b) => { let h = (a * 374761393 + b * 668265263) >>> 0; h = ((h ^ (h >>> 13)) * 1274126177) >>> 0; return (h ^ (h >>> 16)) / 4294967296; };
function rnd(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

/** Render `draw(ctx, w, h)` as scanlines into `canvas`. opts: cols, rows, streaks, seed */
export function scanart(canvas, draw, opts = {}) {
  const cols = opts.cols || 64, rows = opts.rows || 64;
  const src = document.createElement('canvas'); src.width = cols * 4; src.height = rows * 4;
  const sx = src.getContext('2d');
  sx.fillStyle = '#fff'; sx.fillRect(0, 0, src.width, src.height);
  draw(sx, src.width, src.height);
  const img = sx.getImageData(0, 0, src.width, src.height).data;
  // pixel grid: average darkness per cell (0 white … 1 black)
  const g = new Float32Array(cols * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    let s = 0;
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) { const i = ((r * 4 + y) * src.width + c * 4 + x) * 4; s += 255 - (img[i] + img[i + 1] + img[i + 2]) / 3; }
    g[r * cols + c] = s / (16 * 255);
  }
  const R = rnd(opts.seed || 7);
  // glitch slices: a few rows shifted sideways, and long streaks running off to one side (like a scan dragging)
  const shift = Array.from({ length: rows }, () => (R() < 0.08 ? Math.round((R() - 0.5) * 6) : 0));
  const streaks = (opts.streaks || []).map((s) => ({ ...s }));
  const ctx = canvas.getContext('2d');
  let W = 0, H = 0;
  function size() {
    const d = Math.min(devicePixelRatio || 1, 2), b = canvas.getBoundingClientRect();
    W = b.width; H = b.height; canvas.width = Math.round(W * d); canvas.height = Math.round(H * d); ctx.setTransform(d, 0, 0, d, 0, 0);
  }
  function frame(t) {
    ctx.clearRect(0, 0, W, H);
    const cw = W / cols, rh = H / rows, s = (t || 0) / 1000;
    ctx.fillStyle = opts.ink || '#0a0a0a';
    for (let r = 0; r < rows; r++) {
      const wob = opts.still ? 0 : Math.sin(s * 1.3 + r * 0.7) * (R() < 0.002 ? 3 : 0);
      const jx = (shift[r] + (opts.still ? 0 : Math.round(Math.sin(s * 0.8 + r * 1.9) * 0.6 * (r % 7 === 0 ? 1 : 0)))) * cw;
      let c = 0;
      while (c < cols) {
        const v = g[r * cols + c];
        if (v < 0.07) { c++; continue; }
        // run of cells with a similar darkness → one line
        let e = c + 1; while (e < cols && Math.abs(g[r * cols + e] - v) < 0.14 && g[r * cols + e] >= 0.07) e++;
        let sum = 0; for (let k = c; k < e; k++) sum += g[r * cols + k];
        const d = sum / (e - c), th = Math.max(1, Math.min(rh * 0.9, rh * (0.16 + Math.pow(d, 1.6) * 0.78)));
        if (d < 0.32) {
          // light tone: broken dashes, fewer as it gets lighter
          for (let k = c; k < e; k++) if (hash(r, k) < d * 2.6) ctx.fillRect(k * cw + jx + wob, r * rh + (rh - th) / 2, cw * 1.02, th);
        } else ctx.fillRect(c * cw + jx + wob, r * rh + (rh - th) / 2, (e - c) * cw, th);
        c = e;
      }
    }
    // streaks: thin lines in a band, fading toward their far end
    for (const st of streaks) {
      for (let r = st.r0; r < st.r1; r++) {
        const k = (r - st.r0) / Math.max(1, st.r1 - st.r0), len = st.len * (0.55 + 0.45 * Math.sin(k * 3.1 + st.ph)) + Math.sin(s * 0.6 + r) * (opts.still ? 0 : 0.6);
        const x0 = st.x * cols - (st.dir < 0 ? len : 0);
        ctx.globalAlpha = 0.85;
        ctx.fillRect(x0 * cw, r * rh + rh * 0.4, len * cw, Math.max(1, rh * 0.16));
      }
      ctx.globalAlpha = 1;
    }
    if (!opts.still && !matchMedia('(prefers-reduced-motion: reduce)').matches) requestAnimationFrame(frame);
  }
  size(); addEventListener('resize', () => { size(); frame(performance.now()); });
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- pictures (grey levels: 0 = black, 255 = white)
const grey = (v) => `rgb(${v},${v},${v})`;
const ell = (c, x, y, rx, ry, v, rot = 0) => { c.fillStyle = grey(v); c.beginPath(); c.ellipse(x, y, rx, ry, rot, 0, TAU); c.fill(); };
const poly = (c, pts, v) => { c.fillStyle = grey(v); c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); c.closePath(); c.fill(); };
const rect = (c, x, y, w, h, v) => { c.fillStyle = grey(v); c.fillRect(x, y, w, h); };
const stroke = (c, v, lw, fn) => { c.strokeStyle = grey(v); c.lineWidth = lw; c.lineCap = 'round'; c.beginPath(); fn(); c.stroke(); };

/** A sitting cat, three-quarter view, tail curling up on the right. Drawn on a 256×256 grid. */
export function cat(c, W, H) {
  const u = W / 256;
  c.save(); c.scale(u, u);
  // tail
  stroke(c, 175, 15, () => { c.moveTo(150, 204); c.bezierCurveTo(205, 208, 224, 150, 202, 112); c.bezierCurveTo(194, 98, 180, 100, 184, 114); });
  // body
  ell(c, 120, 180, 56, 52, 170);
  ell(c, 104, 188, 34, 38, 205);          // light chest
  // legs
  rect(c, 86, 210, 19, 32, 160); rect(c, 120, 210, 19, 32, 160); rect(c, 150, 206, 15, 32, 180);
  rect(c, 86, 238, 21, 6, 70); rect(c, 120, 238, 21, 6, 70);   // paws
  ell(c, 120, 247, 70, 4, 175);                                  // shadow
  // head
  ell(c, 108, 104, 56, 46, 160);
  poly(c, [[58, 94], [64, 36], [98, 72]], 140);                  // left ear
  poly(c, [[120, 70], [150, 32], [162, 92]], 120);               // right ear
  poly(c, [[70, 82], [70, 52], [90, 72]], 215);                  // inner ear
  ell(c, 98, 122, 32, 20, 210);                                  // muzzle
  ell(c, 70, 104, 20, 22, 215);                                  // lit cheek
  // eyes
  ell(c, 80, 100, 10, 13, 0); ell(c, 128, 98, 11, 14, 0);
  ell(c, 77, 95, 3, 3, 245); ell(c, 125, 93, 3, 3, 245);
  // nose + mouth
  poly(c, [[97, 114], [108, 114], [102, 121]], 30);
  stroke(c, 60, 3, () => { c.moveTo(102, 121); c.lineTo(102, 127); c.moveTo(94, 129); c.quadraticCurveTo(102, 133, 110, 129); });
  // stripes on the forehead and back
  for (const [x, y] of [[100, 66], [110, 64], [120, 66]]) stroke(c, 90, 4, () => { c.moveTo(x, y); c.lineTo(x - 2, y + 12); });
  for (const y of [148, 160, 172]) stroke(c, 110, 5, () => { c.moveTo(152, y); c.lineTo(174, y + 4); });
  c.restore();
}

/** Browser window with a bar chart under a magnifier. */
export function board(c, W) {
  const u = W / 256; c.save(); c.scale(u, u);
  rect(c, 16, 24, 210, 170, 40); rect(c, 22, 44, 198, 144, 245);
  for (const x of [30, 42, 54]) ell(c, x, 34, 4, 4, 230);
  for (let i = 0; i < 6; i++) { rect(c, 34, 60 + i * 20, 46, 6, 150); rect(c, 170, 60 + i * 20, 40, 6, 150); }
  ell(c, 125, 106, 56, 56, 20); ell(c, 125, 106, 46, 46, 245);
  for (const [x, h] of [[100, 18], [114, 30], [128, 42], [142, 54]]) rect(c, x, 132 - h, 9, h, 20);
  rect(c, 96, 134, 60, 5, 20);
  stroke(c, 20, 18, () => { c.moveTo(166, 148); c.lineTo(218, 204); });
  c.restore();
}

/** An API box and a padlock joined by arrows. */
export function apilock(c, W) {
  const u = W / 256; c.save(); c.scale(u, u); c.translate(0, -58);
  rect(c, 14, 90, 86, 70, 30); rect(c, 20, 104, 74, 50, 245); rect(c, 20, 96, 74, 6, 120);
  stroke(c, 10, 7, () => { c.moveTo(44, 116); c.lineTo(32, 129); c.lineTo(44, 142); c.moveTo(70, 116); c.lineTo(82, 129); c.lineTo(70, 142); c.moveTo(62, 112); c.lineTo(52, 146); });
  stroke(c, 40, 6, () => { c.moveTo(108, 116); c.lineTo(148, 116); c.moveTo(140, 108); c.lineTo(150, 116); c.lineTo(140, 124); c.moveTo(150, 140); c.lineTo(110, 140); c.moveTo(118, 132); c.lineTo(108, 140); c.lineTo(118, 148); });
  stroke(c, 25, 16, () => { c.arc(200, 96, 26, Math.PI, 0); });
  rect(c, 160, 96, 80, 80, 30);
  ell(c, 200, 128, 9, 9, 245); rect(c, 196, 132, 8, 22, 245);
  c.restore();
}

/** An open box with documents and a code tag flying out. */
export function box(c, W) {
  const u = W / 256; c.save(); c.scale(u, u);
  poly(c, [[40, 130], [128, 160], [128, 240], [40, 206]], 70);
  poly(c, [[216, 130], [128, 160], [128, 240], [216, 206]], 30);
  poly(c, [[40, 130], [128, 100], [216, 130], [128, 160]], 200);
  poly(c, [[40, 130], [10, 104], [96, 76], [128, 100]], 120);
  poly(c, [[216, 130], [246, 104], [160, 76], [128, 100]], 90);
  rect(c, 102, 70, 50, 64, 40); rect(c, 106, 74, 42, 56, 245);
  for (let i = 0; i < 4; i++) rect(c, 112, 84 + i * 10, 30, 4, 120);
  rect(c, 170, 26, 38, 48, 40); rect(c, 174, 30, 30, 40, 245);
  c.fillStyle = grey(20); c.font = 'bold 26px monospace'; c.fillText('</>', 42, 58);
  stroke(c, 30, 5, () => { c.moveTo(130, 22); c.lineTo(144, 36); c.moveTo(144, 22); c.lineTo(130, 36); });
  c.restore();
}

/** Small icons for the cards (drawn big, sampled to a small grid). */
export const icons = {
  seal(c, W) { const u = W / 64; c.save(); c.scale(u, u); ell(c, 32, 32, 26, 26, 30); ell(c, 32, 32, 18, 18, 245); stroke(c, 20, 6, () => { c.moveTo(22, 33); c.lineTo(29, 40); c.lineTo(43, 24); }); c.restore(); },
  ask(c, W) { const u = W / 64; c.save(); c.scale(u, u); rect(c, 4, 10, 22, 18, 30); rect(c, 38, 36, 22, 18, 30); stroke(c, 30, 4, () => { c.moveTo(28, 19); c.lineTo(48, 19); c.lineTo(48, 32); c.moveTo(36, 45); c.lineTo(16, 45); c.lineTo(16, 32); }); c.restore(); },
  compare(c, W) { const u = W / 64; c.save(); c.scale(u, u); rect(c, 30, 8, 4, 48, 30); rect(c, 10, 18, 44, 4, 30); poly(c, [[6, 40], [16, 22], [26, 40]], 60); poly(c, [[38, 40], [48, 22], [58, 40]], 60); rect(c, 18, 54, 28, 4, 30); c.restore(); },
  slash(c, W) { const u = W / 64; c.save(); c.scale(u, u); poly(c, [[32, 4], [56, 12], [52, 40], [32, 60], [12, 40], [8, 12]], 30); poly(c, [[32, 12], [48, 18], [45, 38], [32, 52], [19, 38], [16, 18]], 245); stroke(c, 20, 6, () => { c.moveTo(22, 24); c.lineTo(42, 44); c.moveTo(42, 24); c.lineTo(22, 44); }); c.restore(); },
  scan(c, W) { const u = W / 64; c.save(); c.scale(u, u); stroke(c, 20, 6, () => { c.moveTo(8, 22); c.lineTo(8, 8); c.lineTo(22, 8); c.moveTo(42, 8); c.lineTo(56, 8); c.lineTo(56, 22); c.moveTo(56, 42); c.lineTo(56, 56); c.lineTo(42, 56); c.moveTo(22, 56); c.lineTo(8, 56); c.lineTo(8, 42); }); rect(c, 14, 30, 36, 5, 40); c.restore(); },
  coins(c, W) { const u = W / 64; c.save(); c.scale(u, u); for (const y of [44, 34, 24]) { ell(c, 32, y + 6, 22, 9, 30); ell(c, 32, y, 22, 9, 200); } c.restore(); },
  globe(c, W) { const u = W / 64; c.save(); c.scale(u, u); ell(c, 32, 32, 26, 26, 30); ell(c, 32, 32, 21, 21, 245); stroke(c, 30, 3, () => { c.ellipse(32, 32, 10, 21, 0, 0, TAU); c.moveTo(11, 32); c.lineTo(53, 32); c.moveTo(14, 21); c.lineTo(50, 21); c.moveTo(14, 43); c.lineTo(50, 43); }); c.restore(); },
};
