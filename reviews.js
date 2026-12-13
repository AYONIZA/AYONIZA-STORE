// =====================================================
// AYONIZA — CUSTOMER REVIEWS & RATINGS (reviews.js)
// product.html par ?id=<productId> ke hisaab se reviews dikhata hai.
// Customer login karke rating, review aur (max 3) photos de sakta hai.
// Review admin ke approve karne ke baad hi sabko dikhta hai.
// =====================================================

import { getApps, initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
    getFirestore, collection, query, where, getDocs, getDoc, doc, setDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const WORKER_URL = "https://ayoniza-payment.ayoniza-support.workers.dev";
const MAX_PHOTOS = 3;
const PAGE_SIZE = 5;
const MIN_TEXT = 10;
const MAX_TEXT = 1000;

const productId = (new URLSearchParams(window.location.search).get("id") || "").trim();

if (/^[A-Za-z0-9_-]{1,100}$/.test(productId)) {
    start();
}

function start() {

    // =================================================
    // STATE
    // =================================================

    let currentUser = null;
    let myReview = null;        // is customer ka apna review (agar diya ho)
    let reviews = [];           // approved reviews
    let shown = PAGE_SIZE;
    let rating = 0;
    let photos = [];            // { file, previewUrl }
    let submitting = false;

    // =================================================
    // HELPERS
    // =================================================

    const $ = (id) => document.getElementById(id);

    const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));

    // Sirf apne Cloudinary ki photos dikhao
    const safePhoto = (url) => /^https:\/\/res\.cloudinary\.com\//.test(String(url || ""));

    function starsHtml(n) {
        const full = Math.round(Number(n) || 0);
        let out = "";
        for (let i = 1; i <= 5; i++) {
            out += `<span class="${i <= full ? "rv-on" : "rv-off"}">★</span>`;
        }
        return `<span class="rv-stars" role="img" aria-label="${full} out of 5 stars">${out}</span>`;
    }

    function fmtDate(ts) {
        try {
            return ts.toDate().toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
        } catch {
            return "";
        }
    }

    function displayName(user) {
        const name = String(user.displayName || "").trim();
        if (!name) return "Customer";
        const parts = name.split(/\s+/);
        const first = parts[0];
        const last = parts.length > 1 ? parts[parts.length - 1][0].toUpperCase() + "." : "";
        return (first + " " + last).trim().slice(0, 50);
    }

    // =================================================
    // STYLES + SECTION
    // =================================================

    document.head.insertAdjacentHTML("beforeend", `<style>
    .rv-section{background:#fff;border-top:1px solid #eadde2;padding:40px 0 50px;margin-top:30px}
    .rv-wrap{width:min(1000px,92%);margin:0 auto;font-family:var(--font-body,'Karla',sans-serif);color:#222}
    .rv-wrap h2{margin:0 0 20px;font-family:'Cormorant Garamond',Georgia,serif;font-size:clamp(1.6rem,3vw,2.2rem);color:#2D0B18;font-weight:600}
    .rv-stars{letter-spacing:2px;white-space:nowrap}
    .rv-on{color:#C5A059}.rv-off{color:#ddd}
    .rv-top{display:flex;gap:30px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:22px}
    .rv-summary{display:flex;gap:26px;align-items:center;flex-wrap:wrap}
    .rv-avg{text-align:center}
    .rv-avg strong{display:block;font-size:44px;line-height:1;color:#6e213e;font-family:'Cormorant Garamond',Georgia,serif}
    .rv-avg small{display:block;color:#777;margin-top:4px;font-size:13px}
    .rv-bars{min-width:200px;display:grid;gap:5px;font-size:12px;color:#666}
    .rv-bar{display:flex;align-items:center;gap:8px}
    .rv-bar-track{flex:1;height:7px;background:#f0e9ec;border-radius:99px;overflow:hidden;min-width:110px}
    .rv-bar-fill{height:100%;background:#C5A059;border-radius:99px}
    .rv-cta{text-align:center}
    .rv-btn{display:inline-block;padding:11px 20px;border-radius:999px;border:1px solid #8c3b5a;background:#8c3b5a;color:#fff;cursor:pointer;font:600 14px var(--font-body,'Karla',sans-serif);text-decoration:none}
    .rv-btn:hover{background:#6e213e}
    .rv-btn.ghost{background:#fff;color:#8c3b5a}
    .rv-btn:disabled{opacity:.6;cursor:not-allowed}
    .rv-note{margin:10px 0 0;font-size:13px;color:#666;max-width:320px}
    .rv-form{border:1px solid #eadde2;border-radius:14px;padding:20px;background:#fcfafa;margin-bottom:26px}
    .rv-form h3{margin:0 0 14px;font-size:18px;color:#2D0B18}
    .rv-field{margin-bottom:14px}
    .rv-field label{display:block;font-weight:700;font-size:13px;margin-bottom:6px}
    .rv-field input[type=text],.rv-field textarea{width:100%;padding:11px;border:1px solid #ccc;border-radius:8px;font:inherit;background:#fff}
    .rv-field textarea{min-height:110px;resize:vertical}
    .rv-count{text-align:right;font-size:12px;color:#888;margin-top:3px}
    .rv-stars-input{display:flex;gap:4px}
    .rv-star-btn{background:none;border:0;font-size:32px;line-height:1;color:#ddd;cursor:pointer;padding:0 2px}
    .rv-star-btn.on{color:#C5A059}
    .rv-thumbs{display:flex;gap:10px;flex-wrap:wrap;margin-top:10px}
    .rv-thumb{position:relative;width:78px;height:78px}
    .rv-thumb img{width:100%;height:100%;object-fit:cover;border-radius:8px;border:1px solid #ddd}
    .rv-thumb button{position:absolute;top:-7px;right:-7px;width:22px;height:22px;border-radius:50%;border:0;background:#b42318;color:#fff;cursor:pointer;font-size:13px;line-height:1}
    .rv-msg{margin:12px 0 0;padding:10px 12px;border-radius:8px;font-size:14px;font-weight:600}
    .rv-msg.err{background:#fff1f0;color:#9f1c14}
    .rv-msg.ok{background:#e6f7eb;color:#1c6b2b}
    .rv-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:6px}
    .rv-item{padding:20px 0;border-top:1px solid #eee}
    .rv-item:first-child{border-top:0}
    .rv-item-head{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
    .rv-item h4{margin:8px 0 4px;font-size:16px;color:#2D0B18}
    .rv-item p{margin:6px 0;line-height:1.6;font-size:15px;white-space:pre-line}
    .rv-meta{font-size:12.5px;color:#777;display:flex;gap:10px;flex-wrap:wrap;align-items:center}
    .rv-badge{background:#e6f7eb;color:#1c6b2b;padding:2px 8px;border-radius:99px;font-weight:700;font-size:11.5px}
    .rv-photos{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
    .rv-photos img{width:84px;height:84px;object-fit:cover;border-radius:8px;border:1px solid #e4dade;cursor:zoom-in}
    .rv-empty{text-align:center;color:#777;padding:26px 0}
    .rv-more{text-align:center;margin-top:10px}
    .rv-lightbox{position:fixed;inset:0;background:rgba(0,0,0,.85);display:none;align-items:center;justify-content:center;z-index:5000;padding:20px;cursor:zoom-out}
    .rv-lightbox.show{display:flex}
    .rv-lightbox img{max-width:min(94vw,900px);max-height:90vh;border-radius:8px;background:#fff}
    </style>`);

    const section = document.createElement("section");
    section.id = "reviewsSection";
    section.className = "rv-section";
    section.setAttribute("aria-labelledby", "rvTitle");

    section.innerHTML = `
    <div class="rv-wrap">
      <h2 id="rvTitle">Customer Reviews</h2>

      <div class="rv-top">
        <div class="rv-summary" id="rvSummary"></div>
        <div class="rv-cta" id="rvCta"></div>
      </div>

      <form class="rv-form" id="rvForm" hidden novalidate>
        <h3>Write your review</h3>

        <div class="rv-field">
          <label>Your rating</label>
          <div class="rv-stars-input" id="rvStarsInput" role="radiogroup" aria-label="Your rating">
            ${[1, 2, 3, 4, 5].map((n) =>
                `<button type="button" class="rv-star-btn" data-v="${n}" role="radio" aria-checked="false" aria-label="${n} star${n > 1 ? "s" : ""}">★</button>`
            ).join("")}
          </div>
        </div>

        <div class="rv-field">
          <label for="rvTitleInput">Title (optional)</label>
          <input type="text" id="rvTitleInput" maxlength="100" placeholder="Sum it up in a few words">
        </div>

        <div class="rv-field">
          <label for="rvText">Your review</label>
          <textarea id="rvText" maxlength="${MAX_TEXT}" placeholder="How was the quality, finish and fit? (minimum ${MIN_TEXT} characters)"></textarea>
          <div class="rv-count"><span id="rvCount">0</span>/${MAX_TEXT}</div>
        </div>

        <div class="rv-field">
          <label>Add photos (optional, up to ${MAX_PHOTOS})</label>
          <input type="file" id="rvFiles" accept="image/jpeg,image/png,image/webp" multiple>
          <div class="rv-thumbs" id="rvThumbs"></div>
        </div>

        <div class="rv-msg" id="rvFormMsg" hidden></div>

        <div class="rv-actions">
          <button type="submit" class="rv-btn" id="rvSubmit">Submit review</button>
          <button type="button" class="rv-btn ghost" id="rvCancel">Cancel</button>
        </div>
      </form>

      <div id="rvList"></div>
      <div class="rv-more" id="rvMore" hidden>
        <button type="button" class="rv-btn ghost" id="rvMoreBtn">Show more reviews</button>
      </div>
    </div>`;

    const footer = document.querySelector("footer");
    if (footer && footer.parentNode) {
        footer.parentNode.insertBefore(section, footer);
    } else {
        document.body.appendChild(section);
    }

    const lightbox = document.createElement("div");
    lightbox.className = "rv-lightbox";
    lightbox.innerHTML = `<img alt="Review photo">`;
    document.body.appendChild(lightbox);

    lightbox.addEventListener("click", () => lightbox.classList.remove("show"));
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") lightbox.classList.remove("show");
    });

    // =================================================
    // SUMMARY + LIST
    // =================================================

    function renderSummary() {
        const el = $("rvSummary");
        const count = reviews.length;

        if (!count) {
            el.innerHTML = `<div class="rv-note" style="margin:0">No reviews yet. Be the first to share your experience!</div>`;
            return;
        }

        const total = reviews.reduce((s, r) => s + (Number(r.rating) || 0), 0);
        const avg = total / count;

        const dist = [5, 4, 3, 2, 1].map((n) => ({
            n,
            c: reviews.filter((r) => Number(r.rating) === n).length
        }));

        el.innerHTML = `
          <div class="rv-avg">
            <strong>${avg.toFixed(1)}</strong>
            ${starsHtml(avg)}
            <small>${count} review${count === 1 ? "" : "s"}</small>
          </div>
          <div class="rv-bars">
            ${dist.map((d) => `
              <div class="rv-bar">
                <span>${d.n}★</span>
                <span class="rv-bar-track"><span class="rv-bar-fill" style="display:block;width:${Math.round((d.c / count) * 100)}%"></span></span>
                <span>${d.c}</span>
              </div>`).join("")}
          </div>`;
    }

    function renderList(errorText) {
        const list = $("rvList");

        if (errorText) {
            list.innerHTML = `<div class="rv-empty">${esc(errorText)}</div>`;
            $("rvMore").hidden = true;
            return;
        }

        if (!reviews.length) {
            list.innerHTML = "";
            $("rvMore").hidden = true;
            return;
        }

        list.innerHTML = reviews.slice(0, shown).map((r) => {
            const pics = (Array.isArray(r.photos) ? r.photos : []).filter(safePhoto);

            return `
            <article class="rv-item">
              <div class="rv-item-head">${starsHtml(r.rating)}
                ${r.verifiedBuyer === true ? `<span class="rv-badge">Verified Buyer</span>` : ""}
              </div>
              ${r.title ? `<h4>${esc(r.title)}</h4>` : ""}
              <p>${esc(r.text)}</p>
              ${pics.length ? `<div class="rv-photos">${pics.map((u) =>
                  `<img src="${esc(u)}" alt="Customer photo" loading="lazy" data-full="${esc(u)}">`).join("")}</div>` : ""}
              <div class="rv-meta"><strong>${esc(r.userName || "Customer")}</strong><span>${esc(fmtDate(r.createdAt))}</span></div>
            </article>`;
        }).join("");

        $("rvMore").hidden = shown >= reviews.length;
    }

    $("rvList").addEventListener("click", (e) => {
        const img = e.target.closest("img[data-full]");
        if (!img) return;
        lightbox.querySelector("img").src = img.dataset.full;
        lightbox.classList.add("show");
    });

    $("rvMoreBtn").addEventListener("click", () => {
        shown += PAGE_SIZE;
        renderList();
    });

    async function loadReviews() {
        try {
            const snap = await getDocs(query(
                collection(db, "reviews"),
                where("productId", "==", productId),
                where("status", "==", "approved")
            ));

            reviews = snap.docs
                .map((d) => ({ id: d.id, ...d.data() }))
                .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));

            renderSummary();
            renderList();
        } catch (error) {
            console.error("Reviews load error:", error);
            renderSummary();
            renderList("Reviews are unavailable right now.");
        }
    }

    // =================================================
    // CALL TO ACTION (login / write / already reviewed)
    // =================================================

    function renderCta() {
        const cta = $("rvCta");

        if (!currentUser) {
            cta.innerHTML = `<a class="rv-btn" href="login.html">Log in to write a review</a>`;
            return;
        }

        if (myReview) {
            cta.innerHTML = `<p class="rv-note">${
                myReview.status === "approved"
                    ? "Thank you for reviewing this product!"
                    : "Thank you! Your review is awaiting approval and will appear here soon."
            }</p>`;
            return;
        }

        cta.innerHTML = `<button type="button" class="rv-btn" id="rvWriteBtn">Write a review</button>`;
        $("rvWriteBtn").addEventListener("click", () => {
            $("rvForm").hidden = false;
            $("rvForm").scrollIntoView({ behavior: "smooth", block: "center" });
        });
    }

    // =================================================
    // FORM
    // =================================================

    function showFormMessage(text, ok = false) {
        const el = $("rvFormMsg");
        el.textContent = text;
        el.className = "rv-msg " + (ok ? "ok" : "err");
        el.hidden = false;
    }

    function setRating(n) {
        rating = n;
        document.querySelectorAll("#rvStarsInput .rv-star-btn").forEach((b) => {
            const on = Number(b.dataset.v) <= n;
            b.classList.toggle("on", on);
            b.setAttribute("aria-checked", String(Number(b.dataset.v) === n));
        });
    }

    $("rvStarsInput").addEventListener("click", (e) => {
        const b = e.target.closest(".rv-star-btn");
        if (b) setRating(Number(b.dataset.v));
    });

    $("rvText").addEventListener("input", (e) => {
        $("rvCount").textContent = e.target.value.length;
    });

    function renderThumbs() {
        $("rvThumbs").innerHTML = photos.map((p, i) => `
            <div class="rv-thumb">
              <img src="${p.previewUrl}" alt="Selected photo ${i + 1}">
              <button type="button" data-remove="${i}" aria-label="Remove photo ${i + 1}">×</button>
            </div>`).join("");
    }

    $("rvThumbs").addEventListener("click", (e) => {
        const b = e.target.closest("[data-remove]");
        if (!b) return;
        const [removed] = photos.splice(Number(b.dataset.remove), 1);
        if (removed) URL.revokeObjectURL(removed.previewUrl);
        renderThumbs();
    });

    $("rvFiles").addEventListener("change", (e) => {
        const input = e.target;
        const files = [...(input.files || [])];
        input.value = "";
        $("rvFormMsg").hidden = true;

        for (const file of files) {
            if (photos.length >= MAX_PHOTOS) {
                showFormMessage(`You can add up to ${MAX_PHOTOS} photos.`);
                break;
            }
            if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
                showFormMessage("Please choose JPG, PNG or WEBP photos.");
                continue;
            }
            if (file.size > 15 * 1024 * 1024) {
                showFormMessage("A photo is too large (max 15 MB).");
                continue;
            }
            photos.push({ file, previewUrl: URL.createObjectURL(file) });
        }

        renderThumbs();
    });

    function resetForm() {
        $("rvForm").reset();
        photos.forEach((p) => URL.revokeObjectURL(p.previewUrl));
        photos = [];
        renderThumbs();
        setRating(0);
        $("rvCount").textContent = "0";
        $("rvFormMsg").hidden = true;
    }

    $("rvCancel").addEventListener("click", () => {
        if (submitting) return;
        resetForm();
        $("rvForm").hidden = true;
    });

    // Photo ko chhota karke (max 1000px, WEBP/JPEG) upload ke liye taiyar karo
    async function compressPhoto(file, maxSide = 1000) {
        let bitmap;
        try {
            bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
        } catch {
            throw new Error("One of the photos could not be opened. Please use JPG, PNG or WEBP.");
        }

        const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));

        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;

        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(bitmap, 0, 0, w, h);

        let blob = await new Promise((r) => canvas.toBlob(r, "image/webp", 0.82));
        if (!blob || blob.type !== "image/webp") {
            blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.85));
        }
        if (!blob) throw new Error("A photo could not be processed.");
        if (blob.size > 1.4 * 1024 * 1024) throw new Error("A photo is too large. Please choose a smaller one.");
        return blob;
    }

    async function uploadPhoto(file, token) {
        const blob = await compressPhoto(file);

        const res = await fetch(WORKER_URL + "/customer/upload-photo", {
            method: "POST",
            headers: {
                Authorization: "Bearer " + token,
                "Content-Type": blob.type
            },
            body: blob
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok || !data.success || !data.url) {
            throw new Error(data.message || "Photo could not be uploaded. Please try again.");
        }

        return data.url;
    }

    $("rvForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        if (submitting) return;

        const user = auth.currentUser;
        if (!user) {
            showFormMessage("Please log in to submit a review.");
            return;
        }

        const text = $("rvText").value.trim();
        const title = $("rvTitleInput").value.trim();

        if (rating < 1 || rating > 5) {
            showFormMessage("Please select a star rating.");
            return;
        }
        if (text.length < MIN_TEXT) {
            showFormMessage(`Please write at least ${MIN_TEXT} characters in your review.`);
            return;
        }

        submitting = true;
        const btn = $("rvSubmit");
        btn.disabled = true;
        $("rvCancel").disabled = true;
        $("rvFormMsg").hidden = true;

        try {
            const token = await user.getIdToken();
            const urls = [];

            for (let i = 0; i < photos.length; i++) {
                btn.textContent = `Uploading photo ${i + 1} of ${photos.length}...`;
                urls.push(await uploadPhoto(photos[i].file, token));
            }

            btn.textContent = "Submitting...";

            await setDoc(doc(db, "reviews", `${productId}_${user.uid}`), {
                productId,
                userId: user.uid,
                userName: displayName(user),
                rating,
                title,
                text,
                photos: urls,
                status: "pending",
                createdAt: serverTimestamp()
            });

            myReview = { status: "pending" };
            resetForm();
            $("rvForm").hidden = true;
            $("rvCta").innerHTML =
                `<div class="rv-msg ok" style="margin-top:0">Thank you! Your review has been submitted and will appear here after approval.</div>`;
        } catch (error) {
            console.error("Review submit error:", error);

            const message = error.code === "permission-denied"
                ? "You may have already reviewed this product, or your session expired. Please log in again."
                : (error.message || "Your review could not be submitted. Please try again.");

            showFormMessage(message);
        } finally {
            submitting = false;
            btn.disabled = false;
            btn.textContent = "Submit review";
            $("rvCancel").disabled = false;
        }
    });

    // =================================================
    // INIT
    // =================================================

    renderSummary();
    renderCta();
    loadReviews();

    onAuthStateChanged(auth, async (user) => {
        currentUser = user;
        myReview = null;

        if (user) {
            try {
                const mine = await getDoc(doc(db, "reviews", `${productId}_${user.uid}`));
                if (mine.exists()) myReview = mine.data();
            } catch (error) {
                console.error("My review check error:", error);
            }
        }

        renderCta();
    });
}
