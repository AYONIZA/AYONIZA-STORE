// =====================================================
// AYONIZA — PRODUCT PHOTO GALLERY (product-gallery.js)
// product.html par ?id=<productId>&img=<main photo> ke hisaab se
// Firestore se us product ki saari photos (images) laata hai aur
// badi photo par left/right arrows, dots aur swipe laga deta hai.
// Sirf ek photo ho to kuch nahi badalta.
// =====================================================

import { getApps, initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
    getFirestore, collection, query, where, limit, getDocs, getDoc, doc
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
const db = getFirestore(app);

const params = new URLSearchParams(window.location.search);
const productId = (params.get("id") || "").trim();
const imgParam = (params.get("img") || "").trim();

const MAX_PHOTOS = 5;

// Sirf https ya apni site ke paths
const isSafeUrl = (u) => /^(https:\/\/|assets\/|\/(?!\/))/.test(String(u || ""));

if (/^[A-Za-z0-9_-]{1,100}$/.test(productId)) {
    init();
}

async function init() {
    const images = await loadImages();
    if (images.length < 2) return;

    const mainImg = await waitForMainImage();
    if (!mainImg) return;

    buildGallery(mainImg, images);
}

// Gallery aur details dono ek hi Firestore read share karte hain
function loadProductDoc() {
    const key = "__ayonizaProduct_" + productId;

    if (!window[key]) {
        window[key] = (async () => {
            try {
                const snap = await getDoc(doc(db, "products", productId));
                if (snap.exists()) return snap.data();

                const q = await getDocs(query(
                    collection(db, "products"),
                    where("productId", "==", productId),
                    limit(1)
                ));

                return q.empty ? null : q.docs[0].data();
            } catch (error) {
                console.error("Product load error:", error);
                return null;
            }
        })();
    }

    return window[key];
}

async function loadImages() {
    const data = await loadProductDoc();
    const list = Array.isArray(data?.images) ? data.images : [];

    // Duplicate hatao, safe URLs rakho
    return [...new Set(list.filter(isSafeUrl))].slice(0, MAX_PHOTOS);
}

// Product page ki badi photo dhundho (src = URL ke img parameter wali)
function findMainImage() {
    if (!imgParam) return null;

    let absolute = "";
    try {
        absolute = new URL(imgParam, window.location.href).href;
    } catch {}

    return [...document.querySelectorAll("img")].find(
        (i) => i.getAttribute("src") === imgParam || (absolute && i.src === absolute)
    ) || null;
}

// Page JS photo baad me bhi laga sakta hai, isliye thodi der intezaar
function waitForMainImage() {
    return new Promise((resolve) => {
        const found = findMainImage();
        if (found) return resolve(found);

        let tries = 0;
        const timer = setInterval(() => {
            const img = findMainImage();
            tries++;

            if (img || tries > 50) {
                clearInterval(timer);
                resolve(img || null);
            }
        }, 150);
    });
}

function buildGallery(img, images) {
    document.head.insertAdjacentHTML("beforeend", `<style>
    .pg-btn{position:absolute;top:50%;transform:translateY(-50%);width:40px;height:40px;border-radius:50%;border:0;background:rgba(255,255,255,.88);color:#6e213e;font-size:24px;line-height:1;cursor:pointer;z-index:5;box-shadow:0 2px 10px rgba(0,0,0,.18);display:flex;align-items:center;justify-content:center;padding:0}
    .pg-btn:hover{background:#fff}
    .pg-prev{left:10px}.pg-next{right:10px}
    .pg-dots{position:absolute;left:0;right:0;bottom:12px;display:flex;gap:7px;justify-content:center;z-index:5}
    .pg-dot{width:9px;height:9px;border-radius:50%;border:0;padding:0;background:rgba(255,255,255,.65);box-shadow:0 0 0 1px rgba(0,0,0,.25);cursor:pointer}
    .pg-dot.on{background:#8c3b5a;box-shadow:0 0 0 1px #fff}
    .pg-count{position:absolute;top:12px;right:12px;background:rgba(0,0,0,.55);color:#fff;font-size:12px;padding:3px 9px;border-radius:99px;z-index:5}
    </style>`);

    const host = img.parentElement;
    if (!host) return;

    if (window.getComputedStyle(host).position === "static") {
        host.style.position = "relative";
    }

    let index = 0;

    const prev = document.createElement("button");
    prev.type = "button";
    prev.className = "pg-btn pg-prev";
    prev.setAttribute("aria-label", "Previous photo");
    prev.textContent = "‹";

    const next = document.createElement("button");
    next.type = "button";
    next.className = "pg-btn pg-next";
    next.setAttribute("aria-label", "Next photo");
    next.textContent = "›";

    const dots = document.createElement("div");
    dots.className = "pg-dots";
    dots.innerHTML = images.map((_, i) =>
        `<button type="button" class="pg-dot" data-i="${i}" aria-label="Photo ${i + 1}"></button>`
    ).join("");

    const count = document.createElement("div");
    count.className = "pg-count";

    host.append(prev, next, dots, count);

    function show(i) {
        index = (i + images.length) % images.length;

        img.removeAttribute("srcset");
        img.src = images[index];

        dots.querySelectorAll(".pg-dot").forEach((d, n) => d.classList.toggle("on", n === index));
        count.textContent = `${index + 1} / ${images.length}`;
    }

    prev.addEventListener("click", () => show(index - 1));
    next.addEventListener("click", () => show(index + 1));

    dots.addEventListener("click", (e) => {
        const d = e.target.closest(".pg-dot");
        if (d) show(Number(d.dataset.i));
    });

    // Mobile swipe
    let startX = null;

    host.addEventListener("touchstart", (e) => {
        startX = e.touches[0].clientX;
    }, { passive: true });

    host.addEventListener("touchend", (e) => {
        if (startX == null) return;
        const dx = e.changedTouches[0].clientX - startX;
        startX = null;

        if (Math.abs(dx) > 40) show(index + (dx < 0 ? 1 : -1));
    }, { passive: true });

    // Baaki photos pehle se load kar lo, taaki switch tez ho
    images.forEach((u) => {
        const pre = new Image();
        pre.src = u;
    });

    show(0);
}
