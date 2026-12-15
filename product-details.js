// =====================================================
// AYONIZA — PRODUCT DETAILS (product-details.js)
// product.html par ?id=<productId> ke hisaab se Firestore se
// product ki details laata hai aur "Product Details" section dikhata hai:
//   About (description), Key features, Specifications, Care instructions.
// Kuch bhi bhara na ho to section dikhta hi nahi.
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
const descParam = (params.get("desc") || "").trim();   // purane/static products ke liye fallback

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[c]));

const strList = (v, max, maxLen) =>
    (Array.isArray(v) ? v : [])
        .map((x) => String(x ?? "").trim().slice(0, maxLen))
        .filter(Boolean)
        .slice(0, max);

if (/^[A-Za-z0-9_-]{1,100}$/.test(productId)) {
    init();
}

async function init() {
    const data = await loadProduct();

    const description = String(data?.description || descParam || "").trim().slice(0, 1500);
    const highlights = strList(data?.highlights, 8, 120);
    const care = strList(data?.care, 8, 150);

    const specs = (Array.isArray(data?.specs) ? data.specs : [])
        .map((s) => ({
            label: String(s?.label ?? "").trim().slice(0, 40),
            value: String(s?.value ?? "").trim().slice(0, 150)
        }))
        .filter((s) => s.label && s.value)
        .slice(0, 12);

    if (!description && !highlights.length && !specs.length && !care.length) return;

    render({ description, highlights, specs, care });
}

// Gallery aur details dono ek hi Firestore read share karte hain
function loadProduct() {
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
                console.error("Product details load error:", error);
                return null;
            }
        })();
    }

    return window[key];
}

function render({ description, highlights, specs, care }) {
    document.head.insertAdjacentHTML("beforeend", `<style>
    .pd-section{background:#fff;border-top:1px solid #eadde2;padding:40px 0 20px;margin-top:30px}
    .pd-wrap{width:min(1000px,92%);margin:0 auto;font-family:var(--font-body,'Karla',sans-serif);color:#222}
    .pd-wrap h2{margin:0 0 22px;font-family:'Cormorant Garamond',Georgia,serif;font-size:clamp(1.6rem,3vw,2.2rem);color:#2D0B18;font-weight:600}
    .pd-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:30px}
    .pd-block{margin-bottom:26px}
    .pd-block h3{margin:0 0 10px;font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:#C5A059;font-weight:700}
    .pd-block p{margin:0;line-height:1.7;font-size:15px;white-space:pre-line}
    .pd-list{list-style:none;margin:0;padding:0;display:grid;gap:9px}
    .pd-list li{position:relative;padding-left:26px;line-height:1.55;font-size:15px}
    .pd-list.check li::before{content:"✓";position:absolute;left:0;top:0;color:#1c6b2b;font-weight:700}
    .pd-list.dot li::before{content:"";position:absolute;left:8px;top:.62em;width:6px;height:6px;border-radius:50%;background:#8c3b5a}
    .pd-specs{width:100%;border-collapse:collapse;font-size:15px}
    .pd-specs th,.pd-specs td{padding:10px 12px;text-align:left;vertical-align:top;border-bottom:1px solid #f0e9ec}
    .pd-specs th{width:42%;color:#6e213e;font-weight:600;background:#faf6f8}
    </style>`);

    const left = [];
    const right = [];

    if (description) {
        left.push(`<div class="pd-block"><h3>About this product</h3><p>${esc(description)}</p></div>`);
    }

    if (highlights.length) {
        left.push(`<div class="pd-block"><h3>Key features</h3>
            <ul class="pd-list check">${highlights.map((h) => `<li>${esc(h)}</li>`).join("")}</ul></div>`);
    }

    if (specs.length) {
        right.push(`<div class="pd-block"><h3>Specifications</h3>
            <table class="pd-specs"><tbody>${specs.map((s) =>
                `<tr><th scope="row">${esc(s.label)}</th><td>${esc(s.value)}</td></tr>`).join("")}</tbody></table></div>`);
    }

    if (care.length) {
        right.push(`<div class="pd-block"><h3>Care instructions</h3>
            <ul class="pd-list dot">${care.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>`);
    }

    const columns = [left, right].filter((c) => c.length);

    const section = document.createElement("section");
    section.id = "productDetailsSection";
    section.className = "pd-section";
    section.setAttribute("aria-labelledby", "pdTitle");
    section.innerHTML = `
      <div class="pd-wrap">
        <h2 id="pdTitle">Product Details</h2>
        <div class="pd-grid">${columns.map((c) => `<div>${c.join("")}</div>`).join("")}</div>
      </div>`;

    // Reviews ke upar, warna footer ke upar, warna page ke end me
    const reviews = document.getElementById("reviewsSection");
    const footer = document.querySelector("footer");

    if (reviews && reviews.parentNode) {
        reviews.parentNode.insertBefore(section, reviews);
    } else if (footer && footer.parentNode) {
        footer.parentNode.insertBefore(section, footer);
    } else {
        document.body.appendChild(section);
    }
}
