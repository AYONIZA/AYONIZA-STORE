/* =====================================================
   AYONIZA — 3D MOTION (motion3d.js)
   1) Product cards par 3D tilt (mouse hover / touch press)
   2) Homepage hero me floating + parallax (mouse, scroll)
   Koi library nahi chahiye. Settings neeche CONFIG me hain.
   ===================================================== */
(function () {
  "use strict";

  if (window.__ayMotion3d) return;
  window.__ayMotion3d = true;

  // Jinhone "reduce motion" on rakha hai unke liye sab band
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  // ---------- CONFIG (yahan se strength badal sakte ho) ----------
  const CONFIG = {
    cardMaxTilt: 7,        // degree: card kitna jhuke (5 = halka, 10 = zyada)
    cardLift: 6,           // px: card kitna upar uthe
    cardScale: 1.015,
    heroMouseX: 16,        // px: hero image mouse se kitni hile
    heroMouseY: 10,
    heroScrollFactor: 0.18, // scroll par hero image kitni dheere chale
    heroScrollMax: 26      // px: scroll parallax ki limit
  };

  // ---------- CSS ----------
  const css = `
    html .product-card.is-tilting {
      transform: perspective(900px) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg))
                 translateY(-${CONFIG.cardLift}px) scale(${CONFIG.cardScale});
      transition: transform 0.12s ease-out, box-shadow 0.3s ease, border-color 0.3s ease;
      will-change: transform;
    }
    .product-card::after {
      content: "";
      position: absolute;
      inset: 0;
      z-index: 3;
      border-radius: inherit;
      pointer-events: none;
      opacity: 0;
      background: radial-gradient(circle at var(--gx, 50%) var(--gy, 50%),
                  rgba(255, 236, 190, 0.30), rgba(255, 236, 190, 0) 58%);
      transition: opacity 0.3s ease;
    }
    .product-card.is-tilting::after { opacity: 1; }
    .product-image img { transition: transform 0.6s ease, translate 0.25s ease-out; }
    .product-card.is-tilting .product-image img {
      translate: var(--ix, 0px) var(--iy, 0px);
    }

    @keyframes ayFloat {
      0%, 100% { translate: 0 0; }
      50% { translate: 0 -6px; }
    }
    @keyframes ayOrb {
      0%, 100% { transform: translateY(0) scale(1); }
      50% { transform: translateY(-16px) scale(1.07); }
    }
    .hero-fullwidth-img { scale: 1.12; }
    .hero-corner-tag { animation: ayFloat 6s ease-in-out infinite; }
    .hero-perk-card { animation: ayFloat 5s ease-in-out infinite; }
    .hero-perk-card:nth-child(2) { animation-delay: -1.6s; }
    .hero-perk-card:nth-child(3) { animation-delay: -3.2s; }

    .hero-3d-orbs {
      position: absolute;
      inset: 0;
      z-index: 2;
      pointer-events: none;
      overflow: hidden;
    }
    .hero-orb {
      position: absolute;
      border-radius: 50%;
      background: radial-gradient(circle at 35% 30%,
                  rgba(255, 244, 214, 0.95),
                  rgba(224, 185, 102, 0.55) 45%,
                  rgba(197, 160, 89, 0) 72%);
      opacity: 0.75;
      animation: ayOrb 9s ease-in-out infinite;
      will-change: translate;
    }
    .hero-orb:nth-child(1) { right: 14%; top: 22%; width: 84px; height: 84px; }
    .hero-orb:nth-child(2) { right: 30%; top: 62%; width: 46px; height: 46px; animation-delay: -3s; }
    .hero-orb:nth-child(3) { right: 7%;  top: 68%; width: 28px; height: 28px; animation-delay: -5s; }
    .hero-orb:nth-child(4) { right: 40%; top: 16%; width: 22px; height: 22px; animation-delay: -7s; }
    @media (max-width: 640px) {
      .hero-orb:nth-child(n+3) { display: none; }
    }
  `;

  const style = document.createElement("style");
  style.id = "ayMotion3dStyles";
  style.textContent = css;
  document.head.appendChild(style);

  // =====================================================
  // 1) PRODUCT CARD TILT
  // =====================================================

  let activeCard = null;
  let pending = null;
  let rafId = 0;

  function applyTilt() {
    rafId = 0;
    if (!pending) return;

    const { card, x, y } = pending;
    pending = null;

    const r = card.getBoundingClientRect();
    if (!r.width || !r.height) return;

    const px = Math.min(1, Math.max(0, (x - r.left) / r.width));
    const py = Math.min(1, Math.max(0, (y - r.top) / r.height));

    card.style.setProperty("--ry", ((px - 0.5) * 2 * CONFIG.cardMaxTilt).toFixed(2) + "deg");
    card.style.setProperty("--rx", (-(py - 0.5) * 2 * CONFIG.cardMaxTilt).toFixed(2) + "deg");
    card.style.setProperty("--gx", (px * 100).toFixed(1) + "%");
    card.style.setProperty("--gy", (py * 100).toFixed(1) + "%");
    card.style.setProperty("--ix", (-(px - 0.5) * 12).toFixed(1) + "px");
    card.style.setProperty("--iy", (-(py - 0.5) * 12).toFixed(1) + "px");
  }

  function queueTilt(card, e) {
    pending = { card, x: e.clientX, y: e.clientY };
    if (!rafId) rafId = requestAnimationFrame(applyTilt);
  }

  function releaseCard() {
    if (activeCard) activeCard.classList.remove("is-tilting");
    activeCard = null;
    pending = null;
  }

  function cardFrom(target) {
    const el = target && target.closest ? target.closest(".product-card") : null;
    return el && !el.classList.contains("is-hidden") ? el : null;
  }

  document.addEventListener("pointermove", (e) => {
    const isTouch = e.pointerType === "touch";

    // Touch par sirf tab jab card dabaya hua ho
    if (isTouch && !activeCard) return;

    const card = isTouch ? activeCard : cardFrom(e.target);

    if (!card) {
      releaseCard();
      return;
    }

    if (activeCard !== card) {
      releaseCard();
      activeCard = card;
      card.classList.add("is-tilting");
    }

    queueTilt(card, e);
  }, { passive: true });

  document.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") return;

    // Button / link par dabane par tilt nahi (tap ko disturb na kare)
    if (e.target.closest && e.target.closest("button, a, input, select, textarea")) return;

    const card = cardFrom(e.target);
    if (!card) return;

    releaseCard();
    activeCard = card;
    card.classList.add("is-tilting");
    queueTilt(card, e);
  }, { passive: true });

  ["pointerup", "pointercancel"].forEach((type) => {
    document.addEventListener(type, (e) => {
      if (e.pointerType === "touch") releaseCard();
    }, { passive: true });
  });

  // Mouse window se bahar chala jaye
  document.addEventListener("pointerout", (e) => {
    if (!e.relatedTarget && e.pointerType !== "touch") releaseCard();
  }, { passive: true });

  window.addEventListener("blur", releaseCard);

  // =====================================================
  // 2) HERO: FLOATING + PARALLAX
  // =====================================================

  function initHero() {
    const hero = document.querySelector(".hero-fullwidth-wrapper");
    if (!hero || hero.dataset.motion3d) return;
    hero.dataset.motion3d = "1";

    const img = hero.querySelector(".hero-fullwidth-img");
    const content = hero.querySelector(".hero-content-overlay");

    // Floating sone jaise orbs (sirf sajawat, click nahi rokte)
    const orbs = document.createElement("div");
    orbs.className = "hero-3d-orbs";
    orbs.setAttribute("aria-hidden", "true");
    orbs.innerHTML =
      '<span class="hero-orb" data-depth="1.7"></span>' +
      '<span class="hero-orb" data-depth="1.1"></span>' +
      '<span class="hero-orb" data-depth="2.2"></span>' +
      '<span class="hero-orb" data-depth="0.8"></span>';

    const scrim = hero.querySelector(".hero-fullwidth-scrim");
    if (scrim) scrim.after(orbs); else hero.appendChild(orbs);

    const orbEls = Array.from(orbs.children);
    const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)").matches;

    let targetX = 0, targetY = 0; // mouse (-1 se 1)
    let curX = 0, curY = 0;       // smooth hua value
    let running = false;

    function frame() {
      curX += (targetX - curX) * 0.08;
      curY += (targetY - curY) * 0.08;

      const r = hero.getBoundingClientRect();
      const visible = r.bottom > 0 && r.top < window.innerHeight;
      const scrollShift = visible
        ? Math.min(CONFIG.heroScrollMax, Math.max(0, -r.top) * CONFIG.heroScrollFactor)
        : 0;

      if (visible) {
        if (img) {
          img.style.translate =
            (-curX * CONFIG.heroMouseX).toFixed(2) + "px " +
            (-curY * CONFIG.heroMouseY + scrollShift).toFixed(2) + "px";
        }

        if (content) {
          content.style.translate =
            (curX * 7).toFixed(2) + "px " + (curY * 5).toFixed(2) + "px";
        }

        orbEls.forEach((orb) => {
          const d = Number(orb.dataset.depth) || 1;
          orb.style.translate =
            (curX * d * 22).toFixed(2) + "px " +
            (curY * d * 16 + scrollShift * d * 0.5).toFixed(2) + "px";
        });
      }

      const settled =
        Math.abs(targetX - curX) < 0.002 && Math.abs(targetY - curY) < 0.002;

      if (settled && !visible) {
        running = false;
        return;
      }

      if (settled) {
        running = false; // scroll/mouse aane par dobara chalega
        return;
      }

      requestAnimationFrame(frame);
    }

    function kick() {
      if (running) return;
      running = true;
      requestAnimationFrame(frame);
    }

    if (finePointer) {
      hero.addEventListener("pointermove", (e) => {
        const r = hero.getBoundingClientRect();
        targetX = ((e.clientX - r.left) / r.width - 0.5) * 2;
        targetY = ((e.clientY - r.top) / r.height - 0.5) * 2;
        kick();
      }, { passive: true });

      hero.addEventListener("pointerleave", () => {
        targetX = 0;
        targetY = 0;
        kick();
      }, { passive: true });
    }

    window.addEventListener("scroll", kick, { passive: true });
    kick();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initHero);
  } else {
    initHero();
  }
})();
