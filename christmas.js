/* =====================================================
   AYONIZA — CHRISTMAS THEME (christmas.js)
   Snowfall (light aur dark dono background par dikhne wali)
   + "snow on/off" button. Date khatam hone par apne aap band.
   Hatana ho to HTML se is file ka <script> tag hata do.
   ===================================================== */
(function () {
  "use strict";

  if (window.__ayChristmas) return;
  window.__ayChristmas = true;

  // ---------- CONFIG ----------
  const CONFIG = {
    // Ye dates ke beech hi snow dikhega (mahina 1-12, din)
    startMonth: 12, startDay: 15,   // 15 December se
    endMonth: 1,    endDay: 2,      // 2 January tak
    maxFlakes: 90,                  // desktop par kitne flakes
    mobileFlakes: 40,               // phone par kam (battery/speed)
    storageKey: "ayonizaSnowOff"
  };

  // Test ke liye: website link ke aage ?snow=1 lagao (date ke bahar bhi chalega)
  const forced = /[?&]snow=1\b/.test(location.search);

  function inSeason() {
    const now = new Date();
    const m = now.getMonth() + 1;
    const d = now.getDate();
    const afterStart = m > CONFIG.startMonth || (m === CONFIG.startMonth && d >= CONFIG.startDay);
    const beforeEnd = m < CONFIG.endMonth || (m === CONFIG.endMonth && d <= CONFIG.endDay);
    // Season saal ke beech se paar hota hai (Dec -> Jan)
    return CONFIG.startMonth > CONFIG.endMonth ? (afterStart || beforeEnd) : (afterStart && beforeEnd);
  }

  if (!forced && !inSeason()) return;

  const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce) return;

  let snowOff = false;
  try { snowOff = localStorage.getItem(CONFIG.storageKey) === "1"; } catch {}

  // ---------- STYLE ----------
  const style = document.createElement("style");
  style.textContent = `
    #aySnowCanvas {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      z-index: 40;
      pointer-events: none;
    }
    #aySnowToggle {
      position: fixed;
      left: 14px;
      bottom: calc(14px + env(safe-area-inset-bottom, 0px));
      z-index: 45;
      width: 40px;
      height: 40px;
      border-radius: 50%;
      border: 1px solid rgba(197, 160, 89, 0.55);
      background: rgba(255, 255, 255, 0.92);
      color: #722F37;
      font-size: 19px;
      line-height: 1;
      cursor: pointer;
      box-shadow: 0 4px 14px rgba(90, 34, 42, 0.18);
      display: flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.2s ease, background 0.2s ease;
    }
    #aySnowToggle:hover { transform: scale(1.08); }
    #aySnowToggle[aria-pressed="false"] { background: #722F37; color: #fff; }
  `;
  document.head.appendChild(style);

  // ---------- CANVAS ----------
  const canvas = document.createElement("canvas");
  canvas.id = "aySnowCanvas";
  canvas.setAttribute("aria-hidden", "true");
  document.body.appendChild(canvas);

  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const isMobile = window.matchMedia("(max-width: 700px)").matches;
  const COUNT = isMobile ? CONFIG.mobileFlakes : CONFIG.maxFlakes;

  let w = 0, h = 0, dpr = 1;
  let flakes = [];
  let running = false;
  let rafId = 0;
  let t = 0;

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = window.innerWidth;
    h = window.innerHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function makeFlake(randomY) {
    const r = 1.4 + Math.random() * 3.2;          // size
    return {
      x: Math.random() * w,
      y: randomY ? Math.random() * h : -10 - Math.random() * 40,
      r,
      vy: 0.35 + r * 0.22 + Math.random() * 0.3,  // bade flake thode tez
      sway: 0.4 + Math.random() * 1.1,            // left-right jhoolna
      phase: Math.random() * Math.PI * 2,
      alpha: 0.55 + Math.random() * 0.4
    };
  }

  function init() {
    resize();
    flakes = Array.from({ length: COUNT }, () => makeFlake(true));
  }

  function draw() {
    ctx.clearRect(0, 0, w, h);
    t += 0.01;

    for (const f of flakes) {
      f.y += f.vy;
      f.x += Math.sin(t * f.sway + f.phase) * 0.45;

      if (f.y - f.r > h) {
        Object.assign(f, makeFlake(false));
      }
      if (f.x < -10) f.x = w + 10;
      if (f.x > w + 10) f.x = -10;

      // Safed centre + halka sunehri kinara: light page par bhi dikhe, dark par bhi
      const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.r * 1.5);
      g.addColorStop(0, "rgba(255,255,255," + f.alpha + ")");
      g.addColorStop(0.6, "rgba(255,255,255," + (f.alpha * 0.85) + ")");
      g.addColorStop(1, "rgba(197,160,89," + (f.alpha * 0.45) + ")");

      ctx.beginPath();
      ctx.fillStyle = g;
      ctx.arc(f.x, f.y, f.r * 1.5, 0, Math.PI * 2);
      ctx.fill();
    }

    rafId = requestAnimationFrame(draw);
  }

  function start() {
    if (running || snowOff || document.hidden) return;
    running = true;
    canvas.style.display = "block";
    rafId = requestAnimationFrame(draw);
  }

  function stop() {
    running = false;
    cancelAnimationFrame(rafId);
  }

  // ---------- ON / OFF BUTTON ----------
  const btn = document.createElement("button");
  btn.id = "aySnowToggle";
  btn.type = "button";
  btn.title = "Snowfall on/off";
  btn.setAttribute("aria-label", "Turn snowfall on or off");
  btn.textContent = "\u2744";

  function syncButton() {
    btn.setAttribute("aria-pressed", snowOff ? "false" : "true");
  }

  btn.addEventListener("click", () => {
    snowOff = !snowOff;
    try { localStorage.setItem(CONFIG.storageKey, snowOff ? "1" : "0"); } catch {}
    syncButton();

    if (snowOff) {
      stop();
      ctx.clearRect(0, 0, w, h);
      canvas.style.display = "none";
    } else {
      start();
    }
  });

  document.body.appendChild(btn);
  syncButton();

  // ---------- START ----------
  init();
  if (snowOff) canvas.style.display = "none";
  else start();

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resize();
      flakes.forEach((f) => { f.x = Math.min(f.x, w); });
    }, 150);
  });

  // Tab background me ho to snow ruk jaye (CPU bachta hai)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stop(); else start();
  });
})();
