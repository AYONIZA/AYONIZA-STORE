/* =====================================================
   AYONIZA — NEW YEAR THEME (newyear.js)
   - Announcement bar me "Happy New Year" message
   - Hero me "Welcome 2027" ribbon + midnight countdown
   - Halke sunehri sparkles (poori site par)
   - Pehli visit par ek baar confetti (sirf homepage)
   Theme START se END tak apne aap chalu rehti hai, phir khud band.
   Test ke liye URL me ?newyear=1 lagao (dates ignore). Band karne ke liye ?newyear=0
   ===================================================== */
(function () {
  "use strict";

  // ---------- CONFIG (yahan se badlo) ----------
  const CONFIG = {
    year: 2027,
    start: "2026-12-25T00:00:00+05:30",   // theme kab se
    end: "2027-01-08T00:00:00+05:30",     // theme kab tak (ye time ke baad band)
    midnight: "2027-01-01T00:00:00+05:30", // countdown ka target (IST)
    bannerText: "🎆 Happy New Year 2027 from AYONIZA",
    ribbonText: "Welcome 2027",
    sparkles: true,
    confetti: true
  };

  // ---------- chalu karna hai ya nahi ----------
  const params = new URLSearchParams(window.location.search);
  const force = params.get("newyear");
  const now = Date.now();
  const inWindow = now >= Date.parse(CONFIG.start) && now < Date.parse(CONFIG.end);

  if (force === "0") return;
  if (force !== "1" && !inWindow) return;

  if (window.__ayNewYear) return;
  window.__ayNewYear = true;

  const reduceMotion =
    window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---------- CSS ----------
  const style = document.createElement("style");
  style.id = "ayNewYearStyles";
  style.textContent = `
    .announcement-track span.ny-banner {
      font-weight: 700;
      color: #F6E3A8;
      letter-spacing: 0.08em;
    }
    .ny-ribbon {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 10px;
      margin: 10px 0 2px;
      padding: 7px 16px;
      border-radius: 999px;
      background: #722F37;
      color: #F8EDD7;
      border: 1px solid rgba(197, 160, 89, 0.7);
      box-shadow: 0 6px 18px rgba(114, 47, 55, 0.28);
      font-size: 0.8rem;
      font-weight: 600;
      letter-spacing: 0.06em;
      position: relative;
      overflow: hidden;
    }
    .ny-ribbon .ny-year {
      color: #F6E3A8;
      font-family: var(--font-display, "Cormorant Garamond", serif);
      font-size: 1.05rem;
      letter-spacing: 0.1em;
    }
    .ny-ribbon .ny-count {
      font-weight: 500;
      font-size: 0.74rem;
      opacity: 0.92;
      padding-left: 10px;
      border-left: 1px solid rgba(246, 227, 168, 0.45);
    }
    .ny-ribbon::after {
      content: "";
      position: absolute;
      top: 0;
      left: -60%;
      width: 40%;
      height: 100%;
      background: linear-gradient(100deg, transparent, rgba(255, 236, 190, 0.35), transparent);
      transform: skewX(-18deg);
      animation: nyShine 4.5s ease-in-out infinite;
    }
    @keyframes nyShine {
      0%, 55% { left: -60%; }
      100% { left: 130%; }
    }
    #ayNewYearCanvas {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 25;
    }
    @media (max-width: 640px) {
      .ny-ribbon { font-size: 0.74rem; padding: 6px 12px; }
      .ny-ribbon .ny-count { display: none; }
    }
  `;
  document.head.appendChild(style);

  // =====================================================
  // 1) ANNOUNCEMENT BAR MESSAGE
  // =====================================================
  function initBanner() {
    const track = document.querySelector(".announcement-track");
    if (!track || track.dataset.nyDone) return;
    track.dataset.nyDone = "1";

    const spans = Array.from(track.children);
    if (!spans.length) return;

    // Marquee 2 barabar hisson me hai (-50% scroll), isliye har hisse me ek message
    const half = Math.floor(spans.length / 2) || spans.length;
    const make = () => {
      const s = document.createElement("span");
      s.className = "ny-banner";
      s.textContent = CONFIG.bannerText;
      return s;
    };

    track.insertBefore(make(), spans[0]);
    if (spans.length > half) track.insertBefore(make(), spans[half]);
  }

  // =====================================================
  // 2) HERO RIBBON + COUNTDOWN
  // =====================================================
  function initRibbon() {
    const overlay = document.querySelector(".hero-content-overlay");
    if (!overlay || overlay.querySelector(".ny-ribbon")) return;

    const ribbon = document.createElement("div");
    ribbon.className = "ny-ribbon";
    ribbon.innerHTML =
      '<span>✦ ' + CONFIG.ribbonText.replace(String(CONFIG.year), "") +
      '<span class="ny-year">' + CONFIG.year + "</span></span>" +
      '<span class="ny-count" aria-live="off"></span>';

    const badge = overlay.querySelector(".hero-pill-badge");
    if (badge) badge.after(ribbon); else overlay.prepend(ribbon);

    const countEl = ribbon.querySelector(".ny-count");
    const target = Date.parse(CONFIG.midnight);

    function tick() {
      const diff = target - Date.now();

      if (diff <= 0) {
        countEl.textContent = "Happy New Year! ✦";
        return false;
      }

      const d = Math.floor(diff / 86400000);
      const h = Math.floor((diff % 86400000) / 3600000);
      const m = Math.floor((diff % 3600000) / 60000);

      countEl.textContent =
        (d > 0 ? d + "d " : "") + h + "h " + m + "m to " + CONFIG.year;
      return true;
    }

    if (tick()) {
      const timer = setInterval(() => {
        if (!tick()) clearInterval(timer);
      }, 30000);
    }
  }

  // =====================================================
  // 3) SPARKLES + CONFETTI (ek hi canvas)
  // =====================================================
  function initCanvas() {
    if (reduceMotion || (!CONFIG.sparkles && !CONFIG.confetti)) return;

    const canvas = document.createElement("canvas");
    canvas.id = "ayNewYearCanvas";
    canvas.setAttribute("aria-hidden", "true");
    document.body.appendChild(canvas);

    const ctx = canvas.getContext && canvas.getContext("2d");
    if (!ctx) { canvas.remove(); return; }

    let W = 0, H = 0, dpr = 1;

    function resize() {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = window.innerWidth;
      H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    resize();
    window.addEventListener("resize", resize, { passive: true });

    const GOLDS = ["#C5A059", "#E0B966", "#F6E3A8", "#D4AF37"];
    const rnd = (a, b) => a + Math.random() * (b - a);

    // ---- sparkles: halke gir-te taare ----
    const count = W < 700 ? 16 : 30;
    const sparks = [];

    function newSpark(initial) {
      return {
        x: rnd(0, W),
        y: initial ? rnd(0, H) : rnd(-40, -5),
        r: rnd(2.5, 6),
        vy: rnd(0.25, 0.75),
        sway: rnd(0.4, 1.2),
        phase: rnd(0, Math.PI * 2),
        rot: rnd(0, Math.PI),
        vr: rnd(-0.012, 0.012),
        tw: rnd(0.02, 0.05),
        color: Math.random() < 0.18 ? "#722F37" : GOLDS[(Math.random() * GOLDS.length) | 0],
        star: Math.random() < 0.65
      };
    }

    if (CONFIG.sparkles) {
      for (let i = 0; i < count; i++) sparks.push(newSpark(true));
    }

    function drawStar(x, y, r, rot) {
      // 4 kone wala taara
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(rot);
      ctx.beginPath();
      for (let i = 0; i < 8; i++) {
        const rad = i % 2 === 0 ? r : r * 0.28;
        const a = (Math.PI / 4) * i;
        ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
      }
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    }

    // ---- confetti burst (pehli visit, sirf homepage) ----
    const confetti = [];
    const isHome = !!document.querySelector(".hero-fullwidth-wrapper");
    let seen = false;
    try { seen = sessionStorage.getItem("ayNyConfetti") === "1"; } catch {}

    if (CONFIG.confetti && isHome && !seen) {
      try { sessionStorage.setItem("ayNyConfetti", "1"); } catch {}

      const COLORS = ["#C5A059", "#F6E3A8", "#722F37", "#E8DCC6", "#B7A89A", "#FFFFFF"];
      const n = W < 700 ? 60 : 110;

      for (let i = 0; i < n; i++) {
        const side = i % 2 === 0;
        confetti.push({
          x: side ? rnd(0, W * 0.25) : rnd(W * 0.75, W),
          y: rnd(-30, H * 0.15),
          vx: side ? rnd(1, 4.5) : rnd(-4.5, -1),
          vy: rnd(1, 4),
          g: 0.06,
          w: rnd(5, 10),
          h: rnd(3, 6),
          rot: rnd(0, Math.PI * 2),
          vr: rnd(-0.25, 0.25),
          color: COLORS[(Math.random() * COLORS.length) | 0],
          life: rnd(110, 190)
        });
      }
    }

    let last = performance.now();
    let rafId = 0;
    let t = 0;

    function frame(nowTs) {
      rafId = requestAnimationFrame(frame);

      const dt = Math.min(2.5, (nowTs - last) / 16.67);
      last = nowTs;
      t += dt;

      ctx.clearRect(0, 0, W, H);

      // sparkles
      for (let i = 0; i < sparks.length; i++) {
        const s = sparks[i];
        s.y += s.vy * dt;
        s.x += Math.sin(t * 0.02 + s.phase) * s.sway * 0.4 * dt;
        s.rot += s.vr * dt;

        if (s.y > H + 20) sparks[i] = newSpark(false);

        const alpha = 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(t * s.tw + s.phase));
        ctx.globalAlpha = alpha;
        ctx.fillStyle = s.color;

        if (s.star) {
          drawStar(s.x, s.y, s.r, s.rot);
        } else {
          ctx.beginPath();
          ctx.arc(s.x, s.y, s.r * 0.45, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      // confetti
      for (let i = confetti.length - 1; i >= 0; i--) {
        const c = confetti[i];
        c.vy += c.g * dt;
        c.vx *= 0.995;
        c.x += c.vx * dt;
        c.y += c.vy * dt;
        c.rot += c.vr * dt;
        c.life -= dt;

        if (c.life <= 0 || c.y > H + 20) {
          confetti.splice(i, 1);
          continue;
        }

        ctx.globalAlpha = Math.min(1, c.life / 40);
        ctx.fillStyle = c.color;
        ctx.save();
        ctx.translate(c.x, c.y);
        ctx.rotate(c.rot);
        ctx.fillRect(-c.w / 2, -c.h / 2, c.w, c.h);
        ctx.restore();
      }

      ctx.globalAlpha = 1;
    }

    function start() {
      if (!rafId) {
        last = performance.now();
        rafId = requestAnimationFrame(frame);
      }
    }

    function stop() {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
    }

    // Tab chhupa ho to animation band (battery bachti hai)
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) stop(); else start();
    });

    start();
  }

  function init() {
    try {
      initBanner();
      initRibbon();
      initCanvas();
    } catch (err) {
      console.warn("New Year theme error:", err);
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
