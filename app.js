/* 18-Б-5 · плеер журнала построения планшета
   Canvas 2D, без зависимостей. Рендер IR из data/trace.json,
   проигрывание по абсолютным t0/t1, камера по keyframes + слежение за пером. */
(function () {
  'use strict';

  var DATA_URL = 'data/trace.json';

  /* ---------- константы ---------- */
  var CACHE_SCALE = 10;         // px/мм для offscreen-кэша завершённых фаз
  var CACHE_PAD_MM = 12;        // запас вокруг листа, попадающий в кэш
  var FOCUS_WINDOW_MS = 420;    // окно «пера» для кадра слежения
  var FOCUS_MAX_OPS = 24;
  var FOCUS_FILL = 0.55;        // содержимое занимает ~55% кадра при слежении
  var MIN_TEXT_PX = 6;          // меньше — не рисуем (каша)
  var TAU_CENTER = 260;         // мс, сглаживание центра (из плана)
  var TAU_ZOOM = 430;           // мс, сглаживание зума (в лог-пространстве)
  var DEAD_ZONE = 0.25;         // доля полуширины кадра
  var BG = '#0b0e12';

  /* ---------- данные ---------- */
  var D, OPS, PHASES, LAYERS, STYLES, LT, CAM;
  var RES = [];                 // RES[li][si+1] -> {color, lw, dash}
  var DUR = 72000;
  var SHEET, CONTENT, CACHE_RECT;
  var PHASE_START = [];         // первый индекс операции фазы
  var LIVEOPS = [];             // операции вне кэша (рисуются всегда вживую)
  var TOTAL_OPS = 0;

  /* ---------- состояние плеера ---------- */
  var t = 0, playing = false, speed = 1, ended = false, ready = false;
  var speedBeforeSeek = 1;
  var cam = { x: 0, y: 0, w: 0 };
  var view = { w: 1, h: 1, dpr: 1 };
  var activeIdx = -1, activePhase = 0;
  var cachePhase = -1;
  var reduced = false;
  var lastTs = 0, fpsAvg = 60, frameCount = 0;

  /* ---------- canvas ---------- */
  var canvas, ctx, cache, cacheCtx, cacheScale;

  /* ---------- скретч-буферы (без аллокаций в кадре) ---------- */
  var segBuf = new Float64Array(512);
  var dashBuf = [];
  var dashState = null;
  var fontState = '';
  var lastDashObj = null;

  /* ================= утилиты ================= */

  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function smoothstep(x) { x = x < 0 ? 0 : x > 1 ? 1 : x; return x * x * (3 - 2 * x); }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtClock(ms) {
    var s = Math.max(0, ms) / 1000;
    var m = Math.floor(s / 60);
    return pad2(m) + ':' + pad2(Math.floor(s % 60));
  }
  function fmtTime(ms) {
    var s = Math.max(0, ms) / 1000;
    return pad2(Math.floor(s / 60)) + ':' + pad2(Math.floor(s % 60)) + '.' + Math.floor((s * 10) % 10);
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;';
    });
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
    if (!anyPos) return null;           // паттерн из нулей = сплошная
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
    OPS = D.ops;
    PHASES = D.phases;
    LAYERS = D.layers;
    STYLES = D.styles || [];
    LT = D.lt || {};
    DUR = D.meta.duration_ms || 72000;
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

    // стили: li x (si+1)
    for (var li = 0; li < LAYERS.length; li++) {
      var row = [];
      for (var si = -1; si < STYLES.length; si++) row[si + 1] = resolveStyle(li, si);
      RES[li] = row;
    }

    // границы содержания (для ограничения камеры) — без выбросов вроде x=-546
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

    // операции по фазам + флаг «не влезает в кэш»
    var starts = [], k = 0;
    for (var pi = 0; pi < PHASES.length; pi++) {
      starts[pi] = k;
      while (k < OPS.length && OPS[k].p === pi) k++;
    }
    PHASE_START = starts;
    // на случай фаз без операций или хвоста
    if (starts.length && k < OPS.length) starts.push(k);

    for (var j = 0; j < OPS.length; j++) {
      var ob = OPS[j].b;
      if (!(ob[0] >= CACHE_RECT.x0 && ob[2] <= CACHE_RECT.x1 &&
            ob[1] >= CACHE_RECT.y0 && ob[3] <= CACHE_RECT.y1)) LIVEOPS.push(j);
    }

    // камера: убираем дубли по времени (последний побеждает) и выбросы
    var raw = (D.cam || []).slice().sort(function (a, b) { return a[0] - b[0]; });
    var byT = [], lastT = -1;
    for (var c = 0; c < raw.length; c++) {
      var kf = { t: raw[c][0], x: raw[c][1], y: raw[c][2], w: raw[c][3] };
      if (kf.t <= 0 || kf.t >= DUR - 1) continue;             // край = фит-кадр
      if (!(kf.w > 8)) continue;
      if (kf.x < CONTENT.x0 - kf.w * 0.4 || kf.x > CONTENT.x1 + kf.w * 0.4) continue;  // выброс
      if (kf.y < CONTENT.y0 - kf.w * 0.4 || kf.y > CONTENT.y1 + kf.w * 0.4) continue;
      if (kf.t === lastT) { byT[byT.length - 1] = kf; continue; }  // дубль по t
      byT.push(kf); lastT = kf.t;
    }
    CAM = byT;
  }

  /* ================= камера ================= */

  function frameH(w) { return w * view.h / view.w; }
  function fitWidth() {
    return Math.max(SHEET.w, SHEET.h * (view.w / view.h)) * 1.15;
  }

  function lerpFrame(a, k) {
    // a: {x0,y0,w0,x1,y1,w1,k}
    var e = smoothstep(a.k);
    var lw0 = Math.log(a.w0), lw1 = Math.log(a.w1);
    return {
      x: a.x0 + (a.x1 - a.x0) * e,
      y: a.y0 + (a.y1 - a.y0) * e,
      w: Math.exp(lw0 + (lw1 - lw0) * e)
    };
  }

  // контекстный кадр из keyframes
  function camFrame(tt) {
    var fitW = fitWidth();
    var fit = { x: SHEET.cx, y: SHEET.cy, w: fitW };
    if (!CAM.length) return fit;
    if (tt <= CAM[0].t) {
      return lerpFrame({ x0: fit.x, y0: fit.y, w0: fit.w, x1: CAM[0].x, y1: CAM[0].y, w1: CAM[0].w, k: tt / Math.max(1, CAM[0].t) });
    }
    var last = CAM[CAM.length - 1];
    if (tt >= last.t) {
      return lerpFrame({ x0: last.x, y0: last.y, w0: last.w, x1: fit.x, y1: fit.y, w1: fit.w, k: (tt - last.t) / Math.max(1, DUR - last.t) });
    }
    for (var i = 0; i < CAM.length - 1; i++) {
      var a = CAM[i], b = CAM[i + 1];
      if (tt >= a.t && tt <= b.t) {
        return lerpFrame({ x0: a.x, y0: a.y, w0: a.w, x1: b.x, y1: b.y, w1: b.w, k: (tt - a.t) / Math.max(1, b.t - a.t) });
      }
    }
    return fit;
  }

  // рамка «пера»: объединение bbox последних операций активной фазы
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
      if (bx1 <= bx0) { bx1 = bx0; }
      if (by1 <= by0) { by1 = by0; }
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

  // асимптота камеры для момента tt
  function camTarget(tt, idx) {
    var fitW = fitWidth();
    if (tt >= DUR) return { x: SHEET.cx, y: SHEET.cy, w: fitW };
    var f = camFrame(tt);
    var box = focusBox(tt, idx);
    var minW = Math.max(72, fitW * 0.24);

    // «перо»: к какому масштабу тянемся и куда
    var wPen = f.w, px = f.x, py = f.y;
    if (box) {
      var bw = box[2] - box[0], bh = box[3] - box[1];
      var ext = Math.max(bw, bh, 1.5);
      wPen = clamp(ext / FOCUS_FILL, minW, Math.min(fitW, Math.max(f.w, minW)));
      px = (box[0] + box[2]) / 2;
      py = (box[1] + box[3]) / 2;
    }

    // на широких кадрах слежение бесполезно и обрезает лист: плавно
    // возвращаемся к общему плану (лист целиком, с полем 1.15)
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
    // зум: логарифмическая интерполяция
    var kz = 1 - Math.exp(-dtMs / TAU_ZOOM);
    cam.w = Math.exp(Math.log(cam.w) + (Math.log(tg.w) - Math.log(cam.w)) * kz);

    // центр: мёртвая зона 25% полуширины кадра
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
    cacheScale = CACHE_SCALE;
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
      // только целиком влезающие в кэш и видимые операции
      if (!(b[0] >= CACHE_RECT.x0 && b[2] <= CACHE_RECT.x1 && b[1] >= CACHE_RECT.y0 && b[3] <= CACHE_RECT.y1)) continue;
      var g = op.g;
      for (var j = 0; j < g.length; j++) {
        var p = g[j];
        if (p[0] === 0) drawPoly(cacheCtx, p, 1, cacheScale, null);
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
      if (lastDashObj !== null) { c.setLineDash(EMPTY_DASH); lastDashObj = null; dashState = null; }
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
  var EMPTY_DASH = [];

  // частичная (по длине) или полная полилиния
  function drawPoly(c, prim, k, ppm, viewRect) {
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
    // «перо»: накапливаем сегменты по длине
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

  // выравнивание текста: 0 left, 1 center, 2 right, 3 aligned, 4 middle, 5 fit, 6..9 mtext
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
      sy += (1 - alpha) * 2;                 // лёгкий подъём, чтобы не «выскакивал»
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

  /* ================= рендер ================= */

  function render() {
    if (!ready) return;
    var W = view.w, H = view.h, dpr = view.dpr;
    var ppm = W / cam.w;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = BG;
    ctx.fillRect(0, 0, W, H);

    // 1. завершённые фазы из offscreen-кэша
    if (cachePhase >= 0) {
      var sc = ppm * dpr / cacheScale;
      var dx = (CACHE_RECT.x0 - cam.x) * ppm * dpr + W * dpr / 2;
      var dy = (cam.y - CACHE_RECT.y1) * ppm * dpr + H * dpr / 2;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(cache, dx, dy, cache.width * sc, cache.height * sc);
    }

    // 2. живые операции активной фазы (+ всё, что не влезло в кэш)
    ctx.setTransform(dpr * ppm, 0, 0, -dpr * ppm, dpr * (W / 2 - cam.x * ppm), dpr * (H / 2 + cam.y * ppm));
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    lastDashObj = null;
    dashState = null;

    var vx0 = cam.x - W / (2 * ppm), vx1 = cam.x + W / (2 * ppm);
    var vy0 = cam.y - H / (2 * ppm), vy1 = cam.y + H / (2 * ppm);

    var from = PHASE_START[activePhase] || 0;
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
        if (p[0] === 0) drawPoly(ctx, p, k, ppm, null);
        else if (p[0] === 2) drawFill(ctx, p, k, ppm);
      }
    }

    // операции вне кэша из уже пройденных фаз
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
        if (p2[0] === 0) drawPoly(ctx, p2, 1, ppm, null);
        else if (p2[0] === 2) drawFill(ctx, p2, 1, ppm);
      }
    }

    // 3. тексты — в экранном пространстве (всегда резкие)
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
  }

  /* ================= индексация времени ================= */

  function opIndexAt(time) {
    // бинарный поиск последней операции с t0 <= time (ops отсортированы по t0)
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

  /* ================= UI ================= */

  var el = {};
  var uiTick = 0;
  var uiPhase = -1;

  function buildUI() {
    el.title = document.getElementById('title');
    el.subtitle = document.getElementById('subtitle');
    el.ops = document.getElementById('stat-ops');
    el.layer = document.getElementById('stat-layer');
    el.time = document.getElementById('stat-time');
    el.fps = document.getElementById('stat-fps');
    el.phases = document.getElementById('phases');
    el.tl = document.getElementById('timeline');
    el.played = document.getElementById('tl-played');
    el.ticks = document.getElementById('tl-ticks');
    el.head = document.getElementById('tl-head');
    el.labels = document.getElementById('tl-labels');
    el.clock = document.getElementById('clock');
    el.play = document.getElementById('btn-play');
    el.restart = document.getElementById('btn-restart');
    el.speeds = document.getElementById('speeds');
    el.final = document.getElementById('final');
    el.finalTitle = document.getElementById('final-title');
    el.finalSub = document.getElementById('final-sub');
    el.again = document.getElementById('btn-again');
    el.loader = document.getElementById('loader');
    el.loaderText = document.getElementById('loader-text');

    var meta = D.meta;
    el.title.textContent = meta.title;
    var layersN = (meta.stats && meta.stats.layers) || LAYERS.length;
    el.subtitle.textContent = meta.subtitle + ' · ' + ((meta.stats && meta.stats.dxf_entities) || '—') +
      ' сущностей · ' + layersN + ' слоя';

    var short = String(meta.title).split('·')[0].trim();
    el.finalTitle.textContent = short + ' · готово';
    el.finalSub.textContent = ((meta.stats && meta.stats.dxf_entities) || '—') + ' сущностей · ' +
      PHASES.length + ' фаз';

    // фазы
    el.phases.innerHTML = '';
    el.phaseBtns = [];
    for (var i = 0; i < PHASES.length; i++) {
      var ph = PHASES[i];
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'phase';
      b.setAttribute('data-i', i);
      b.innerHTML = '<span class="n">' + pad2(i + 1) + '</span>' +
        '<span class="body"><span class="t">' + esc(ph.title) + '</span>' +
        '<span class="s">' + esc(ph.sub || '') + '</span></span>' +
        '<span class="mark">&#10003;</span><span class="bar"><i></i></span>';
      (function (idx) {
        b.addEventListener('click', function () { seek(PHASES[idx].t0); });
      })(i);
      el.phases.appendChild(b);
      el.phaseBtns.push({ btn: b, bar: b.querySelector('.bar i') });
    }

    // таймлайн: риски + подписи
    el.ticks.innerHTML = '';
    el.labels.innerHTML = '';
    el.tickEls = [];
    el.labelEls = [];
    for (var j = 0; j < PHASES.length; j++) {
      var ph2 = PHASES[j];
      var tick = document.createElement('i');
      tick.style.left = (ph2.t0 / DUR * 100) + '%';
      el.ticks.appendChild(tick);
      el.tickEls.push(tick);
      var lb = document.createElement('span');
      lb.textContent = pad2(j + 1);
      lb.style.left = (((ph2.t0 + ph2.t1) / 2) / DUR * 100) + '%';
      el.labels.appendChild(lb);
      el.labelEls.push(lb);
    }
    el.clock.textContent = '00:00 / ' + fmtClock(DUR);
  }

  function updateUI() {
    var P = activePhase;
    var op = activeIdx >= 0 ? OPS[activeIdx] : null;

    // на узком экране фазы — горизонтальная полоса: подкручиваем к текущей
    if (P !== uiPhase) {
      uiPhase = P;
      var strip = el.phases;
      if (strip.scrollWidth > strip.clientWidth + 4 && el.phaseBtns[P]) {
        var pb = el.phaseBtns[P].btn;
        strip.scrollLeft = Math.max(0, pb.offsetLeft - (strip.clientWidth - pb.offsetWidth) / 2);
      }
    }

    if (op) {
      var li = 0, g = op.g;
      for (var i = 0; i < g.length; i++) { li = g[i][1]; break; }
      var name = (LAYERS[li] && LAYERS[li][0]) || '—';
      if (el.layer.textContent !== name) el.layer.textContent = name;
    }
    var opsTxt = (activeIdx + 1) + ' / ' + TOTAL_OPS;
    if (el.ops.textContent !== opsTxt) el.ops.textContent = opsTxt;

    var tTxt = fmtTime(t);
    if (el.time.textContent !== tTxt) el.time.textContent = tTxt;

    var pct = (t / DUR) * 100;
    el.played.style.width = pct + '%';
    el.head.style.left = pct + '%';
    el.clock.textContent = fmtClock(t) + ' / ' + fmtClock(DUR);

    for (var pi = 0; pi < PHASES.length; pi++) {
      var ph = PHASES[pi];
      var st = t >= ph.t1 ? 'phase is-done' : (pi === P && t >= ph.t0 ? 'phase is-current' : 'phase');
      var pe = el.phaseBtns[pi];
      if (pe.btn.className !== st) pe.btn.className = st;
      if (pi === P && t < ph.t1) {
        pe.bar.style.width = (clamp((t - ph.t0) / Math.max(1, ph.t1 - ph.t0), 0, 1) * 100) + '%';
      }
      var tickCls = t >= ph.t0 ? 'is-done' : '';
      if (el.tickEls[pi].className !== tickCls) el.tickEls[pi].className = tickCls;
      var lbCls = pi === P ? 'is-cur' : '';
      if (el.labelEls[pi].className !== lbCls) el.labelEls[pi].className = lbCls;
    }
    el.play.innerHTML = playing ? '&#10074;&#10074;' : '&#9654;';
    el.play.setAttribute('aria-label', playing ? 'Пауза' : 'Пуск');
  }

  function updateFps() {
    if (el.fps && frameCount % 15 === 0) {
      var v = Math.round(fpsAvg);
      var s = v + ' fps';
      if (el.fps.textContent !== s) el.fps.textContent = s;
    }
  }

  /* ================= плеер ================= */

  function setTime(nt, instantCam) {
    t = clamp(nt, 0, DUR);
    activeIdx = opIndexAt(t);
    activePhase = phaseAt(t);
    ended = t >= DUR;
    if (instantCam) applyCam(0);
    if (ended) {
      playing = false;
      showFinal(true);
    } else {
      showFinal(false);
    }
    updateUI();
    render();
  }

  function seek(nt) {
    var wasPlaying = playing;
    setTime(nt, false);
    if (wasPlaying && !ended) playing = true;
  }

  function showFinal(on) {
    if (on) {
      el.final.classList.add('is-shown');
      el.final.setAttribute('aria-hidden', 'false');
    } else {
      el.final.classList.remove('is-shown');
      el.final.setAttribute('aria-hidden', 'true');
    }
  }

  function play() {
    if (ended || t >= DUR) { setTime(0, true); }
    playing = true;
    ended = false;
    showFinal(false);
    lastTs = 0;
    updateUI();
  }

  function pause() {
    playing = false;
    updateUI();
  }

  function toggle() { if (playing) pause(); else play(); }

  function restart() {
    setTime(0, true);
    playing = true;
    ended = false;
    showFinal(false);
    lastTs = 0;
    updateUI();
  }

  /* ================= цикл ================= */

  function loop(ts) {
    var dt = lastTs ? ts - lastTs : 16;
    if (dt > 200) dt = 200;
    lastTs = ts;
    if (dt > 0) fpsAvg = fpsAvg * 0.9 + (1000 / dt) * 0.1;

    if (playing) {
      t += dt * speed;
      if (t >= DUR) { t = DUR; playing = false; ended = true; showFinal(true); }
      activeIdx = opIndexAt(t);
      var np = phaseAt(t);
      if (np !== activePhase) activePhase = np;
    }
    ensureCache(activePhase - 1);
    applyCam(dt);
    render();
    if ((uiTick++ & 1) === 0) { updateUI(); updateFps(); }
    frameCount++;
    requestAnimationFrame(loop);
  }

  /* ================= размеры ================= */

  function resize() {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var w = window.innerWidth, h = window.innerHeight;
    view.w = w; view.h = h; view.dpr = dpr;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = w + 'px';
    canvas.style.height = h + 'px';
    if (!ready) return;
    cam.w = clamp(cam.w, 20, fitWidth() * 3);
    render();
  }

  /* ================= события ================= */

  function bindEvents() {
    el.play.addEventListener('click', toggle);
    el.restart.addEventListener('click', restart);
    el.again.addEventListener('click', restart);

    el.speeds.addEventListener('click', function (e) {
      var b = e.target.closest('.spd');
      if (!b) return;
      speed = parseFloat(b.getAttribute('data-speed')) || 1;
      var all = el.speeds.querySelectorAll('.spd');
      for (var i = 0; i < all.length; i++) all[i].classList.toggle('is-on', all[i] === b);
    });

    // таймлайн: клик и перетаскивание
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
    el.tl.addEventListener('pointerup', function (e) { dragging = false; });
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

  /* ================= старт ================= */

  function fail(msg) {
    el.loader.classList.add('is-error');
    el.loader.classList.remove('is-hidden');
    el.loaderText.textContent = msg;
  }

  function start(data) {
    prepare(data);
    buildUI();
    bindEvents();
    initCache();

    canvas = document.getElementById('stage');
    ctx = canvas.getContext('2d', { alpha: false });
    ctx.imageSmoothingEnabled = true;

    ready = true;
    resize();

    reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    activePhase = 0;
    activeIdx = opIndexAt(0);

    if (reduced) {
      // сразу финальный кадр, без анимации
      t = DUR; activeIdx = OPS.length - 1; activePhase = PHASES.length - 1;
      ended = true; playing = false;
      cam.w = fitWidth(); cam.x = SHEET.cx; cam.y = SHEET.cy;
      ensureCache(PHASES.length - 1);
      showFinal(true);
      updateUI();
      render();
    } else {
      cam.w = fitWidth(); cam.x = SHEET.cx; cam.y = SHEET.cy;
      setTime(0, true);
      playing = true;
      showFinal(false);
      requestAnimationFrame(loop);
    }

    el.loader.classList.add('is-hidden');

    // офлайн-кэш
    if ('serviceWorker' in navigator && /^https?:/.test(location.protocol)) {
      navigator.serviceWorker.register('sw.js').catch(function () { /* офлайн-режим необязателен */ });
    }

    // отладочный API (для проверок и скриншотов)
    window.__cad = {
      seek: function (ms) { setTime(ms, true); },
      settle: function (ms) { setTime(ms, true); },
      play: play, pause: pause, restart: restart,
      final: function () { setTime(DUR, true); },
      fps: function () { return fpsAvg; },
      state: function () {
        return {
          t: t, playing: playing, ended: ended, duration: DUR,
          activeOp: activeIdx, ops: TOTAL_OPS, phase: activePhase,
          cam: { x: cam.x, y: cam.y, w: cam.w },
          ppm: view.w / cam.w, fps: fpsAvg, cachePhase: cachePhase,
          view: { w: view.w, h: view.h, dpr: view.dpr }
        };
      }
    };
  }

  function boot() {
    el.loader = document.getElementById('loader');
    el.loaderText = document.getElementById('loader-text');
    canvas = document.getElementById('stage');

    fetch(DATA_URL, { cache: 'force-cache' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (data) {
        if (data && data.v !== 1) throw new Error('неизвестная схема данных: v=' + (data && data.v));
        start(data);
      })
      .catch(function (err) {
        var hint = location.protocol === 'file:'
          ? 'fetch не работает по file:// — запусти локальный сервер: python -m http.server 8777'
          : String(err && err.message || err);
        fail('не удалось загрузить data/trace.json: ' + hint);
        if (window.console) console.error('[cad] load failed', err);
      });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
