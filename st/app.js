/* 18-Б-5;G · СТ · отчёт-плеер «каталог → чертёж»
   Canvas 2D без зависимостей: рендер IR из data/trace.json,
   после построения — подлёт камеры к участку и последовательная сверка решений. */
(function () {
  'use strict';

  var TRACE_URL = 'data/trace.json';
  var DIFF_URL = 'data/diff.json';
  var METRICS_URL = 'data/metrics.json';

  /* ---------- константы ---------- */

  var CACHE_SCALE = 10;         // px/мм для offscreen-кэша завершённых фаз
  var CACHE_PAD_MM = 12;        // запас вокруг листа
  var FOCUS_WINDOW_MS = 420;    // окно «пера»
  var FOCUS_MAX_OPS = 24;
  var FOCUS_FILL = 0.55;
  var MIN_TEXT_PX = 5.5;
  var TAU_CENTER = 260;
  var TAU_ZOOM = 430;
  var DEAD_ZONE = 0.25;
  var LIVE_ZOOM_W = 200;        // уже этого — рисуем вживую, без кэша (резко)
  var BG = '#0b0e12';
  var MONO = 'ui-monospace, "SF Mono", "JetBrains Mono", Consolas, monospace';

  // пост-ролл: пауза, подлёт камеры, шаг появления маркеров
  var POST = { flyDelay: 300, fly: 950, hold: 1250, step: 120 };

  var CLS = { TP: '#4caf50', FP: '#ff3b30', FN: '#4d9fff' };
  var ORD = { TP: 0, FP: 1, FN: 2 };

  // точки, у которых контроль против эталона нашёл расхождение (кольцо на маркере)
  var ETALON_ISSUE = { 18: 'layer', 20: 'value' };

  /* ---------- данные ---------- */

  var D = null;
  var OPS = [], PHASES = [], LAYERS = [], STYLES = [], LT = {}, CAM = [];
  var RES = [], PHASE_START = [], LIVEOPS = [];
  var DUR = 46000, TOTAL_OPS = 0;
  var SHEET = null, CONTENT = null, CACHE_RECT = null, REVIEW = null;
  var MARKERS = [], MARK_IDX = {}, CLSN = { TP: 0, FP: 0, FN: 0 };

  /* ---------- состояние ---------- */

  var canvas, ctx, cache, cacheCtx, cacheScale;
  var view = { w: 1, h: 1, dpr: 1 };
  var cam = { x: 0, y: 0, w: 1 };
  var t = 0, playing = false, speed = 1, ended = false, ready = false;
  var reviewing = false, reviewAnimated = false, reviewT0 = 0, shown = 0, flyFrom = null;
  var fast = false, reduced = false;
  var lastTs = 0, fpsAvg = 60, frameCount = 0, uiTick = 0, uiPhase = -1;
  var cachePhase = -1;

  /* ---------- скретч-буферы ---------- */

  var segBuf = new Float64Array(512);
  var dashBuf = [];
  var lastDashObj = null, fontState = '';
  var EMPTY_DASH = [];

  var el = {};
  var revealEls = [];

  /* ================= утилиты ================= */

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function smoothstep(x) { x = x < 0 ? 0 : x > 1 ? 1 : x; return x * x * (3 - 2 * x); }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtClock(ms) {
    var s = Math.max(0, ms) / 1000;
    return pad2(Math.floor(s / 60)) + ':' + pad2(Math.floor(s % 60));
  }

  /* ================= подготовка ================= */

  function dashFor(name) {
    var p = LT && LT[name];
    if (!p || p.length < 2) return null;
    var arr = new Float32Array(p.length), pos = 0, anyPos = false;
    for (var i = 0; i < p.length; i++) {
      var v = p[i] > 0 ? p[i] : 0.06;   // нули в CAD-паттерне = точки
      arr[i] = v;
      if (p[i] > 0) { anyPos = true; if (pos === 0 || p[i] < pos) pos = p[i]; }
    }
    if (!anyPos) return null;
    arr.minPos = pos;
    return arr;
  }

  function resolveStyle(li, si) {
    var lay = LAYERS[li] || LAYERS[0];
    var color = lay[1] || '#ffffff';
    var lw = lay[2] > 0 ? lay[2] : 0.09;
    var dash = dashFor(lay[3]);
    if (si >= 0 && si < STYLES.length) {
      var s = STYLES[si];
      if (s[0]) color = s[0];
      if (s[1] > 0) lw = s[1];
      var d2 = dashFor(s[2]);
      if (d2) dash = d2;
    }
    return { color: color, lw: lw, dash: dash };
  }

  function prepare(data) {
    D = data;
    OPS = D.ops || [];
    PHASES = D.phases || [];
    LAYERS = D.layers || [];
    STYLES = D.styles || [];
    LT = D.lt || {};
    DUR = (D.meta && D.meta.duration_ms) || 46000;
    TOTAL_OPS = OPS.length;

    var sh = D.meta.sheet;
    SHEET = { x0: sh[0], y0: sh[1], x1: sh[2], y1: sh[3] };
    SHEET.w = SHEET.x1 - SHEET.x0;
    SHEET.h = SHEET.y1 - SHEET.y0;
    SHEET.cx = (SHEET.x0 + SHEET.x1) / 2;
    SHEET.cy = (SHEET.y0 + SHEET.y1) / 2;

    CACHE_RECT = {
      x0: SHEET.x0 - CACHE_PAD_MM, y0: SHEET.y0 - CACHE_PAD_MM,
      x1: SHEET.x1 + CACHE_PAD_MM, y1: SHEET.y1 + CACHE_PAD_MM
    };

    for (var li = 0; li < LAYERS.length; li++) {
      var row = [];
      for (var si = -1; si < STYLES.length; si++) row[si + 1] = resolveStyle(li, si);
      RES[li] = row;
    }

    // границы содержания (без выбросов вроде x=-546)
    var cx0 = 1e9, cy0 = 1e9, cx1 = -1e9, cy1 = -1e9;
    for (var i = 0; i < OPS.length; i++) {
      var b = OPS[i].b;
      if (b[0] < SHEET.x0 - 30 || b[2] > SHEET.x1 + 290 || b[1] < SHEET.y0 - 30 || b[3] > SHEET.y1 + 30) continue;
      if (b[0] < cx0) cx0 = b[0];
      if (b[1] < cy0) cy0 = b[1];
      if (b[2] > cx1) cx1 = b[2];
      if (b[3] > cy1) cy1 = b[3];
    }
    CONTENT = {
      x0: clamp(cx0, SHEET.x0 - 10, SHEET.x1), y0: clamp(cy0, SHEET.y0 - 10, SHEET.y1),
      x1: clamp(cx1, SHEET.x0, SHEET.x1 + 280), y1: clamp(cy1, SHEET.y0, SHEET.y1 + 10)
    };

    var starts = [], k = 0;
    for (var pi = 0; pi < PHASES.length; pi++) {
      starts[pi] = k;
      while (k < OPS.length && OPS[k].p === pi) k++;
    }
    PHASE_START = starts;

    for (var j = 0; j < OPS.length; j++) {
      var ob = OPS[j].b;
      if (!(ob[0] >= CACHE_RECT.x0 && ob[2] <= CACHE_RECT.x1 &&
            ob[1] >= CACHE_RECT.y0 && ob[3] <= CACHE_RECT.y1)) LIVEOPS.push(j);
    }

    // камера: без дублей по времени и выбросов
    var raw = (D.cam || []).slice().sort(function (a, b) { return a[0] - b[0]; });
    var byT = [], lastT = -1;
    for (var c = 0; c < raw.length; c++) {
      var kf = { t: raw[c][0], x: raw[c][1], y: raw[c][2], w: raw[c][3] };
      if (kf.t <= 0 || kf.t >= DUR - 1) continue;
      if (!(kf.w > 8)) continue;
      if (kf.x < CONTENT.x0 - kf.w * 0.4 || kf.x > CONTENT.x1 + kf.w * 0.4) continue;
      if (kf.y < CONTENT.y0 - kf.w * 0.4 || kf.y > CONTENT.y1 + kf.w * 0.4) continue;
      if (kf.t === lastT) { byT[byT.length - 1] = kf; continue; }
      byT.push(kf); lastT = kf.t;
    }
    CAM = byT;
  }

  /* ---------- маркеры решений ---------- */

  function buildMarkers(rows) {
    var out = [];
    if (!rows || !rows.length) { MARKERS = out; return; }
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (r.class !== 'TP' && r.class !== 'FP' && r.class !== 'FN') continue;
      var p = (r.our_keep && r.our_xy) ? r.our_xy : r.truth_xy;
      if (!p || p.length < 2) continue;
      out.push({
        n: r.n,
        cls: r.class,
        x: p[0],
        y: p[1],
        flag: !!ETALON_ISSUE[r.n]
      });
    }
    out.sort(function (a, b) {
      var oa = ORD[a.cls], ob = ORD[b.cls];
      return oa !== ob ? oa - ob : a.n - b.n;
    });
    MARKERS = out;
    MARK_IDX = {};
    CLSN = { TP: 0, FP: 0, FN: 0 };
    for (i = 0; i < out.length; i++) {
      MARK_IDX[out[i].n] = i + 1;
      CLSN[out[i].cls]++;
    }
  }

  function computeReview() {
    if (!MARKERS.length) {
      REVIEW = { x: SHEET.cx, y: SHEET.cy, w: fitWidth() };
      return;
    }
    var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (var i = 0; i < MARKERS.length; i++) {
      var m = MARKERS[i];
      if (m.x < x0) x0 = m.x;
      if (m.y < y0) y0 = m.y;
      if (m.x > x1) x1 = m.x;
      if (m.y > y1) y1 = m.y;
    }
    var bw = Math.max(x1 - x0, 6), bh = Math.max(y1 - y0, 6);
    var aspect = view.h / Math.max(1, view.w);
    var w = Math.max(bw * 1.4, bh * 1.4 / Math.max(0.2, aspect));
    w = clamp(w, 24, 260);

    var cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    var hw = w / 2, hh = w * aspect / 2;
    if (hw * 2 < CONTENT.x1 - CONTENT.x0) cx = clamp(cx, CONTENT.x0 + hw, CONTENT.x1 - hw);
    else cx = (CONTENT.x0 + CONTENT.x1) / 2;
    if (hh * 2 < CONTENT.y1 - CONTENT.y0) cy = clamp(cy, CONTENT.y0 + hh, CONTENT.y1 - hh);
    else cy = (CONTENT.y0 + CONTENT.y1) / 2;

    REVIEW = { x: cx, y: cy, w: w };
  }

  /* ================= камера ================= */

  function frameH(w) { return w * view.h / view.w; }
  function fitWidth() {
    return Math.max(SHEET.w, SHEET.h * (view.w / view.h)) * 1.15;
  }

  function lerpFrame(a) {
    var e = smoothstep(a.k);
    var lw0 = Math.log(a.w0), lw1 = Math.log(a.w1);
    return {
      x: a.x0 + (a.x1 - a.x0) * e,
      y: a.y0 + (a.y1 - a.y0) * e,
      w: Math.exp(lw0 + (lw1 - lw0) * e)
    };
  }

  function camFrame(tt) {
    var fitW = fitWidth();
    var fit = { x: SHEET.cx, y: SHEET.cy, w: fitW };
    if (!CAM.length) return fit;
    if (tt <= CAM[0].t) {
      return lerpFrame({ x0: fit.x, y0: fit.y, w0: fit.w, x1: CAM[0].x, y1: CAM[0].y, w1: CAM[0].w,
        k: tt / Math.max(1, CAM[0].t) });
    }
    var last = CAM[CAM.length - 1];
    if (tt >= last.t) {
      return lerpFrame({ x0: last.x, y0: last.y, w0: last.w, x1: fit.x, y1: fit.y, w1: fit.w,
        k: (tt - last.t) / Math.max(1, DUR - last.t) });
    }
    for (var i = 0; i < CAM.length - 1; i++) {
      var a = CAM[i], b = CAM[i + 1];
      if (tt >= a.t && tt <= b.t) {
        return lerpFrame({ x0: a.x, y0: a.y, w0: a.w, x1: b.x, y1: b.y, w1: b.w,
          k: (tt - a.t) / Math.max(1, b.t - a.t) });
      }
    }
    return fit;
  }

  function focusBox(ti, idx) {
    if (idx < 0) return null;
    var ph = OPS[idx].p, tmin = ti - FOCUS_WINDOW_MS;
    var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, any = false, n = 0;
    for (var i = idx; i >= 0 && n < FOCUS_MAX_OPS; i--, n++) {
      var op = OPS[i];
      if (op.p !== ph || op.t0 < tmin) break;
      var b = op.b;
      var bx0 = Math.max(b[0], CONTENT.x0), bx1 = Math.min(b[2], CONTENT.x1);
      var by0 = Math.max(b[1], CONTENT.y0), by1 = Math.min(b[3], CONTENT.y1);
      if (bx1 <= bx0) bx1 = bx0;
      if (by1 <= by0) by1 = by0;
      if (bx0 > CONTENT.x1 || bx1 < CONTENT.x0 || by0 > CONTENT.y1 || by1 < CONTENT.y0) continue;
      if (bx0 < x0) x0 = bx0;
      if (by0 < y0) y0 = by0;
      if (bx1 > x1) x1 = bx1;
      if (by1 > y1) y1 = by1;
      any = true;
    }
    return any ? [x0, y0, x1, y1] : null;
  }

  function clampCenter(x, y, w) {
    var hw = w / 2, hh = frameH(w) / 2;
    var minX = CONTENT.x0 + hw * 0.35, maxX = CONTENT.x1 - hw * 0.35;
    var minY = CONTENT.y0 + hh * 0.35, maxY = CONTENT.y1 - hh * 0.35;
    if (minX > maxX) x = (CONTENT.x0 + CONTENT.x1) / 2; else x = clamp(x, minX, maxX);
    if (minY > maxY) y = (CONTENT.y0 + CONTENT.y1) / 2; else y = clamp(y, minY, maxY);
    return { x: x, y: y };
  }

  function camTarget(tt, idx) {
    var fitW = fitWidth();
    if (tt >= DUR) return { x: SHEET.cx, y: SHEET.cy, w: fitW };
    var f = camFrame(tt);
    var box = focusBox(tt, idx);
    var minW = Math.max(72, fitW * 0.24);

    var wPen = f.w, px = f.x, py = f.y;
    if (box) {
      var bw = box[2] - box[0], bh = box[3] - box[1];
      var ext = Math.max(bw, bh, 1.5);
      wPen = clamp(ext / FOCUS_FILL, minW, Math.min(fitW, Math.max(f.w, minW)));
      px = (box[0] + box[2]) / 2;
      py = (box[1] + box[3]) / 2;
    }

    var blend = clamp((fitW * 0.82 - wPen) / (fitW * 0.22), 0, 1);
    var w = wPen + (fitW - wPen) * (1 - blend);
    var x = SHEET.cx + (px - SHEET.cx) * blend;
    var y = SHEET.cy + (py - SHEET.cy) * blend;

    var cc = clampCenter(x, y, w);
    return { x: cc.x, y: cc.y, w: w };
  }

  function applyCam(dtMs) {
    var tg = camTarget(t, activeIdx);
    if (dtMs <= 0) {
      cam.x = tg.x; cam.y = tg.y; cam.w = tg.w;
      return;
    }
    var kz = 1 - Math.exp(-dtMs / TAU_ZOOM);
    cam.w = Math.exp(Math.log(cam.w) + (Math.log(tg.w) - Math.log(cam.w)) * kz);

    var dzx = cam.w / 2 * DEAD_ZONE, dzy = frameH(cam.w) / 2 * DEAD_ZONE;
    var dx = tg.x - cam.x, dy = tg.y - cam.y;
    var gx, gy;
    if (Math.abs(dx) <= dzx) gx = cam.x; else gx = tg.x - (dx > 0 ? dzx : -dzx);
    if (Math.abs(dy) <= dzy) gy = cam.y; else gy = tg.y - (dy > 0 ? dzy : -dzy);
    var kc = 1 - Math.exp(-dtMs / TAU_CENTER);
    cam.x += (gx - cam.x) * kc;
    cam.y += (gy - cam.y) * kc;

    var cc = clampCenter(cam.x, cam.y, cam.w);
    cam.x = cc.x; cam.y = cc.y;
  }

  /* ================= кэш завершённых фаз ================= */

  function initCache() {
    cacheScale = window.innerWidth < 700 ? 6 : CACHE_SCALE;
    cache = document.createElement('canvas');
    cache.width = Math.ceil((CACHE_RECT.x1 - CACHE_RECT.x0) * cacheScale);
    cache.height = Math.ceil((CACHE_RECT.y1 - CACHE_RECT.y0) * cacheScale);
    cacheCtx = cache.getContext('2d');
    cachePhase = -1;
  }

  function resetCache() {
    cacheCtx.setTransform(1, 0, 0, 1, 0, 0);
    cacheCtx.clearRect(0, 0, cache.width, cache.height);
    cachePhase = -1;
  }

  function bakePhase(pi) {
    var from = PHASE_START[pi];
    var to = pi + 1 < PHASES.length ? PHASE_START[pi + 1] : OPS.length;
    if (from === undefined) return;
    cacheCtx.save();
    cacheCtx.setTransform(cacheScale, 0, 0, -cacheScale, -CACHE_RECT.x0 * cacheScale, CACHE_RECT.y1 * cacheScale);
    cacheCtx.lineJoin = 'round';
    cacheCtx.lineCap = 'round';
    for (var i = from; i < to; i++) {
      var op = OPS[i];
      var b = op.b;
      if (!(b[0] >= CACHE_RECT.x0 && b[2] <= CACHE_RECT.x1 && b[1] >= CACHE_RECT.y0 && b[3] <= CACHE_RECT.y1)) continue;
      var g = op.g;
      for (var j = 0; j < g.length; j++) {
        var p = g[j];
        if (p[0] === 0) drawPoly(cacheCtx, p, 1, cacheScale);
        else if (p[0] === 2) drawFill(cacheCtx, p, 1, cacheScale);
      }
    }
    cacheCtx.restore();
  }

  function ensureCache(donePhase) {
    if (donePhase < cachePhase) resetCache();
    for (var i = cachePhase + 1; i <= donePhase; i++) bakePhase(i);
    if (donePhase > cachePhase) cachePhase = donePhase;
  }

  /* ================= примитивы ================= */

  function styleAt(li, si) {
    var row = RES[li] || RES[0];
    return row[si + 1] || row[0];
  }

  function applyDash(c, dash, ppm) {
    if (!dash) {
      if (lastDashObj !== null) { c.setLineDash(EMPTY_DASH); lastDashObj = null; }
      return;
    }
    if (lastDashObj === dash) return;
    lastDashObj = dash;
    var n = dash.length;
    var sc = 1;
    var minpx = dash.minPos * ppm;
    if (minpx < 0.7) sc = Math.min(6, 0.7 / Math.max(minpx, 0.0001));
    if (dashBuf.length !== n) dashBuf.length = n;
    for (var i = 0; i < n; i++) dashBuf[i] = dash[i] * sc;
    c.setLineDash(dashBuf);
  }

  function drawPoly(c, prim, k, ppm) {
    var st = styleAt(prim[1], prim[2]);
    var flat = prim[5];
    var n = flat.length >> 1;
    if (n < 2) return;
    var closed = prim[3] && n > 2;
    c.strokeStyle = st.color;
    var lw = Math.max(0.55 / ppm, st.lw);
    c.lineWidth = lw;
    applyDash(c, st.dash, ppm);

    c.beginPath();
    if (k >= 1) {
      c.moveTo(flat[0], flat[1]);
      for (var i = 2; i < flat.length; i += 2) c.lineTo(flat[i], flat[i + 1]);
      if (closed) c.closePath();
      c.stroke();
      return;
    }
    var nseg = closed ? n : n - 1;
    if (nseg + 1 > segBuf.length) segBuf = new Float64Array(nseg + 64);
    var total = 0, s;
    for (s = 0; s < nseg; s++) {
      var ai = s * 2, bi = ((s + 1) % n) * 2;
      var dx = flat[bi] - flat[ai], dy = flat[bi + 1] - flat[ai + 1];
      var len = Math.sqrt(dx * dx + dy * dy);
      segBuf[s] = len;
      total += len;
    }
    if (total <= 0) return;
    var target = k * total, acc = 0;
    c.moveTo(flat[0], flat[1]);
    for (s = 0; s < nseg; s++) {
      var a2 = s * 2, b2 = ((s + 1) % n) * 2;
      if (acc + segBuf[s] <= target) {
        c.lineTo(flat[b2], flat[b2 + 1]);
        acc += segBuf[s];
      } else {
        var f = (target - acc) / segBuf[s];
        f = f < 0 ? 0 : f > 1 ? 1 : f;
        c.lineTo(flat[a2] + (flat[b2] - flat[a2]) * f, flat[a2 + 1] + (flat[b2 + 1] - flat[a2 + 1]) * f);
        break;
      }
    }
    c.stroke();
  }

  function drawFill(c, prim, k, ppm) {
    var st = styleAt(prim[1], prim[2]);
    var rings = prim[3];
    c.fillStyle = st.color;
    if (k < 1) c.globalAlpha = k;
    for (var r = 0; r < rings.length; r++) {
      var ring = rings[r];
      if (ring.length < 6) continue;
      c.beginPath();
      c.moveTo(ring[0], ring[1]);
      for (var i = 2; i < ring.length; i += 2) c.lineTo(ring[i], ring[i + 1]);
      c.closePath();
      c.fill();
    }
    if (k < 1) c.globalAlpha = 1;
  }

  function hAlignOf(ha) {
    if (ha === 1 || ha === 5) return 'center';
    if (ha === 2) return 'right';
    if (ha === 6) return 'right';
    if (ha === 8) return 'center';
    if (ha === 9) return 'right';
    return 'left';
  }

  function vAlignOf(va) {
    if (va === 1) return 'bottom';
    if (va === 2) return 'middle';
    if (va === 3) return 'top';
    return 'alphabetic';
  }

  function drawText(c, prim, alpha, ppm, W, H) {
    var h = prim[5];
    if (!(h > 0)) return;
    var size = h * ppm;
    if (size < MIN_TEXT_PX) return;
    var txt = prim[9];
    if (!txt) return;
    var sx = (prim[3] - cam.x) * ppm + W / 2;
    var sy = (cam.y - prim[4]) * ppm + H / 2;
    if (sx < -200 || sx > W + 200 || sy < -60 || sy > H + 60) return;

    var st = styleAt(prim[1], prim[2]);
    var px = size > 400 ? 400 : size;
    var fs = 'px "Roboto Condensed", "Arial Narrow", Arial, sans-serif';
    var fstr = (px === Math.round(px) ? px : px.toFixed(1)) + fs;
    if (fstr !== fontState) { c.font = fstr; fontState = fstr; }
    c.fillStyle = st.color;
    c.textAlign = hAlignOf(prim[7]);
    c.textBaseline = vAlignOf(prim[8]);
    var rot = prim[6] || 0;
    if (alpha < 1) {
      c.globalAlpha = alpha;
      sy += (1 - alpha) * 2;
    }
    if (rot) {
      c.save();
      c.translate(sx, sy);
      c.rotate(-rot * Math.PI / 180);
      c.fillText(txt, 0, 0);
      c.restore();
    } else {
      c.fillText(txt, sx, sy);
    }
    if (alpha < 1) c.globalAlpha = 1;
  }

  /* ================= маркеры на плане ================= */

  function drawMarkers() {
    if (!shown || !MARKERS.length) return;
    var W = view.w, H = view.h, ppm = W / cam.w;
    var r = clamp(W / 98, 6, 11);
    var fs = Math.max(9, Math.round(r * 1.12));
    var items = [], i, j;

    for (i = 0; i < shown && i < MARKERS.length; i++) {
      var m = MARKERS[i];
      var sx = (m.x - cam.x) * ppm + W / 2;
      var sy = (cam.y - m.y) * ppm + H / 2;
      if (sx < -30 || sx > W + 30 || sy < -30 || sy > H + 30) continue;
      items.push({ m: m, sx: sx, sy: sy, bx: sx, by: sy });
    }
    if (!items.length) return;

    // бейджи не должны слипаться: расталкиваем, точка остаётся на месте
    var minD = r * 2 + 3;
    for (var pass = 0; pass < 24; pass++) {
      var hit = false;
      for (i = 0; i < items.length; i++) {
        for (j = i + 1; j < items.length; j++) {
          var a = items[i], b = items[j];
          var dx = b.bx - a.bx, dy = b.by - a.by;
          var d2 = dx * dx + dy * dy;
          if (d2 >= minD * minD) continue;
          var d = Math.sqrt(d2), ux, uy;
          if (d < 0.001) {
            var ang = i * 2.399 + j * 1.13;
            ux = Math.cos(ang); uy = Math.sin(ang); d = 0.001;
          } else { ux = dx / d; uy = dy / d; }
          var push = (minD - d) * 0.5;
          a.bx -= ux * push; a.by -= uy * push;
          b.bx += ux * push; b.by += uy * push;
          hit = true;
        }
      }
      if (!hit) break;
    }

    for (i = 0; i < items.length; i++) {
      var it = items[i];
      var ddx = it.bx - it.sx, ddy = it.by - it.sy;
      var dd = Math.sqrt(ddx * ddx + ddy * ddy);
      if (dd > 34) { it.bx = it.sx + ddx / dd * 34; it.by = it.sy + ddy / dd * 34; }
      it.bx = clamp(it.bx, r + 4, W - r - 4);
      it.by = clamp(it.by, r + 4, H - r - 4);
    }

    ctx.setLineDash(EMPTY_DASH);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    for (i = 0; i < items.length; i++) {
      it = items[i];
      var col = CLS[it.m.cls] || '#ffffff';
      var ox = it.bx - it.sx, oy = it.by - it.sy;
      var off = Math.sqrt(ox * ox + oy * oy);

      if (off > 2) {
        ctx.strokeStyle = col;
        ctx.globalAlpha = 0.4;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(it.sx, it.sy);
        ctx.lineTo(it.bx, it.by);
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(it.sx, it.sy, 1.7, 0, 6.2832);
        ctx.fillStyle = col;
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(it.bx, it.by, r, 0, 6.2832);
      ctx.fillStyle = 'rgba(8,11,14,0.87)';
      ctx.fill();

      if (i === items.length - 1 && shown < MARKERS.length) {
        ctx.shadowColor = col;
        ctx.shadowBlur = 10;
      }
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.7;
      ctx.stroke();
      ctx.shadowBlur = 0;

      if (it.m.flag) {
        ctx.setLineDash([2.5, 2.5]);
        ctx.strokeStyle = 'rgba(255,179,71,0.85)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(it.bx, it.by, r + 3.6, 0, 6.2832);
        ctx.stroke();
        ctx.setLineDash(EMPTY_DASH);
      }

      ctx.fillStyle = col;
      ctx.font = '600 ' + fs + 'px ' + MONO;
      ctx.fillText(String(it.m.n), it.bx, it.by + 0.5);
    }
  }

  /* ================= рендер ================= */

  function render() {
    if (!ready) return;
    var W = view.w, H = view.h, dpr = view.dpr;
    var ppm = W / cam.w;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);

    var live = cam.w <= LIVE_ZOOM_W;

    if (!live && cachePhase >= 0) {
      var sc = ppm * dpr / cacheScale;
      var dx = (CACHE_RECT.x0 - cam.x) * ppm * dpr + W * dpr / 2;
      var dy = (cam.y - CACHE_RECT.y1) * ppm * dpr + H * dpr / 2;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cache, dx, dy, cache.width * sc, cache.height * sc);
    }

    ctx.setTransform(dpr * ppm, 0, 0, -dpr * ppm, dpr * (W / 2 - cam.x * ppm), dpr * (H / 2 + cam.y * ppm));
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    lastDashObj = null;

    var vx0 = cam.x - W / (2 * ppm), vx1 = cam.x + W / (2 * ppm);
    var vy0 = cam.y - H / (2 * ppm), vy1 = cam.y + H / (2 * ppm);

    var from = live ? 0 : (PHASE_START[activePhase] || 0);
    var i, op, b, k;

    for (i = from; i <= activeIdx; i++) {
      op = OPS[i];
      b = op.b;
      if (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1) continue;
      k = t >= op.t1 ? 1 : (op.t1 > op.t0 ? (t - op.t0) / (op.t1 - op.t0) : 1);
      if (k <= 0) continue;
      var g = op.g;
      for (var j = 0; j < g.length; j++) {
        var p = g[j];
        if (p[0] === 0) drawPoly(ctx, p, k, ppm);
        else if (p[0] === 2) drawFill(ctx, p, k, ppm);
      }
    }

    if (!live) {
      for (i = 0; i < LIVEOPS.length; i++) {
        var oi = LIVEOPS[i];
        if (oi >= from) break;
        op = OPS[oi];
        if (op.t0 > t) continue;
        b = op.b;
        if (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1) continue;
        var g2 = op.g;
        for (var j2 = 0; j2 < g2.length; j2++) {
          var p2 = g2[j2];
          if (p2[0] === 0) drawPoly(ctx, p2, 1, ppm);
          else if (p2[0] === 2) drawFill(ctx, p2, 1, ppm);
        }
      }
    }

    // тексты — в экранном пространстве, всегда резкие
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    lastDashObj = null;
    for (i = 0; i <= activeIdx; i++) {
      op = OPS[i];
      b = op.b;
      if (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1) continue;
      var g3 = op.g;
      var hasText = false;
      for (var q = 0; q < g3.length; q++) if (g3[q][0] === 1) { hasText = true; break; }
      if (!hasText) continue;
      var kk = t >= op.t1 ? 1 : (op.t1 > op.t0 ? (t - op.t0) / (op.t1 - op.t0) : 1);
      if (kk <= 0) continue;
      for (var j3 = 0; j3 < g3.length; j3++) {
        if (g3[j3][0] === 1) drawText(ctx, g3[j3], kk, ppm, W, H);
      }
    }
    fontState = '';
    ctx.globalAlpha = 1;

    drawMarkers();
  }

  /* ================= индексация времени ================= */

  function opIndexAt(time) {
    var lo = 0, hi = OPS.length - 1, res = -1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (OPS[mid].t0 <= time) { res = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return res;
  }

  function phaseAt(time) {
    var lo = 0, hi = PHASES.length - 1, res = 0;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (PHASES[mid].t0 <= time) { res = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return res;
  }

  /* ================= интерфейс ================= */

  var activeIdx = -1, activePhase = 0;

  function buildUI() {
    el.mode = document.getElementById('mode');
    el.phase = document.getElementById('phase');
    el.mcount = document.getElementById('mcount');
    el.prog = document.getElementById('prog');
    el.loader = document.getElementById('loader');
    el.loaderText = document.getElementById('loader-text');
    el.tl = document.getElementById('timeline');
    el.played = document.getElementById('tl-played');
    el.ticks = document.getElementById('tl-ticks');
    el.head = document.getElementById('tl-head');
    el.labels = document.getElementById('tl-labels');
    el.clock = document.getElementById('clock');
    el.play = document.getElementById('btn-play');
    el.restart = document.getElementById('btn-restart');
    el.speeds = document.getElementById('speeds');
    el.stage = document.getElementById('stage-body');

    el.ticks.textContent = '';
    el.labels.textContent = '';
    el.tickEls = [];
    el.labelEls = [];
    for (var i = 0; i < PHASES.length; i++) {
      var ph = PHASES[i];
      var tick = document.createElement('i');
      tick.style.left = (ph.t0 / DUR * 100) + '%';
      el.ticks.appendChild(tick);
      el.tickEls.push(tick);
      var lb = document.createElement('span');
      lb.textContent = pad2(i + 1);
      lb.style.left = (((ph.t0 + ph.t1) / 2) / DUR * 100) + '%';
      el.labels.appendChild(lb);
      el.labelEls.push(lb);
    }
    el.tl.setAttribute('aria-valuemax', String(Math.round(DUR / 1000)));
    el.clock.textContent = '00:00 / ' + fmtClock(DUR);

    if (D.meta && D.meta.built) {
      var bt = String(D.meta.built);
      var node = document.getElementById('built');
      if (node && bt.length >= 16) {
        node.textContent = bt.slice(8, 10) + '.' + bt.slice(5, 7) + '.' + bt.slice(0, 4) + ' ' + bt.slice(11, 16);
      }
    }
  }

  function updateUI() {
    if (!ready) return;
    var ph = PHASES[activePhase] || { title: '' };

    if (reviewing) {
      el.mode.textContent = 'сверка';
      el.mode.classList.add('is-review');
      el.phase.textContent = 'TP ' + CLSN.TP + ' · FP ' + CLSN.FP + ' · FN ' + CLSN.FN;
    } else {
      el.mode.textContent = 'построение';
      el.mode.classList.remove('is-review');
      el.phase.textContent = pad2(activePhase + 1) + ' · ' + (ph.title || '');
    }

    var pct = (t / DUR) * 100;
    el.played.style.width = pct + '%';
    el.head.style.left = pct + '%';
    el.prog.style.width = pct + '%';
    el.clock.textContent = fmtClock(t) + ' / ' + fmtClock(DUR);

    for (var pi = 0; pi < PHASES.length; pi++) {
      var tk = t >= PHASES[pi].t0 ? 'is-done' : '';
      if (el.tickEls[pi].className !== tk) el.tickEls[pi].className = tk;
      var lc = pi === activePhase ? 'is-cur' : '';
      if (el.labelEls[pi].className !== lc) el.labelEls[pi].className = lc;
    }

    el.play.innerHTML = playing ? '&#10074;&#10074;' : '&#9654;';
    el.play.setAttribute('aria-label', playing ? 'Пауза' : 'Пуск');
    el.play.setAttribute('title', playing ? 'Пауза (Space)' : 'Пуск (Space)');
  }

  /* ================= сверка ================= */

  function applyReveal() {
    for (var i = 0; i < revealEls.length; i++) {
      var r = revealEls[i];
      var on = r.all ? shown >= MARKERS.length : (r.need > 0 && shown >= r.need);
      if (r.on !== on) {
        r.on = on;
        r.el.classList.toggle('is-lit', on);
      }
    }
    if (el.mcount) {
      el.mcount.textContent = reviewing ? ('маркеры ' + shown + ' / ' + MARKERS.length) : '';
    }
  }

  function collectRevealEls() {
    var nodes = document.querySelectorAll('#diff-rows [data-n], #ctl [data-n], #ctl [data-all]');
    revealEls = [];
    for (var i = 0; i < nodes.length; i++) {
      revealEls.push({
        el: nodes[i],
        need: MARK_IDX[nodes[i].getAttribute('data-n')] || 0,
        all: nodes[i].hasAttribute('data-all'),
        on: false
      });
    }
    applyReveal();
  }

  function startReview(animate) {
    reviewing = true;
    reviewAnimated = !!animate;
    reviewT0 = (window.performance && performance.now) ? performance.now() : Date.now();
    flyFrom = { x: cam.x, y: cam.y, w: cam.w };
    if (!animate) {
      cam.x = REVIEW.x; cam.y = REVIEW.y; cam.w = REVIEW.w;
      shown = MARKERS.length;
    } else {
      shown = 0;
    }
    applyReveal();
    updateUI();
  }

  function updateReview(now) {
    if (!reviewing) return;
    var el2 = now - reviewT0;

    if (reviewAnimated) {
      var k = smoothstep(clamp((el2 - POST.flyDelay) / POST.fly, 0, 1));
      if (k < 1) {
        cam.x = flyFrom.x + (REVIEW.x - flyFrom.x) * k;
        cam.y = flyFrom.y + (REVIEW.y - flyFrom.y) * k;
        cam.w = Math.exp(Math.log(flyFrom.w) + (Math.log(REVIEW.w) - Math.log(flyFrom.w)) * k);
      } else {
        cam.x = REVIEW.x; cam.y = REVIEW.y; cam.w = REVIEW.w;
      }
    } else {
      cam.x = REVIEW.x; cam.y = REVIEW.y; cam.w = REVIEW.w;
    }

    var n = el2 < POST.hold ? 0 : Math.min(MARKERS.length, Math.floor((el2 - POST.hold) / POST.step) + 1);
    if (n !== shown) {
      shown = n;
      applyReveal();
    }
  }

  /* ================= плеер ================= */

  function setTime(nt, instantCam) {
    t = clamp(nt, 0, DUR);
    activeIdx = opIndexAt(t);
    activePhase = phaseAt(t);
    ended = t >= DUR;

    if (ended) {
      if (!reviewing || reviewAnimated) startReview(false);
    } else if (reviewing) {
      reviewing = false;
      reviewAnimated = false;
      shown = 0;
      applyReveal();
    }
    if (!reviewing && instantCam) applyCam(0);

    updateUI();
    render();
  }

  function showLoader(on, msg, isError) {
    if (!el.loader) return;
    el.loader.classList.toggle('is-hidden', !on);
    el.loader.classList.toggle('is-error', !!isError);
    if (msg && el.loaderText) el.loaderText.textContent = msg;
  }

  function seek(nt) {
    var wasPlaying = playing;
    setTime(nt, false);
    if (wasPlaying && !ended) playing = true;
  }

  function play() {
    if (ended || t >= DUR) { restart(); return; }
    playing = true;
    lastTs = 0;
    updateUI();
  }

  function pause() { playing = false; updateUI(); }
  function toggle() { if (playing) pause(); else play(); }

  function restart() {
    setTime(0, true);
    playing = true;
    ended = false;
    lastTs = 0;
    updateUI();
  }

  /* ================= цикл ================= */

  function loop(ts) {
    var dt = lastTs ? ts - lastTs : 16;
    if (dt > 200) dt = 200;
    if (dt < 0) dt = 0;
    lastTs = ts;
    if (dt > 0) fpsAvg = fpsAvg * 0.9 + (1000 / dt) * 0.1;

    if (playing) {
      t += dt * speed;
      if (t >= DUR) {
        t = DUR;
        playing = false;
        ended = true;
        startReview(true);
      }
      activeIdx = opIndexAt(t);
      activePhase = phaseAt(t);
    }

    ensureCache(activePhase - 1);

    if (reviewing) updateReview(ts);
    else applyCam(dt);

    render();
    if ((uiTick++ & 1) === 0) updateUI();
    frameCount++;
    requestAnimationFrame(loop);
  }

  /* ================= размеры ================= */

  function resize() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = Math.max(1, el.stage.clientWidth);
    var h = Math.max(1, el.stage.clientHeight);
    view.w = w; view.h = h; view.dpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    if (!ready) return;

    computeReview();
    if (reviewing && !reviewAnimated) { cam.x = REVIEW.x; cam.y = REVIEW.y; cam.w = REVIEW.w; }
    cam.w = clamp(cam.w, 20, fitWidth() * 3);
    render();
  }

  /* ================= события ================= */

  function bindEvents() {
    el.play.addEventListener('click', toggle);
    el.restart.addEventListener('click', restart);

    el.speeds.addEventListener('click', function (e) {
      var b = e.target.closest('.spd');
      if (!b) return;
      speed = parseFloat(b.getAttribute('data-speed')) || 1;
      var all = el.speeds.querySelectorAll('.spd');
      for (var i = 0; i < all.length; i++) all[i].classList.toggle('is-on', all[i] === b);
    });

    var dragging = false;
    function tlSeek(e) {
      var r = el.tl.getBoundingClientRect();
      var x = clamp((e.clientX - r.left) / Math.max(1, r.width), 0, 1);
      var nt = x * DUR;
      if (nt >= DUR - 1) { setTime(DUR, true); return; }
      setTime(nt, false);
    }
    el.tl.addEventListener('pointerdown', function (e) {
      dragging = true;
      if (el.tl.setPointerCapture) el.tl.setPointerCapture(e.pointerId);
      tlSeek(e);
    });
    el.tl.addEventListener('pointermove', function (e) { if (dragging) tlSeek(e); });
    el.tl.addEventListener('pointerup', function () { dragging = false; });
    el.tl.addEventListener('pointercancel', function () { dragging = false; });

    window.addEventListener('keydown', function (e) {
      if (e.target && /INPUT|SELECT|TEXTAREA/.test(e.target.tagName)) return;
      if (e.code === 'Space') { e.preventDefault(); toggle(); }
      else if (e.code === 'ArrowLeft') { e.preventDefault(); seek(t - (e.shiftKey ? 10000 : 2000)); }
      else if (e.code === 'ArrowRight') { e.preventDefault(); seek(t + (e.shiftKey ? 10000 : 2000)); }
      else if (e.code === 'Home') { e.preventDefault(); seek(0); }
      else if (e.code === 'End') { e.preventDefault(); seek(DUR); }
      else if (e.key === 'r' || e.key === 'R' || e.key === 'к' || e.key === 'К') { restart(); }
    });

    window.addEventListener('resize', resize);
    window.addEventListener('orientationchange', resize);
  }

  /* ================= отчёт ================= */

  function renderDiff(rows) {
    var wrap = document.getElementById('diff-rows');
    if (!wrap) return;
    var list = [];
    for (var i = 0; i < (rows || []).length; i++) {
      var r = rows[i];
      if (r.class === 'FP' || r.class === 'FN') list.push(r);
    }
    list.sort(function (a, b) { return a.n - b.n; });

    wrap.textContent = '';
    for (var j = 0; j < list.length; j++) {
      var row = document.createElement('div');
      row.className = 'drow';
      row.setAttribute('data-n', String(list[j].n));

      var n = document.createElement('span');
      n.className = 'dn';
      n.textContent = pad2(list[j].n);

      var tag = document.createElement('span');
      tag.className = 'dtag ' + list[j].class.toLowerCase();
      tag.textContent = list[j].class === 'FP' ? 'лишний' : 'пропуск';
      tag.title = list[j].class;

      var why = document.createElement('span');
      why.className = 'dr';
      why.textContent = list[j].reason || '';

      row.appendChild(n);
      row.appendChild(tag);
      row.appendChild(why);
      wrap.appendChild(row);
    }
    var cnt = document.getElementById('diff-count');
    if (cnt) cnt.textContent = String(list.length);
    collectRevealEls();
  }

  function setVerdict(id, verdict) {
    var box = document.getElementById(id);
    if (!box || !verdict) return;
    var tag = box.querySelector('.tag');
    if (tag) tag.textContent = verdict;
    box.classList.toggle('ok', verdict === 'PASS');
    box.classList.toggle('bad', verdict !== 'PASS');
  }

  function applyMetrics(m) {
    if (!m) return;
    var d = m.decisions || {}, p = m.pipeline || {}, c = m.control_etalon || {};
    var sp = c.spot_heights || {};
    var meta = (D && D.meta) || {};
    var stats = meta.stats || {};

    var map = {
      placed: d.placed, owner: d.owner,
      tp: d.tp, tp2: d.tp, fp: d.fp, fn: d.fn, tn: d.tn,
      agreement: d.agreement != null ? (d.agreement * 100).toFixed(1) : null,
      precision: d.precision != null ? (d.precision * 100).toFixed(1) : null,
      recall: d.recall != null ? (d.recall * 100).toFixed(1) : null,
      median: d.pos_median_m != null ? Number(d.pos_median_m).toFixed(2) : null,
      p95: d.pos_p95_m != null ? Number(d.pos_p95_m).toFixed(2) : null,
      max: d.pos_max_m != null ? Number(d.pos_max_m).toFixed(2) : null,
      layer_ok: d.layer_ok,
      ops: stats.ops, dur: (DUR / 1000).toFixed(1),
      norm_critical: p.norm_critical, inserted: p.inserted,
      perf: p.perf_s && p.perf_s.total != null ? Number(p.perf_s.total).toFixed(1) : null,
      critical: c.critical, matched: sp.matched_correct, etalon_total: sp.etalon_total
    };

    var nodes = document.querySelectorAll('[data-k]');
    for (var i = 0; i < nodes.length; i++) {
      var k = nodes[i].getAttribute('data-k');
      if (map[k] !== null && map[k] !== undefined) nodes[i].textContent = String(map[k]);
    }

    setVerdict('v-accept', p.verdict);
    setVerdict('v-control', c.verdict);

    var bd = c.block_diff || [];
    var bw = document.getElementById('blocks');
    if (bw && bd.length) {
      bw.textContent = '';
      for (var j = 0; j < bd.length; j++) {
        var m2 = /^(\d+)\s+(\S+)/.exec(bd[j].layer || '');
        var cell = document.createElement('div');
        var name = document.createElement('span');
        name.className = 'lname';
        name.textContent = m2 ? (m2[1] + ' ' + m2[2]) : (bd[j].layer || '');
        var val = document.createElement('span');
        val.className = 'd';
        val.textContent = bd[j].etalon + ' → ' + bd[j].file;
        cell.appendChild(name);
        cell.appendChild(val);
        bw.appendChild(cell);
      }
    }
  }

  /* ================= старт ================= */

  function start(data) {
    prepare(data);

    canvas = document.getElementById('stage');
    ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('canvas 2d недоступен');
    ctx.imageSmoothingEnabled = true;

    buildUI();
    bindEvents();
    initCache();

    ready = true;
    resize();

    activePhase = 0;
    activeIdx = opIndexAt(0);
    cam.w = fitWidth(); cam.x = SHEET.cx; cam.y = SHEET.cy;
    setTime(0, true);

    reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

    window.__st = {
      seek: function (ms) { setTime(ms, true); },
      play: play, pause: pause, restart: restart,
      final: function () { setTime(DUR, true); },
      markers: function () { return MARKERS; },
      state: function () {
        return {
          ready: ready, t: t, playing: playing, ended: ended, reviewing: reviewing,
          duration: DUR, ops: TOTAL_OPS, phase: activePhase,
          markers: shown, markersTotal: MARKERS.length,
          cam: { x: cam.x, y: cam.y, w: cam.w },
          review: REVIEW, view: { w: view.w, h: view.h, dpr: view.dpr },
          cachePhase: cachePhase, fps: fpsAvg
        };
      }
    };

    if (fast || reduced) {
      // финальный кадр без анимации: всё построено, маркеры на месте
      showLoader(true, 'готовим финальный кадр…');
      ensureCache(PHASES.length - 1);
      t = DUR;
      activeIdx = OPS.length - 1;
      activePhase = PHASES.length - 1;
      ended = true;
      startReview(false);
      updateUI();
      render();
      showLoader(false);
    } else {
      showLoader(false);
      playing = true;
      lastTs = 0;
      requestAnimationFrame(loop);
    }
  }

  function boot() {
    el.loader = document.getElementById('loader');
    el.loaderText = document.getElementById('loader-text');

    var q = /[?&]fast=1\b/.test(location.search);
    fast = q || /[?&]final=1\b/.test(location.search);

    var pTrace = fetch(TRACE_URL).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
    var pDiff = fetch(DIFF_URL).then(function (r) {
      return r.ok ? r.json() : null;
    }).catch(function () { return null; });
    var pMetrics = fetch(METRICS_URL).then(function (r) {
      return r.ok ? r.json() : null;
    }).catch(function () { return null; });

    Promise.all([pTrace, pDiff, pMetrics]).then(function (res) {
      var data = res[0], diff = res[1], metrics = res[2];
      if (!data || data.v !== 1) throw new Error('неизвестная схема данных: v=' + (data && data.v));
      if (diff && diff.rows) buildMarkers(diff.rows);
      start(data);
      applyMetrics(metrics);
      renderDiff(diff && diff.rows ? diff.rows : []);
    }).catch(function (err) {
      var hint = location.protocol === 'file:'
        ? 'fetch не работает по file:// — запусти локальный сервер: python -m http.server 8788'
        : String((err && err.message) || err);
      showLoader(true, 'не удалось загрузить прогон: ' + hint, true);
      if (window.console && console.warn) console.warn('[st] load failed:', hint);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
