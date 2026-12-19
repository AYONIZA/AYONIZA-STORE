// =====================================================
// AYONIZA — ADMIN (admin.js)
// Part 1: Order management
//   Flow: NEW -> PACKED -> SHIPMENT_CREATED -> PICKED_UP -> IN_TRANSIT -> DELIVERED
//         (+ CANCELLED with refundStatus)
// Part 2: Product + Stock management (Firestore collection "products")
// =====================================================

import { getApps, initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
    getFirestore, collection, getDocs, getDoc, addDoc, setDoc, updateDoc, deleteDoc, doc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const ADMIN_UIDS = [
    "t8lcx1r7jdSXowv4EPgxJA8FXKn1",
    "ZWCoYQo4EwN6T58bYcxbw27KN4D3"   // <-- Worker wale UID se match karo
];

const WORKER = "https://ayoniza-payment.ayoniza-support.workers.dev";
const WAREHOUSE_ID = "347486";
const TRACK_BASE_URL = "https://ayoniza.shop/track-order.html?orderId=";
const PAID_STATUSES = ["PAID", "SUCCESS", "VERIFIED"];
const DEFAULT_PARCEL = { weightKg: 0.2, lengthCm: 20, widthCm: 15, heightCm: 5 };
const CANCEL_REASONS = [
    "Out of stock",
    "Unable to fulfil order",
    "Customer requested cancellation",
    "Payment issue",
    "Address not serviceable",
    "Other"
];
const STATUS_RANK = { SHIPMENT_CREATED: 1, PICKED_UP: 2, IN_TRANSIT: 3, DELIVERED: 4 };

const ordersContainer = document.getElementById("ordersContainer");
const loadingEl = document.getElementById("loading");

const orderMap = new Map();
let current = null; // order currently open in a modal

// =====================================================
// HELPERS
// =====================================================

const $ = (id) => document.getElementById(id);

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[c]));

const money = (n) => "₹" + Number(n || 0).toLocaleString("en-IN");

function fmtDate(ts) {
    try { return ts ? ts.toDate().toLocaleString("en-IN") : "—"; }
    catch { return "—"; }
}

const isPaid = (o) => PAID_STATUSES.includes(String(o.paymentStatus || "").toUpperCase());

// Order Cashfree se paid hua hai ya (purane) Razorpay se
const isCashfree = (o) => String(o.paymentGateway || o.paymentProvider || "").toUpperCase() === "CASHFREE" || !!o.cashfreeOrderId;
const gatewayPaymentId = (o) => o.cashfreePaymentId || o.razorpayPaymentId || "";
const gatewayRefundId = (o) => o.cashfreeRefundId || o.razorpayRefundId || "";

function stageOf(o) {
    const s = String(o.orderStatus || "").toUpperCase();
    if (s === "CANCELLED" || s === "DELIVERED") return s;
    if (s === "IN_TRANSIT") return "IN_TRANSIT";
    if (s === "PICKED_UP" || s === "SHIPPED") return "PICKED_UP";
    if (o.awb || o.trackingNumber) return "SHIPMENT_CREATED"; // legacy ACCEPTED orders bhi yahin aayenge
    if (o.parcel) return "PACKED";
    if (s === "NEW" || s === "PLACED" || !s) return "NEW"; // checkout naye order ko PLACED status se save karta hai
    return "ACCEPTED"; // legacy: accepted par dimensions nahi bhari
}

async function adminFetch(path, body, method = "POST") {
    const user = auth.currentUser;
    if (!user) throw new Error("Admin session expire ho gayi. Dobara login karein.");
    const token = await user.getIdToken();
    const res = await fetch(WORKER + path, {
        method,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: method === "GET" ? undefined : JSON.stringify(body || {})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
        throw new Error(data.message || `Request failed (HTTP ${res.status})`);
    }
    return data;
}

async function busy(btn, text, fn) {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = text;
    try { return await fn(); }
    finally { btn.disabled = false; btn.textContent = old; }
}

const freshOrder = async (o) => {
    const snap = await getDoc(doc(db, "orders", o.firebaseId));
    if (!snap.exists()) throw new Error("Order Firestore me nahi mila.");
    return { firebaseId: snap.id, ...snap.data() };
};

const patchOrder = (o, fields) =>
    updateDoc(doc(db, "orders", o.firebaseId), { ...fields, updatedAt: serverTimestamp() });

// =====================================================
// EXTRA STYLES + MODALS (JS se inject, HTML change nahi chahiye)
// =====================================================

document.head.insertAdjacentHTML("beforeend", `<style>
.ord-btn{border:0;padding:11px 16px;border-radius:8px;cursor:pointer;font-weight:600;background:#f2f2f2;color:#222}
.ord-btn.primary{background:#111;color:#fff}
.ord-btn:disabled{opacity:.55;cursor:not-allowed}
.ord-warn{margin:10px 0;padding:10px 12px;border-radius:8px;background:#fff2cc;color:#8a6200;font-size:13px;font-weight:600}
.ord-info{margin:10px 0;padding:10px 12px;border-radius:8px;background:#f8f3f5;border:1px solid #eadde2;font-size:13px;line-height:1.6}
.ord-pill{display:inline-block;padding:4px 9px;border-radius:999px;font-size:12px;font-weight:700;background:#f2f2f2}
.ord-pill.ok{background:#d9f7df;color:#1c6b2b}.ord-pill.wait{background:#fff2cc;color:#8a6200}.ord-pill.bad{background:#fde4e1;color:#b42318}
.ord-grid2{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.modal select{width:100%;margin-top:7px;padding:11px;border:1px solid #ccc;border-radius:7px;font:inherit;background:#fff}
</style>`);

document.body.insertAdjacentHTML("beforeend", `
<div class="modal-backdrop" id="dimModal"><div class="modal">
  <h2>Parcel Dimensions</h2>
  <p id="dimOrderLabel"></p>
  <div class="ord-grid2">
    <label>Weight (kg)<input id="dimWeight" type="number" min="0.01" step="0.01"></label>
    <label>Length (cm)<input id="dimLength" type="number" min="1" step="0.1"></label>
    <label>Width (cm)<input id="dimWidth" type="number" min="1" step="0.1"></label>
    <label>Height (cm)<input id="dimHeight" type="number" min="1" step="0.1"></label>
  </div>
  <label>Shipping mode
    <select id="dimExpress"><option value="surface">Surface</option><option value="air">Air</option></select>
  </label>
  <div class="modal-actions">
    <button type="button" class="modal-close" id="dimCloseBtn">Close</button>
    <button type="button" class="modal-confirm" id="dimSaveBtn">Save Dimensions</button>
  </div>
</div></div>

<div class="modal-backdrop" id="cxlModal"><div class="modal">
  <h2>Cancel Order</h2>
  <p id="cxlOrderLabel"></p>
  <div id="cxlRefundNote" class="ord-info" hidden></div>
  <label>Reason
    <select id="cxlReasonSelect">${CANCEL_REASONS.map((r) => `<option>${esc(r)}</option>`).join("")}</select>
  </label>
  <label>Note (optional)<textarea id="cxlNote" placeholder="Extra details"></textarea></label>
  <div class="modal-actions">
    <button type="button" class="modal-close" id="cxlCloseBtn">Back</button>
    <button type="button" class="modal-confirm" id="cxlConfirmBtn">Confirm Cancel</button>
  </div>
</div></div>`);

const closeDim = () => { current = null; $("dimModal").classList.remove("show"); };
const closeCxl = () => { current = null; $("cxlModal").classList.remove("show"); };

$("dimCloseBtn").addEventListener("click", closeDim);
$("cxlCloseBtn").addEventListener("click", closeCxl);
$("dimModal").addEventListener("click", (e) => { if (e.target === $("dimModal")) closeDim(); });
$("cxlModal").addEventListener("click", (e) => { if (e.target === $("cxlModal")) closeCxl(); });

// =====================================================
// MANUAL AWB (FShip dashboard se banayi shipment ka AWB yahan daalein)
// =====================================================

document.body.insertAdjacentHTML("beforeend", `
<div class="modal-backdrop" id="awbModal"><div class="modal">
  <h2>Enter AWB Manually</h2>
  <p id="awbOrderLabel"></p>
  <div class="ord-info">FShip dashboard se shipment banane ke baad jo AWB (waybill) number mile, wo yahan daalein. Customer ko tracking link aur confirmation message mil jayega.</div>
  <label>AWB / Tracking number
    <input id="awbNumber" type="text" maxlength="40" placeholder="e.g. FSPP0004452569" autocomplete="off">
  </label>
  <label>Courier name
    <input id="awbCourier" type="text" maxlength="40" value="Fship" autocomplete="off">
  </label>
  <div class="modal-actions">
    <button type="button" class="modal-close" id="awbCloseBtn">Close</button>
    <button type="button" class="modal-confirm" id="awbSaveBtn">Save AWB</button>
  </div>
</div></div>`);

const closeAwb = () => { current = null; $("awbModal").classList.remove("show"); };
$("awbCloseBtn").addEventListener("click", closeAwb);
$("awbModal").addEventListener("click", (e) => { if (e.target === $("awbModal")) closeAwb(); });

function openAwbModal(o) {
    current = o;
    $("awbOrderLabel").textContent = `Order: ${o.orderId || o.firebaseId}`;
    $("awbNumber").value = o.manualShipment ? (o.awb || o.trackingNumber || "") : "";
    $("awbCourier").value = o.courier || "Fship";
    $("awbModal").classList.add("show");
    setTimeout(() => $("awbNumber").focus(), 50);
}

$("awbSaveBtn").addEventListener("click", async (e) => {
    const o = current;
    if (!o) return;

    const awb = $("awbNumber").value.trim().replace(/\s+/g, "");
    const courier = $("awbCourier").value.trim() || "Fship";

    if (!/^[A-Za-z0-9\-_/]{5,40}$/.test(awb)) {
        alert("Valid AWB number daalein (5 se 40 letters/numbers, bina space ke).");
        return;
    }

    try {
        await busy(e.target, "Saving...", async () => {
            const fresh = await freshOrder(o);
            const stage = stageOf(fresh);
            const editing = stage === "SHIPMENT_CREATED" && fresh.manualShipment === true;

            if (stage === "CANCELLED") throw new Error("Ye order cancel ho chuka hai (page refresh karein).");
            if (!isPaid(fresh)) throw new Error("Payment verified nahi hai.");
            if (!editing && (fresh.awb || fresh.trackingNumber || fresh.fshipOrderId)) {
                throw new Error("Is order ki shipment pehle se bani hui hai.");
            }
            if (!["NEW", "ACCEPTED", "PACKED", "SHIPMENT_CREATED"].includes(stage)) {
                throw new Error("Is stage par AWB nahi badla ja sakta.");
            }

            const trackingUrl = TRACK_BASE_URL + encodeURIComponent(fresh.orderId || fresh.firebaseId);
            const fields = {
                awb,
                trackingNumber: awb,
                courier,
                trackingUrl,
                manualShipment: true,
                orderStatus: "SHIPMENT_CREATED",
                statusSource: "ADMIN_MANUAL",
                pickupStatus: fresh.pickupStatus || "NOT_REQUESTED",
                notificationType: "ORDER_CONFIRMED",
                notificationTitle: "Order Confirmed",
                notificationMessage: confirmMessage(fresh, awb, courier),
                notificationCreatedAt: serverTimestamp(),
                notificationSent: false
            };
            if (!editing) fields.shippingCreatedAt = serverTimestamp();
            if (!fresh.acceptedAt) fields.acceptedAt = serverTimestamp();

            await patchOrder(o, fields);
        });
        closeAwb();
        await loadOrders();
    } catch (err) {
        alert("AWB save nahi hua:\n" + err.message);
    }
});

// =====================================================
// MESSAGES
// =====================================================

function confirmMessage(o, awb, courier = "Fship") {
    return `AYONIZA Order Confirmed ✅\n\nHi ${o.customerName || "Customer"},\n\n` +
        `Your order ${o.orderId} has been confirmed and shipment is created.\n\n` +
        `Amount: ${money(o.total)}\nTracking ID: ${awb}\nCourier: ${courier}\n\n` +
        `Track your order:\n${TRACK_BASE_URL + encodeURIComponent(o.orderId || o.firebaseId)}\n\n` +
        `Thank you for shopping with AYONIZA.`;
}

function cancelMessage(o, reason, refundStatus) {
    const refundLine = refundStatus && refundStatus !== "NONE"
        ? `\n\nRefund of ${money(o.total)} has been initiated to your original payment method. ` +
          `It usually reflects in 5-7 working days.`
        : "";
    return `AYONIZA Order Update\n\nHi ${o.customerName || "Customer"},\n\n` +
        `Your order ${o.orderId} has been cancelled.\n\nReason: ${reason}${refundLine}\n\n` +
        `For help, please contact AYONIZA support.`;
}

// =====================================================
// RENDER ORDERS
// =====================================================

const PICKUP_LABELS = {
    NOT_REQUESTED: ["Not requested", "wait"],
    REQUESTED: ["Requested", "wait"],
    SCHEDULED: ["Scheduled", "ok"],
    PICKED_UP: ["Picked up", "ok"]
};

const REFUND_LABELS = {
    NONE: ["No refund needed", ""],
    PENDING: ["Pending", "wait"],
    PROCESSING: ["Processing", "wait"],
    REFUNDED: ["Refunded", "ok"],
    FAILED: ["Failed", "bad"]
};

function pickupPill(o) {
    const [text, cls] = PICKUP_LABELS[o.pickupStatus || "NOT_REQUESTED"] || PICKUP_LABELS.NOT_REQUESTED;
    return `<span class="ord-pill ${cls}">${text}</span>`;
}

function refundBlock(o) {
    const st = o.refundStatus || (isPaid(o) ? "PENDING" : "NONE");
    const [text, cls] = REFUND_LABELS[st] || [st, ""];
    let html = `<div class="ord-info"><strong>Cancel reason:</strong> ${esc(o.cancelReason || "—")}${o.cancelledBy === "CUSTOMER" ? ' <span class="ord-pill">Customer ne cancel kiya</span>' : ""}<br>
        <strong>Refund:</strong> <span class="ord-pill ${cls}">${esc(text)}</span>`;
    if (gatewayRefundId(o)) html += `<br><strong>Refund ID:</strong> ${esc(gatewayRefundId(o))}`;
    if (o.refundError) html += `<br><span style="color:#b42318">${esc(o.refundError)}</span>`;
    html += `</div>`;

    if (isPaid(o)) {
        if (st === "FAILED" || st === "PENDING") {
            html += `<div class="admin-actions"><button class="ord-btn primary" data-action="retryrefund">Retry Refund</button></div>`;
        } else if (st === "PROCESSING") {
            html += `<div class="admin-actions"><button class="ord-btn" data-action="refundstatus">Check Refund Status</button></div>`;
        }
    }
    return html;
}

function actionsFor(o, stage) {
    const paid = isPaid(o);
    const manual = o.manualShipment === true;
    const awb = o.awb || o.trackingNumber;
    const awbBox = awb
        ? `<div class="ord-info"><strong>AWB:</strong> ${esc(awb)} (${esc(o.courier || "Fship")})${o.manualShipment ? " <span class=\"ord-pill\">Manual</span>" : ""}<br>
           <strong>Pickup:</strong> ${pickupPill(o)}
           ${o.lastTrackingStatus ? `<br><strong>Last tracking:</strong> ${esc(o.lastTrackingStatus)}` : ""}</div>`
        : "";
    const parcel = o.parcel
        ? `<div class="ord-info"><strong>Parcel:</strong> ${o.parcel.weightKg} kg | ${o.parcel.lengthCm} × ${o.parcel.widthCm} × ${o.parcel.heightCm} cm | ${esc(o.expressType || "surface")}</div>`
        : "";

    switch (stage) {
        case "NEW":
            return `${paid ? "" : `<div class="ord-warn">Payment ${esc(o.paymentStatus || "PENDING")} hai. Ye order paid order ki tarah process nahi hoga. Sirf cancel kar sakte hain.</div>`}
              <div class="admin-actions">
                <button class="accept-btn" data-action="accept" ${paid ? "" : "disabled"}>Accept Order</button>
                <button class="ord-btn" data-action="manualawb" ${paid ? "" : "disabled"}>Enter AWB (Manual)</button>
                <button class="cancel-btn" data-action="cancel">Cancel Order</button>
              </div>`;

        case "ACCEPTED":
            return `<div class="admin-actions">
                <button class="ord-btn primary" data-action="editdims">Enter Parcel Dimensions</button>
                <button class="ord-btn" data-action="manualawb">Enter AWB (Manual)</button>
                <button class="cancel-btn" data-action="cancel">Cancel Order</button></div>`;

        case "PACKED":
            return `${parcel}<div class="admin-actions">
                <button class="accept-btn" data-action="ship">Ready to Ship</button>
                <button class="ord-btn" data-action="editdims">Edit Dimensions</button>
                <button class="ord-btn" data-action="manualawb">Enter AWB (Manual)</button>
                <button class="cancel-btn" data-action="cancel">Cancel Order</button></div>`;

        case "SHIPMENT_CREATED":
            if (manual) {
                return `${awbBox}<div class="ord-info">Manual shipment hai. Label aur pickup FShip dashboard se karein.</div>
                <div class="admin-actions">
                <button class="ord-btn" data-action="manualawb">Edit AWB</button>
                <button class="ord-btn primary" data-action="markpicked">Mark Picked Up</button>
                <button class="cancel-btn" data-action="cancel">Cancel Order</button></div>`;
            }
            return `${awbBox}<div class="admin-actions">
                <button class="ord-btn primary" data-action="label">Print Label</button>
                <button class="ord-btn" data-action="pickup" ${["REQUESTED", "SCHEDULED"].includes(o.pickupStatus) ? "disabled" : ""}>Request Pickup</button>
                <button class="ord-btn" data-action="track">Check Tracking</button>
                <button class="ord-btn" data-action="markpicked">Mark Picked Up</button>
                <button class="cancel-btn" data-action="cancel">Cancel Order</button></div>`;

        case "PICKED_UP":
            if (manual) {
                return `${awbBox}<div class="admin-actions">
                <button class="ord-btn" data-action="markintransit">Mark In Transit</button>
                <button class="ord-btn primary" data-action="markdelivered">Mark Delivered</button></div>`;
            }
            return `${awbBox}<div class="admin-actions">
                <button class="ord-btn primary" data-action="label">Print Label</button>
                <button class="ord-btn" data-action="track">Check Tracking</button>
                <button class="ord-btn" data-action="markintransit">Mark In Transit</button>
                <button class="ord-btn" data-action="markdelivered">Mark Delivered</button></div>`;

        case "IN_TRANSIT":
            if (manual) {
                return `${awbBox}<div class="admin-actions">
                <button class="ord-btn primary" data-action="markdelivered">Mark Delivered</button></div>`;
            }
            return `${awbBox}<div class="admin-actions">
                <button class="ord-btn" data-action="track">Check Tracking</button>
                <button class="ord-btn" data-action="markdelivered">Mark Delivered</button></div>`;

        case "DELIVERED":
            return awbBox;

        case "CANCELLED":
            return refundBlock(o);

        default:
            return "";
    }
}

function createOrderCard(o) {
    const stage = stageOf(o);
    const card = document.createElement("article");
    card.className = "order-card";
    card.dataset.id = o.firebaseId;

    const items = (Array.isArray(o.items) ? o.items : []).map((i) => `
        <div class="item">
          <img src="${esc(i.image || "")}" alt="${esc(i.productName || "Product")}">
          <div class="item-info">
            <div class="item-name">${esc(i.productName || "Product")}</div>
            <div class="item-meta">Qty: ${Number(i.quantity || 1)} | Price: ${money(i.price)}</div>
            <div class="item-meta">Total: ${money(i.lineTotal)}</div>
          </div>
        </div>`).join("");

    const payClass = isPaid(o) ? "payment-status verified" : "payment-status pending";

    card.innerHTML = `
      <div class="order-header">
        <div>
          <div class="order-id">${esc(o.orderId || "No Order ID")}</div>
          <div class="order-date">${fmtDate(o.createdAt)}</div>
        </div>
        <div class="order-status">${esc(stage === "NEW" ? "NEW" : (o.orderStatus || stage))}</div>
      </div>
      <div class="order-grid">
        <section class="section">
          <h3>Customer</h3>
          <p><strong>Name:</strong> ${esc(o.customerName || "—")}</p>
          <p><strong>Email:</strong> ${esc(o.email || "—")}</p>
          <p><strong>Phone:</strong> ${esc(o.phone || "—")}</p>
          <h3>Delivery Address</h3>
          <p>${esc(o.address || "—")}${o.landmark ? "<br>" + esc(o.landmark) : ""}<br>
          ${esc(o.city || "")}, ${esc(o.state || "")} - ${esc(o.pincode || "")}<br>${esc(o.country || "India")}</p>
        </section>
        <section class="section">
          <h3>Order</h3>
          <div class="items">${items}</div>
          <div class="amount-box">Total: ${money(o.total)}</div>
          <p><strong>Payment:</strong> <span class="${payClass}">${esc(o.paymentStatus || "UNKNOWN")}</span></p>
          <p><strong>Method:</strong> ${esc(o.paymentMethod || "—")}</p>
          ${gatewayPaymentId(o) ? `<p><strong>Payment ID:</strong> ${esc(gatewayPaymentId(o))}</p>` : ""}
        </section>
        <section class="section" style="grid-column:1/-1">
          <h3>Order Action</h3>
          ${actionsFor(o, stage)}
          ${o.trackingUrl ? `<div class="ord-info"><strong>Customer tracking link</strong><br><a class="tracking-link" href="${esc(o.trackingUrl)}" target="_blank" rel="noopener">${esc(o.trackingUrl)}</a></div>` : ""}
          ${o.notificationMessage ? `<div class="notification-box"><strong>Customer Message</strong><div>${esc(o.notificationMessage).replace(/\n/g, "<br>")}</div></div>` : ""}
        </section>
      </div>`;
    return card;
}

// =====================================================
// LOAD ORDERS
// =====================================================

async function loadOrders() {
    try {
        if (loadingEl) loadingEl.hidden = false;
        if (ordersContainer) ordersContainer.innerHTML = "";

        const snap = await getDocs(collection(db, "orders"));
        const orders = snap.docs.map((d) => ({ firebaseId: d.id, ...d.data() }))
            .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));

        orderMap.clear();
        orders.forEach((o) => orderMap.set(o.firebaseId, o));

        const setText = (id, v) => { const el = $(id); if (el) el.textContent = v; };
        setText("totalOrders", orders.length);
        setText("newOrders", orders.filter((o) => stageOf(o) === "NEW").length);
        setText("shippedOrders", orders.filter((o) => ["PICKED_UP", "IN_TRANSIT"].includes(stageOf(o))).length);
        setText("deliveredOrders", orders.filter((o) => stageOf(o) === "DELIVERED").length);

        if (!orders.length) {
            ordersContainer.innerHTML = `<div class="empty">No orders found.</div>`;
            return;
        }
        orders.forEach((o) => ordersContainer.appendChild(createOrderCard(o)));
    } catch (err) {
        console.error("Order loading error:", err);
        ordersContainer.innerHTML = `<div class="empty"><strong>Orders load nahi ho paaye.</strong><br><br>${esc(err.message)}</div>`;
    } finally {
        if (loadingEl) loadingEl.hidden = true;
    }
}

// =====================================================
// STEP 2: ACCEPT -> DIMENSIONS
// =====================================================

function openDimModal(o) {
    current = o;
    const p = { ...DEFAULT_PARCEL, ...(o.parcel || {}) };
    $("dimOrderLabel").textContent = `Order: ${o.orderId}`;
    $("dimWeight").value = p.weightKg;
    $("dimLength").value = p.lengthCm;
    $("dimWidth").value = p.widthCm;
    $("dimHeight").value = p.heightCm;
    $("dimExpress").value = o.expressType || "surface";
    $("dimModal").classList.add("show");
}

$("dimSaveBtn").addEventListener("click", async (e) => {
    const o = current;
    if (!o) return;

    const parcel = {
        weightKg: Number($("dimWeight").value),
        lengthCm: Number($("dimLength").value),
        widthCm: Number($("dimWidth").value),
        heightCm: Number($("dimHeight").value)
    };
    if (Object.values(parcel).some((v) => !Number.isFinite(v) || v <= 0)) {
        alert("Weight, length, width aur height sab 0 se bade hone chahiye.");
        return;
    }

    try {
        await busy(e.target, "Saving...", async () => {
            const fresh = await freshOrder(o);
            if (stageOf(fresh) === "CANCELLED") throw new Error("Ye order cancel ho chuka hai (page refresh karein).");
            if (!isPaid(fresh)) throw new Error("Payment verified nahi hai. Order accept nahi ho sakta.");
            if (fresh.awb || fresh.trackingNumber) throw new Error("Shipment pehle se bani hui hai.");

            const fields = {
                parcel,
                expressType: $("dimExpress").value,
                orderStatus: "PACKED"
            };
            if (!fresh.acceptedAt) fields.acceptedAt = serverTimestamp();
            await patchOrder(o, fields);
        });
        closeDim();
        await loadOrders();
    } catch (err) {
        alert("Dimensions save nahi hui:\n" + err.message);
    }
});

// =====================================================
// STEP 3: READY TO SHIP -> FSHIP SHIPMENT
// =====================================================

async function shipOrder(o, btn) {
    await busy(btn, "Shipment ban rahi hai...", async () => {
        const fresh = await freshOrder(o); // double click / stale UI se duplicate rokne ke liye

        if (stageOf(fresh) === "CANCELLED") {
            throw new Error("Ye order cancel ho chuka hai (customer ne cancel kiya ho sakta hai). Page refresh karein.");
        }

        if (fresh.awb || fresh.trackingNumber || fresh.fshipOrderId) {
            throw new Error("Is order ki shipment pehle se bani hui hai.");
        }
        if (!isPaid(fresh)) throw new Error("Payment verified nahi hai.");
        if (!fresh.parcel) throw new Error("Pehle parcel dimensions save karein.");

        const p = fresh.parcel;
        const payload = {
            orderId: String(fresh.orderId || fresh.firebaseId || "").trim(),
            paymentGateway: isCashfree(fresh) ? "CASHFREE" : "RAZORPAY",
            cashfreeOrderId: String(fresh.cashfreeOrderId || "").trim(),
            cashfreePaymentId: String(fresh.cashfreePaymentId || "").trim(),
            razorpayOrderId: String(fresh.razorpayOrderId || "").trim(),
            razorpayPaymentId: String(fresh.razorpayPaymentId || "").trim(),
            warehouseId: WAREHOUSE_ID,
            customerName: String(fresh.customerName || fresh.name || "").trim(),
            customerPhone: String(fresh.phone || fresh.mobile || "").trim(),
            customerEmail: String(fresh.email || "").trim(),
            addressLine1: String(fresh.address || "").trim(),
            addressLine2: String(fresh.addressLine2 || "").trim(),
            landmark: String(fresh.landmark || "").trim(),
            pincode: String(fresh.pincode || fresh.pinCode || "").trim(),
            city: String(fresh.city || "").trim(),
            state: String(fresh.state || "").trim(),
            country: String(fresh.country || "India").trim(),
            amount: Number(fresh.total ?? fresh.amount ?? 0),
            paymentMode: "PREPAID",
            weightKg: p.weightKg,
            lengthCm: p.lengthCm,
            widthCm: p.widthCm,
            heightCm: p.heightCm,
            expressType: fresh.expressType || "surface",
            items: Array.isArray(fresh.items) ? fresh.items : []
        };

        const missing = [];
        if (payload.paymentGateway === "CASHFREE") {
            if (!payload.cashfreeOrderId) missing.push("Cashfree Order ID");
            if (!payload.cashfreePaymentId) missing.push("Cashfree Payment ID");
        } else {
            if (!payload.razorpayOrderId) missing.push("Razorpay Order ID");
            if (!payload.razorpayPaymentId) missing.push("Razorpay Payment ID");
        }
        if (!payload.customerName) missing.push("customer name");
        if (!payload.customerPhone) missing.push("phone");
        if (!payload.addressLine1) missing.push("address");
        if (!/^\d{6}$/.test(payload.pincode)) missing.push("6-digit pincode");
        if (!payload.city) missing.push("city");
        if (!payload.items.length) missing.push("products");
        if (missing.length) throw new Error("Order me missing/invalid: " + missing.join(", "));

        const r = await adminFetch("/fship/create-shipment", payload);
        if (!r.awb) throw new Error("FShip ne AWB return nahi kiya.");

        const trackingUrl = TRACK_BASE_URL + encodeURIComponent(fresh.orderId || fresh.firebaseId);
        try {
            await patchOrder(o, {
                orderStatus: "SHIPMENT_CREATED",
                courier: "Fship",
                awb: String(r.awb),
                trackingNumber: String(r.awb),
                fshipOrderId: r.fshipOrderId ? String(r.fshipOrderId) : "",
                trackingUrl,
                shippingWarehouseId: WAREHOUSE_ID,
                shippingCreatedAt: serverTimestamp(),
                pickupStatus: "NOT_REQUESTED",
                notificationType: "ORDER_CONFIRMED",
                notificationTitle: "Order Confirmed",
                notificationMessage: confirmMessage(fresh, r.awb),
                notificationCreatedAt: serverTimestamp(),
                notificationSent: false
            });
        } catch (saveErr) {
            // Shipment FShip par ban chuki hai, isliye AWB kho na jaye.
            alert(`IMPORTANT: FShip shipment ban gayi (AWB: ${r.awb}) lekin Firestore save fail hua.\nAWB note kar lo aur dobara "Ready to Ship" mat dabana.\n\n${saveErr.message}`);
            throw saveErr;
        }
    });
    await loadOrders();
}

// =====================================================
// STEP 4: LABEL / PICKUP / TRACKING
// =====================================================

async function printLabel(o, btn) {
    const win = window.open("", "_blank"); // popup blocker se bachne ke liye pehle khol do
    try {
        await busy(btn, "Label la raha hai...", async () => {
            const r = await adminFetch("/fship/label", {
                awb: o.awb || o.trackingNumber,
                orderId: o.orderId,
                fshipOrderId: o.fshipOrderId || "",
                pickupOrderId: o.pickupOrderId || ""
            });

            if (r.labelUrl) {
                if (win) win.location.href = r.labelUrl;
                await patchOrder(o, { labelUrl: r.labelUrl });
            } else if (r.labelBase64) {
                const bytes = Uint8Array.from(atob(r.labelBase64), (c) => c.charCodeAt(0));
                const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
                if (win) win.location.href = url;
            } else {
                throw new Error("FShip ne label return nahi kiya. FShip panel se label download karein.");
            }
        });
    } catch (err) {
        if (win) win.close();
        throw err;
    }
}

async function requestPickup(o, btn) {
    await busy(btn, "Pickup request ho raha hai...", async () => {
        const r = await adminFetch("/fship/pickup", {
            awb: o.awb || o.trackingNumber,
            orderId: o.orderId,
            fshipOrderId: o.fshipOrderId || ""
        });
        await patchOrder(o, {
            pickupStatus: "REQUESTED",
            pickupRequestedAt: serverTimestamp(),
            pickupOrderId: r.pickupOrderId ? String(r.pickupOrderId) : "",
            pickupMessage: String(r.message || "")
        });
    });
    await loadOrders();
}

async function checkTracking(o, btn) {
    await busy(btn, "Checking...", async () => {
        const r = await adminFetch("/fship/track", {
            awb: o.awb || o.trackingNumber,
            orderId: o.orderId
        });

        const fields = { lastTrackingStatus: String(r.trackingStatus || ""), lastTrackedAt: serverTimestamp() };
        const mapped = r.mappedStatus;
        const currentRank = STATUS_RANK[stageOf(o)] || 0;

        // Sirf aage badhne wale status apply karo, peeche nahi.
        if (mapped && (STATUS_RANK[mapped] || 0) > currentRank) {
            fields.orderStatus = mapped;
            fields.statusSource = "FSHIP_TRACKING";
            if (mapped === "PICKED_UP") fields.pickupStatus = "PICKED_UP";
            if (mapped === "IN_TRANSIT" || mapped === "DELIVERED") fields.pickupStatus = "PICKED_UP";
        }
        await patchOrder(o, fields);
    });
    await loadOrders();
}

async function manualStatus(o, status, label) {
    const ok = confirm(`"${label}" manually mark kar rahe ho (FShip se confirm nahi hua). Continue?`);
    if (!ok) return;
    const fields = { orderStatus: status, statusSource: "ADMIN_MANUAL" };
    if (status !== "SHIPMENT_CREATED") fields.pickupStatus = "PICKED_UP";
    await patchOrder(o, fields);
    await loadOrders();
}

// =====================================================
// STEP 5: CANCEL + RAZORPAY REFUND
// =====================================================

function openCancelModal(o) {
    current = o;
    $("cxlOrderLabel").textContent = `Order: ${o.orderId}`;
    $("cxlReasonSelect").value = CANCEL_REASONS[0];
    $("cxlNote").value = "";

    const note = $("cxlRefundNote");
    if (isPaid(o)) {
        note.hidden = false;
        note.textContent = `Customer ne ${money(o.total)} pay kiya hai. Cancel confirm karne par poori paid amount payment gateway se refund hone ke liye bheji jayegi.`;
    } else {
        note.hidden = false;
        note.textContent = "Payment complete nahi hai, isliye refund nahi bheja jayega.";
    }
    $("cxlModal").classList.add("show");
}

async function startRefund(o) {
    try {
        if (isCashfree(o)) {
            const r = await adminFetch("/cashfree/refund", {
                orderId: o.orderId || o.firebaseId,
                cashfreeOrderId: o.cashfreeOrderId || o.firebaseId
            });
            return {
                refundStatus: r.refundStatus,
                cashfreeRefundId: r.refundId || "",
                refundAmount: Number(r.amountPaise || 0) / 100,
                refundError: "",
                refundUpdatedAt: serverTimestamp()
            };
        }

        const r = await adminFetch("/razorpay/refund", {
            orderId: o.orderId || o.firebaseId,
            razorpayPaymentId: o.razorpayPaymentId,
            razorpayOrderId: o.razorpayOrderId
        });
        return {
            refundStatus: r.refundStatus,
            razorpayRefundId: r.refundId || "",
            refundAmount: Number(r.amountPaise || 0) / 100,
            refundError: "",
            refundUpdatedAt: serverTimestamp()
        };
    } catch (err) {
        return { refundStatus: "FAILED", refundError: err.message, refundUpdatedAt: serverTimestamp() };
    }
}

$("cxlConfirmBtn").addEventListener("click", async (e) => {
    const o = current;
    if (!o) return;

    const reasonBase = $("cxlReasonSelect").value;
    const note = $("cxlNote").value.trim();
    const reason = note ? `${reasonBase} — ${note}` : reasonBase;

    let manualCancelAwb = "";

    try {
        await busy(e.target, "Cancelling...", async () => {
            const fresh = await freshOrder(o);
            const stage = stageOf(fresh);

            if (stage === "CANCELLED") throw new Error("Order pehle se cancelled hai.");
            if (["PICKED_UP", "IN_TRANSIT", "DELIVERED"].includes(stage)) {
                throw new Error("Parcel pickup ho chuka hai. Ab cancel nahi ho sakta (return/RTO process alag hoga).");
            }

            // 1) Shipment bani hui hai to pehle FShip par cancel
            const awb = fresh.awb || fresh.trackingNumber;
            let shipmentCancelled = false;
            if (awb && fresh.manualShipment) {
                manualCancelAwb = awb; // manual shipment: FShip dashboard se cancel karni hogi
            } else if (awb) {
                try {
                    await adminFetch("/fship/cancel", { awb, orderId: fresh.orderId, reason });
                    shipmentCancelled = true;
                } catch (err) {
                    const go = confirm(
                        `FShip par shipment cancel nahi hui:\n${err.message}\n\n` +
                        `Phir bhi order cancel karein? (FShip panel se AWB ${awb} manually cancel karna padega)`
                    );
                    if (!go) throw new Error("Cancel roka gaya.");
                }
            }

            // 2) Paid hai to Razorpay refund
            let refund = { refundStatus: "NONE" };
            if (isPaid(fresh)) refund = await startRefund(fresh);

            // 3) Firestore update
            await patchOrder(o, {
                orderStatus: "CANCELLED",
                cancelReason: reason,
                cancelledAt: serverTimestamp(),
                shipmentCancelled,
                ...refund,
                notificationType: "ORDER_CANCELLED",
                notificationTitle: "Order Cancelled",
                notificationMessage: cancelMessage(fresh, reason, refund.refundStatus === "FAILED" ? "NONE" : refund.refundStatus),
                notificationCreatedAt: serverTimestamp(),
                notificationSent: false
            });

            // If a GST invoice was already issued, create an idempotent draft.
            // No invoice means no GST credit note draft; GST module absence must
            // never undo a successful order cancellation/refund workflow.
            if (typeof window.AYONIZA_GST_CREATE_CREDIT_NOTE_DRAFT === "function") {
                try {
                    const draftResult = await window.AYONIZA_GST_CREATE_CREDIT_NOTE_DRAFT(
                        fresh.firebaseId, "CANCELLATION", reason
                    );
                    if (draftResult?.noInvoice) {
                        console.info("AYONIZA GST: no issued invoice; no credit note draft required.");
                    }
                } catch (gstErr) {
                    console.error("Order cancelled, but GST credit note draft creation failed:", gstErr);
                    alert("Order cancel ho gaya, lekin GST Credit Note draft nahi ban saka. GST Management mein invoice check karein. Error: " + gstErr.message);
                }
            } else {
                console.warn("GST module callback unavailable; cancellation completed without automatic credit note draft.");
            }

            if (refund.refundStatus === "FAILED") {
                alert("Order cancel ho gaya, lekin refund fail hua:\n" + refund.refundError + "\n\nOrder card me 'Retry Refund' dabayein.");
            }
        });
        closeCxl();
        await loadOrders();
        if (manualCancelAwb) {
            alert(`Order cancel ho gaya. IMPORTANT: FShip dashboard me AWB ${manualCancelAwb} ko bhi manually cancel karna na bhoolein.`);
        }
    } catch (err) {
        if (err.message !== "Cancel roka gaya.") alert("Cancel nahi hua:\n" + err.message);
    }
});

async function retryRefund(o, btn) {
    await busy(btn, "Refund bhej raha hai...", async () => {
        const fresh = await freshOrder(o);
        if (fresh.refundStatus === "REFUNDED") throw new Error("Refund pehle hi complete hai.");
        const refund = await startRefund(fresh);
        await patchOrder(o, refund);
        if (refund.refundStatus === "FAILED") throw new Error(refund.refundError);
    });
    await loadOrders();
}

async function checkRefundStatus(o, btn) {
    await busy(btn, "Checking...", async () => {
        if (!gatewayRefundId(o)) throw new Error("Refund ID nahi mila.");
        const r = isCashfree(o)
            ? await adminFetch(
                `/cashfree/refund-status?orderId=${encodeURIComponent(o.cashfreeOrderId || o.firebaseId)}&refundId=${encodeURIComponent(o.cashfreeRefundId)}`,
                null, "GET"
              )
            : await adminFetch(
                `/razorpay/refund-status?refundId=${encodeURIComponent(o.razorpayRefundId)}`,
                null, "GET"
              );
        await patchOrder(o, { refundStatus: r.refundStatus, refundUpdatedAt: serverTimestamp() });
    });
    await loadOrders();
}

// =====================================================
// ORDERS CLICK HANDLER (event delegation)
// =====================================================

ordersContainer?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn || btn.disabled) return;
    const card = btn.closest("[data-id]");
    const o = card && orderMap.get(card.dataset.id);
    if (!o) return;

    try {
        switch (btn.dataset.action) {
            case "accept":
            case "editdims": openDimModal(o); break;
            case "cancel": openCancelModal(o); break;
            case "manualawb": openAwbModal(o); break;
            case "ship": await shipOrder(o, btn); break;
            case "label": await printLabel(o, btn); break;
            case "pickup": await requestPickup(o, btn); break;
            case "track": await checkTracking(o, btn); break;
            case "markpicked": await manualStatus(o, "PICKED_UP", "Picked Up"); break;
            case "markintransit": await manualStatus(o, "IN_TRANSIT", "In Transit"); break;
            case "markdelivered": await manualStatus(o, "DELIVERED", "Delivered"); break;
            case "retryrefund": await retryRefund(o, btn); break;
            case "refundstatus": await checkRefundStatus(o, btn); break;
        }
    } catch (err) {
        console.error(err);
        alert(err.message || "Kuch galat hua.");
    }
});

// =====================================================
// =====================================================
// PART 2: PRODUCTS + STOCK
// Collection: "products"
// Fields: name, price, category, discount, stock, image, description, listed
// =====================================================
// =====================================================

const CATEGORY_LABELS = {
    earrings: "Earrings", bracelets: "Bracelets", sets: "Jewellery Sets",
    kamarbandh: "Kamarbandh", necklaces: "Necklaces", hathphool: "Hathphool",
    "hair-accessories": "Hair Accessories", anklets: "Anklets", rings: "Rings"
};

let products = [];

// Purane documents me field names thode alag ho sakte hain, isliye fallbacks
const pName = (p) => p.name || p.title || p.productName || "Unnamed";
const pImage = (p) => p.image || p.img || p.imageUrl || p.imagePath || "";
const pListed = (p) => (p.listed ?? p.isListed ?? p.active ?? true) !== false;

function flash(id, text, isError = false) {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
    el.style.background = isError ? "#fde4e1" : "#f2f7f3";
    el.style.color = isError ? "#b42318" : "#1c6b2b";
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 5000);
}

async function loadProducts() {
    const manage = $("productListContainer");
    const stock = $("stockProductsContainer");
    if (manage) manage.innerHTML = `<div class="product-manager-empty">Loading products...</div>`;
    if (stock) stock.innerHTML = `<div class="empty">Loading products...</div>`;

    try {
        await loadCategories();
        const snap = await getDocs(collection(db, "products"));
        products = snap.docs.map((d) => ({ id: d.id, ...d.data() }))
            .sort((a, b) => pName(a).localeCompare(pName(b)));
        renderManage();
        renderStock();
    } catch (err) {
        console.error("Products load error:", err);
        const msg = err.code === "permission-denied"
            ? "Firestore rules me 'products' collection ka read/write permission nahi hai."
            : err.message;
        const html = `<strong>Products load nahi ho paaye.</strong><br><br>${esc(msg)}`;
        if (manage) manage.innerHTML = `<div class="product-manager-empty">${html}</div>`;
        if (stock) stock.innerHTML = `<div class="empty">${html}</div>`;
    }
}

function renderManage() {
    const box = $("productListContainer");
    if (!box) return;
    if (!products.length) {
        box.innerHTML = `<div class="product-manager-empty">Abhi koi product nahi hai. Upar form se pehla product add karein.</div>`;
        return;
    }
    box.innerHTML = products.map((p) => {
        const listed = pListed(p);
        return `
        <div class="product-manage-card" data-id="${esc(p.id)}">
          <div class="product-manage-top">
            <img class="product-manage-image" src="${esc(pImage(p))}" alt="${esc(pName(p))}">
            <div>
              <h4 class="product-manage-name">${esc(pName(p))}</h4>
              <p class="product-manage-meta">${money(p.price)}${Number(p.discount) ? ` | ${Number(p.discount)}% off` : ""}</p>
              <p class="product-manage-meta">${esc(CATEGORY_LABELS[p.category] || p.category || "—")} | Stock: ${Number(p.stock || 0)}</p>
              <span class="product-list-status ${listed ? "listed" : "unlisted"}">${listed ? "Listed" : "Unlisted"}</span>
            </div>
          </div>
          <div class="product-manage-actions">
            <button type="button" class="product-edit-btn" data-action="edit">Edit</button>
            <button type="button" class="product-toggle-btn" data-action="toggle">${listed ? "Unlist" : "List"}</button>
            <button type="button" class="product-delete-btn" data-action="delete">Delete</button>
          </div>
        </div>`;
    }).join("");
}

function renderStock() {
    const box = $("stockProductsContainer");
    if (!box) return;
    if (!products.length) {
        box.innerHTML = `<div class="empty">Koi product nahi mila.</div>`;
        return;
    }
    box.innerHTML = products.map((p) => {
        const s = Number(p.stock || 0);
        const cls = s <= 0 ? "out" : s <= 5 ? "low" : "available";
        const txt = s <= 0 ? "Out of stock" : s <= 5 ? `Low stock: ${s}` : `In stock: ${s}`;
        return `
        <div class="stock-product-card" data-id="${esc(p.id)}">
          <div class="stock-product-top">
            <img class="stock-product-image" src="${esc(pImage(p))}" alt="${esc(pName(p))}">
            <div>
              <h4 class="stock-product-name">${esc(pName(p))}</h4>
              <p class="stock-product-price">${money(p.price)}</p>
            </div>
          </div>
          <div class="stock-product-stock-row">
            <label>Stock</label>
            <input class="stock-input" type="number" min="0" step="1" value="${s}">
            <button type="button" class="stock-save-btn" data-action="savestock">Save</button>
          </div>
          <div class="stock-current ${cls}">${txt}</div>
        </div>`;
    }).join("");
}

// ---------- Add / Edit form ----------

function resetProductForm() {
    $("productForm").reset();
    $("editingProductId").value = "";
    $("productDiscountInput").value = 0;
    $("productStockInput").value = 0;
    $("productListedInput").checked = true;
    $("productFormTitle").textContent = "Add New Product";
    $("productSubmitBtn").textContent = "Add Product";
    $("productCancelEditBtn").hidden = true;
}

function startEditProduct(p) {
    $("editingProductId").value = p.id;
    $("productNameInput").value = p.name || p.title || p.productName || "";
    $("productPriceInput").value = p.price ?? 0;
    $("productCategoryInput").value = p.category || "earrings";
    $("productDiscountInput").value = p.discount ?? 0;
    $("productStockInput").value = p.stock ?? 0;
    $("productImageInput").value = pImage(p);
    setProductImages(Array.isArray(p.images) && p.images.length ? p.images : [pImage(p)]);
    fillProductDetailFields(p);
    $("productDescriptionInput").value = p.description || "";
    $("productListedInput").checked = pListed(p);
    $("productFormTitle").textContent = "Edit Product";
    $("productSubmitBtn").textContent = "Update Product";
    $("productCancelEditBtn").hidden = false;
    $("productForm").scrollIntoView({ behavior: "smooth", block: "start" });
}

$("productForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();

    if (photoUploading) {
        flash("productAdminMessage", "Photo upload ho rahi hai, thoda ruk kar dobara dabayein.", true);
        return;
    }
    const btn = $("productSubmitBtn");
    const editingId = $("editingProductId").value;

    const data = {
        name: $("productNameInput").value.trim(),
        price: Number($("productPriceInput").value),
        category: $("productCategoryInput").value,
        discount: Number($("productDiscountInput").value || 0),
        stock: Math.max(0, Math.floor(Number($("productStockInput").value || 0))),
        image: $("productImageInput").value.trim(),
        images: collectProductImages(),
        highlights: parseLinesText($("productHighlightsInput")?.value, 8, 120),
        specs: parseSpecsText($("productSpecsInput")?.value).specs,
        care: parseLinesText($("productCareInput")?.value, 8, 150),
        description: $("productDescriptionInput").value.trim(),
        listed: $("productListedInput").checked,
        updatedAt: serverTimestamp()
    };

    if (!data.name || !Number.isFinite(data.price) || data.price < 0 || !data.image) {
        flash("productAdminMessage", "Name, valid price aur image zaroori hain.", true);
        return;
    }

    const specCheck = parseSpecsText($("productSpecsInput")?.value);
    if (specCheck.bad.length) {
        flash("productAdminMessage",
            `Specifications me "${specCheck.bad[0]}" line galat hai. Format: Naam: Value (beech me ':' zaroori hai).`, true);
        return;
    }

    btn.disabled = true;
    btn.textContent = "Saving...";
    try {
        if (editingId) {
            await updateDoc(doc(db, "products", editingId), data);
            flash("productAdminMessage", "Product update ho gaya.");
        } else {
            await addDoc(collection(db, "products"), { ...data, createdAt: serverTimestamp() });
            flash("productAdminMessage", "Product add ho gaya.");
        }
        resetProductForm();
        await loadProducts();
    } catch (err) {
        console.error(err);
        flash("productAdminMessage", "Save nahi hua: " + err.message, true);
    } finally {
        btn.disabled = false;
        btn.textContent = $("editingProductId").value ? "Update Product" : "Add Product";
    }
});

$("productCancelEditBtn")?.addEventListener("click", resetProductForm);

// ---------- Product photos (max 5): Cloudinary, Worker se signature ke saath ----------

const MAX_PRODUCT_PHOTOS = 5;
const PHOTO_HELP_TEXT = "Computer/phone se 5 tak photos chunein. Pehli photo \"Main\" hogi (shop me wahi dikhti hai).";

let photoUploading = false;
let productImages = [];   // is product ki saari photos ke URLs

const photoWrap = document.createElement("div");
photoWrap.innerHTML = `
  <div style="margin-top:8px">
    <input type="file" id="productPhotoFile" accept="image/jpeg,image/png,image/webp" multiple style="width:100%">
  </div>
  <div id="productPhotoGrid" style="display:flex;gap:10px;flex-wrap:wrap;margin-top:10px"></div>
  <div id="productPhotoStatus" style="font-size:12px;margin-top:6px;color:#666">${PHOTO_HELP_TEXT}</div>`;

const imageField = $("productImageInput")?.closest(".product-form-field");
if (imageField) imageField.appendChild(photoWrap);

function setPhotoStatus(text, kind = "") {
    const el = $("productPhotoStatus");
    if (!el) return;
    el.textContent = text;
    el.style.color = kind === "err" ? "#b42318" : kind === "ok" ? "#1c6b2b" : "#666";
}

// Main (URL wali field) sabse pehle, baaki uske baad
function collectProductImages() {
    const main = ($("productImageInput")?.value || "").trim();
    const rest = productImages.filter((u) => u && u !== main);
    return (main ? [main, ...rest] : rest).slice(0, MAX_PRODUCT_PHOTOS);
}

function setProductImages(list) {
    productImages = (Array.isArray(list) ? list : []).filter(Boolean).slice(0, MAX_PRODUCT_PHOTOS);
    renderPhotoGrid();
}

function renderPhotoGrid() {
    const grid = $("productPhotoGrid");
    if (!grid) return;

    const list = collectProductImages();

    grid.innerHTML = list.map((url, i) => `
      <div style="width:92px;text-align:center">
        <div style="position:relative;width:92px;height:92px">
          <img src="${esc(url)}" alt="Photo ${i + 1}"
            style="width:100%;height:100%;object-fit:cover;border-radius:8px;border:2px solid ${i === 0 ? "#1c6b2b" : "#ddd"};background:#f5f5f5">
          ${i === 0 ? `<span style="position:absolute;left:4px;bottom:4px;background:#1c6b2b;color:#fff;font-size:10px;font-weight:700;padding:2px 6px;border-radius:99px">Main</span>` : ""}
          <button type="button" data-photo-remove="${i}" aria-label="Photo hatayein"
            style="position:absolute;top:-7px;right:-7px;width:22px;height:22px;border-radius:50%;border:0;background:#b42318;color:#fff;cursor:pointer;font-size:13px;line-height:1">×</button>
        </div>
        ${i === 0 ? "" : `<button type="button" data-photo-main="${i}"
            style="margin-top:5px;border:0;background:#f2f2f2;border-radius:6px;padding:4px 6px;font-size:11px;cursor:pointer">Make main</button>`}
      </div>`).join("");

    const left = MAX_PRODUCT_PHOTOS - list.length;
    const fileInput = $("productPhotoFile");
    if (fileInput) fileInput.disabled = left <= 0;
}

// Photo ko chhota karke (max 1200px, WEBP/JPEG) upload ke liye taiyar karta hai
async function compressPhoto(file, maxSide = 1200) {
    let bitmap;
    try {
        bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    } catch {
        throw new Error("Ye photo khul nahi paayi. JPG, PNG ya WEBP photo use karein.");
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

    let blob = await new Promise((r) => canvas.toBlob(r, "image/webp", 0.85));
    if (!blob || blob.type !== "image/webp") {
        blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.88));
    }
    if (!blob) throw new Error("Photo process nahi ho paayi.");
    return blob;
}

async function uploadProductPhoto(file) {
    const user = auth.currentUser;
    if (!user) throw new Error("Admin session expire ho gayi. Dobara login karein.");

    const blob = await compressPhoto(file);

    if (blob.size > 5 * 1024 * 1024) {
        throw new Error("Photo bahut badi hai. Koi chhoti photo chunein.");
    }

    // 1) Worker se upload ki permission (signature) lo
    const token = await user.getIdToken();

    const sigRes = await fetch(WORKER + "/admin/upload-signature", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json"
        },
        body: "{}"
    });

    const sig = await sigRes.json().catch(() => ({}));

    if (!sigRes.ok || !sig.success) {
        throw new Error(sig.message || "Upload ki permission nahi mili.");
    }

    // 2) Photo seedha Cloudinary par bhejo
    const form = new FormData();
    form.append("file", blob, "product." + (blob.type === "image/webp" ? "webp" : "jpg"));
    form.append("api_key", sig.apiKey);
    form.append("timestamp", String(sig.timestamp));
    form.append("signature", sig.signature);
    form.append("folder", sig.folder);
    form.append("allowed_formats", sig.allowedFormats);

    const upRes = await fetch(sig.uploadUrl, { method: "POST", body: form });
    const up = await upRes.json().catch(() => ({}));

    if (!upRes.ok || !up.secure_url) {
        throw new Error(up?.error?.message || `Upload fail hua (HTTP ${upRes.status}).`);
    }

    return up.secure_url;
}

$("productPhotoFile")?.addEventListener("change", async (e) => {
    const input = e.target;
    const files = [...(input.files || [])];
    input.value = "";
    if (!files.length) return;

    const slots = MAX_PRODUCT_PHOTOS - collectProductImages().length;

    if (slots <= 0) {
        setPhotoStatus(`Maximum ${MAX_PRODUCT_PHOTOS} photos hi laga sakte hain. Pehle koi photo hatayein.`, "err");
        return;
    }

    const chosen = files.slice(0, slots);
    const skipped = files.length - chosen.length;

    photoUploading = true;

    let done = 0;
    let failed = 0;
    let lastError = "";

    try {
        for (let i = 0; i < chosen.length; i++) {
            const file = chosen[i];

            if (!/^image\//.test(file.type)) { failed++; lastError = "Sirf image file chunein (JPG, PNG, WEBP)."; continue; }
            if (file.size > 20 * 1024 * 1024) { failed++; lastError = "Photo 20 MB se badi hai."; continue; }

            setPhotoStatus(`Photo ${i + 1} of ${chosen.length} upload ho rahi hai...`);

            try {
                const url = await uploadProductPhoto(file);
                productImages.push(url);

                // Pehli photo apne aap Main ban jaye
                if (!$("productImageInput").value.trim()) {
                    $("productImageInput").value = url;
                }

                done++;
                renderPhotoGrid();
            } catch (err) {
                console.error("Photo upload error:", err);
                failed++;
                lastError = err.message || "Upload nahi hua.";
            }
        }
    } finally {
        photoUploading = false;
    }

    if (failed && !done) {
        setPhotoStatus(lastError || "Upload nahi hua.", "err");
    } else if (failed || skipped) {
        setPhotoStatus(
            `${done} photo upload hui.` +
            (failed ? ` ${failed} fail hui (${lastError}).` : "") +
            (skipped ? ` ${skipped} photo skip hui (maximum ${MAX_PRODUCT_PHOTOS}).` : ""),
            "err"
        );
    } else {
        setPhotoStatus(`${done} photo upload ho gayi. Ab product Save karein.`, "ok");
    }
});

$("productPhotoGrid")?.addEventListener("click", (e) => {
    const list = collectProductImages();

    const rm = e.target.closest("[data-photo-remove]");
    if (rm) {
        const url = list[Number(rm.dataset.photoRemove)];
        if (!url) return;

        const wasMain = url === $("productImageInput").value.trim();
        productImages = productImages.filter((u) => u !== url);

        if (wasMain) {
            const next = productImages[0] || "";
            $("productImageInput").value = next;
        }

        renderPhotoGrid();
        return;
    }

    const mk = e.target.closest("[data-photo-main]");
    if (mk) {
        const url = list[Number(mk.dataset.photoMain)];
        if (!url) return;

        $("productImageInput").value = url;
        productImages = collectProductImages();
        renderPhotoGrid();
    }
});

$("productImageInput")?.addEventListener("change", () => {
    renderPhotoGrid();
});

$("productForm")?.addEventListener("reset", () => {
    setTimeout(() => {
        productImages = [];
        renderPhotoGrid();
        setPhotoStatus(PHOTO_HELP_TEXT);
    }, 0);
});

// ---------- Product details (features, specifications, care) ----------

const SPEC_TEMPLATES = {
    earrings: ["Material", "Finish / Plating", "Size (length)", "Weight", "Closure type", "Occasion", "In the box"],
    bracelets: ["Material", "Finish / Plating", "Size / Fit", "Weight", "Closure type", "Occasion", "In the box"],
    sets: ["Material", "Finish / Plating", "Set includes", "Necklace length", "Weight", "Occasion", "In the box"],
    kamarbandh: ["Material", "Finish / Plating", "Length / Adjustable", "Weight", "Closure type", "Occasion", "In the box"],
    necklaces: ["Material", "Finish / Plating", "Chain length", "Pendant size", "Weight", "Closure type", "Occasion", "In the box"],
    hathphool: ["Material", "Finish / Plating", "Size / Fit", "Weight", "Occasion", "In the box"],
    "hair-accessories": ["Material", "Finish / Plating", "Size", "Type", "Occasion", "In the box"],
    anklets: ["Material", "Finish / Plating", "Length", "Weight", "Closure type", "Occasion", "In the box"],
    rings: ["Material", "Finish / Plating", "Size", "Weight", "Adjustable", "Occasion", "In the box"]
};

// Har line ek item (bullet/dash hata deta hai)
function parseLinesText(text, max, maxLen) {
    return String(text || "")
        .split(/\r?\n/)
        .map((l) => l.replace(/^[\-•*\s]+/, "").trim())
        .filter(Boolean)
        .map((l) => l.slice(0, maxLen))
        .slice(0, max);
}

// "Naam: Value" lines. Value khali ho to line chhod dete hain (template ki khali lines)
function parseSpecsText(text) {
    const specs = [];
    const bad = [];

    for (const raw of String(text || "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;

        const i = line.indexOf(":");
        if (i < 1) { bad.push(line.slice(0, 40)); continue; }

        const label = line.slice(0, i).trim().slice(0, 40);
        const value = line.slice(i + 1).trim().slice(0, 150);

        if (!label || !value) continue;
        specs.push({ label, value });
    }

    return { specs: specs.slice(0, 12), bad };
}

function fillProductDetailFields(p) {
    const f = $("productHighlightsInput");
    const sp = $("productSpecsInput");
    const c = $("productCareInput");
    if (!f || !sp || !c) return;

    f.value = (Array.isArray(p.highlights) ? p.highlights : []).join("\n");
    sp.value = (Array.isArray(p.specs) ? p.specs : [])
        .filter((x) => x && x.label)
        .map((x) => `${x.label}: ${x.value || ""}`)
        .join("\n");
    c.value = (Array.isArray(p.care) ? p.care : []).join("\n");
}

(function addProductDetailFields() {
    const descField = $("productDescriptionInput")?.closest(".product-form-field");
    if (!descField || $("productSpecsInput")) return;

    const mk = (html) => {
        const d = document.createElement("div");
        d.className = "product-form-field full";
        d.innerHTML = html;
        return d;
    };

    const features = mk(`
      <label for="productHighlightsInput">Key features (har line me ek)</label>
      <textarea id="productHighlightsInput" rows="4"
        placeholder="Anti-tarnish finish&#10;Skin-friendly&#10;Lightweight for daily wear"></textarea>`);

    const specs = mk(`
      <label for="productSpecsInput">Specifications (har line me <code>Naam: Value</code>)</label>
      <textarea id="productSpecsInput" rows="7"
        placeholder="Material: Stainless steel&#10;Finish: 18K gold plated&#10;Size (length): 3 cm&#10;Weight: 6 g&#10;In the box: 1 pair earrings"></textarea>
      <div>
        <button type="button" id="productSpecsTemplateBtn" class="modal-close" style="margin-top:6px">Category ke hisaab se template daalein</button>
        <span style="font-size:12px;color:#666;margin-left:8px">Template me value khali chhodi line website par nahi dikhti.</span>
      </div>`);

    const care = mk(`
      <label for="productCareInput">Care instructions (har line me ek)</label>
      <textarea id="productCareInput" rows="4"
        placeholder="Perfume aur paani se door rakhein&#10;Soft dry cloth se saaf karein&#10;Use ke baad airtight box me rakhein"></textarea>`);

    descField.after(features, specs, care);

    $("productSpecsTemplateBtn").addEventListener("click", () => {
        const box = $("productSpecsInput");
        const labels = SPEC_TEMPLATES[$("productCategoryInput")?.value] || SPEC_TEMPLATES.earrings;

        if (box.value.trim() && !confirm("Purani lines hatakar template daalna hai?")) return;

        box.value = labels.map((l) => `${l}: `).join("\n");
        box.focus();
    });
})();

// ---------- Dynamic categories (Firestore "categories") ----------
// Purani categories upar CATEGORY_LABELS / SPEC_TEMPLATES me hain.
// Naye category yahan se add hote hain, code change nahi chahiye.

const DEFAULT_SPECS = ["Material", "Finish / Plating", "Size", "Weight", "Occasion", "In the box"];

const slugify = (s) => String(s || "").toLowerCase().trim()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

function fillCategorySelect() {
    const sel = $("productCategoryInput");
    if (!sel) return;
    const keep = sel.value;
    sel.innerHTML = Object.keys(CATEGORY_LABELS)
        .map((id) => `<option value="${esc(id)}">${esc(CATEGORY_LABELS[id])}</option>`)
        .join("");
    if (keep && CATEGORY_LABELS[keep]) sel.value = keep;
}

async function loadCategories() {
    try {
        const snap = await getDocs(collection(db, "categories"));
        snap.docs.forEach((d) => {
            const c = d.data();
            const name = String(c.name || "").trim();
            if (!name) return;
            CATEGORY_LABELS[d.id] = name;
            SPEC_TEMPLATES[d.id] = Array.isArray(c.specs) && c.specs.length ? c.specs : DEFAULT_SPECS;
        });
    } catch (err) {
        console.warn("Categories load nahi hui (rules me 'categories' add karein):", err.message);
    }
    fillCategorySelect();
}

(function addCategoryAdder() {
    const field = $("productCategoryInput")?.closest(".product-form-field");
    if (!field || $("newCategoryInput")) return;

    const wrap = document.createElement("div");
    wrap.style.marginTop = "8px";
    wrap.innerHTML = `
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <input id="newCategoryInput" type="text" maxlength="40"
          placeholder="Nayi category ka naam (jaise Mangalsutra)" style="flex:1;min-width:180px">
        <button type="button" id="addCategoryBtn" class="modal-close">+ Add Category</button>
      </div>
      <div id="categoryAddMsg" class="extra-message" hidden></div>`;
    field.appendChild(wrap);

    $("addCategoryBtn").addEventListener("click", async (e) => {
        const name = $("newCategoryInput").value.trim().replace(/\s+/g, " ");
        const slug = slugify(name);

        if (!name || !slug) {
            flash("categoryAddMsg", "Category ka valid naam likhein.", true);
            return;
        }
        if (CATEGORY_LABELS[slug]) {
            flash("categoryAddMsg", `"${CATEGORY_LABELS[slug]}" category pehle se hai.`, true);
            return;
        }

        const btn = e.target;
        btn.disabled = true;
        try {
            await setDoc(doc(db, "categories", slug), {
                name,
                specs: DEFAULT_SPECS,
                createdAt: serverTimestamp()
            });
            CATEGORY_LABELS[slug] = name;
            SPEC_TEMPLATES[slug] = DEFAULT_SPECS;
            fillCategorySelect();
            $("productCategoryInput").value = slug;
            $("newCategoryInput").value = "";
            flash("categoryAddMsg", `"${name}" category add ho gayi aur select ho gayi.`);
        } catch (err) {
            console.error(err);
            flash("categoryAddMsg", "Category add nahi hui: " + err.message, true);
        } finally {
            btn.disabled = false;
        }
    });
})();

// ---------- Product list actions ----------

$("productListContainer")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn || btn.disabled) return;
    const card = btn.closest("[data-id]");
    const p = card && products.find((x) => x.id === card.dataset.id);
    if (!p) return;

    try {
        if (btn.dataset.action === "edit") {
            startEditProduct(p);
        } else if (btn.dataset.action === "toggle") {
            btn.disabled = true;
            const nowListed = pListed(p);
            await updateDoc(doc(db, "products", p.id), { listed: !nowListed, updatedAt: serverTimestamp() });
            flash("productAdminMessage", nowListed ? "Product unlist ho gaya." : "Product list ho gaya.");
            await loadProducts();
        } else if (btn.dataset.action === "delete") {
            if (!confirm(`"${pName(p)}" ko permanently delete karna hai?`)) return;
            btn.disabled = true;
            await deleteDoc(doc(db, "products", p.id));
            flash("productAdminMessage", "Product delete ho gaya.");
            await loadProducts();
        }
    } catch (err) {
        console.error(err);
        flash("productAdminMessage", "Action fail hua: " + err.message, true);
        btn.disabled = false;
    }
});

// ---------- Stock actions ----------

$("stockProductsContainer")?.addEventListener("click", async (e) => {
    const btn = e.target.closest('[data-action="savestock"]');
    if (!btn || btn.disabled) return;
    const card = btn.closest("[data-id]");
    const p = card && products.find((x) => x.id === card.dataset.id);
    if (!p) return;

    const val = Number(card.querySelector(".stock-input").value);
    if (!Number.isFinite(val) || val < 0) {
        flash("stockMessage", "Valid stock number daalein.", true);
        return;
    }

    btn.disabled = true;
    btn.textContent = "Saving...";
    try {
        await updateDoc(doc(db, "products", p.id), { stock: Math.floor(val), updatedAt: serverTimestamp() });
        flash("stockMessage", `${pName(p)}: stock ${Math.floor(val)} save ho gaya.`);
        await loadProducts();
    } catch (err) {
        console.error(err);
        flash("stockMessage", "Stock save nahi hua: " + err.message, true);
        btn.disabled = false;
        btn.textContent = "Save";
    }
});

["refreshProductListBtn", "syncProductsBtn"].forEach((id) => {
    $(id)?.addEventListener("click", loadProducts);
});

// "Refresh Data" (top nav) orders aur products dono reload kare
$("refreshAdminData")?.addEventListener("click", () => {
    loadOrders();
    loadProducts();
    loadReviews();
});

// =====================================================
// PART 3: CUSTOMER REVIEWS MODERATION ("Reviews" tab)
// Collection: "reviews" (doc id = productId_userId)
// =====================================================

const safeReviewPhoto = (u) => /^https:\/\/res\.cloudinary\.com\//.test(String(u || ""));

function reviewStars(n) {
    const full = Math.round(Number(n) || 0);
    return "★".repeat(full) + "☆".repeat(Math.max(0, 5 - full));
}

// Review dene wale ne ye product asli me kharida hai ya nahi (admin ke paas orders hain)
async function getOrdersForReviewCheck() {
    let orders = [...orderMap.values()];

    if (!orders.length) {
        try {
            const snap = await getDocs(collection(db, "orders"));
            orders = snap.docs.map((d) => ({ firebaseId: d.id, ...d.data() }));
        } catch (err) {
            console.error("Orders load for review check failed:", err);
        }
    }

    return orders;
}

function hasPurchased(review, orders) {
    return orders.some((o) =>
        o.userId === review.userId &&
        isPaid(o) &&
        stageOf(o) !== "CANCELLED" &&
        (Array.isArray(o.items) ? o.items : []).some(
            (i) => String(i.productId || "") === String(review.productId || "")
        )
    );
}

function reviewCardHtml(r, orders, pending) {
    const pics = (Array.isArray(r.photos) ? r.photos : []).filter(safeReviewPhoto);
    const bought = hasPurchased(r, orders);
    const when = (() => {
        try { return r.createdAt.toDate().toLocaleString("en-IN"); } catch { return "—"; }
    })();

    return `
    <div class="rv-adm-card" data-id="${esc(r.id)}" style="border:1px solid #eee;border-radius:10px;padding:14px;margin:12px 0">
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
        <strong style="color:#b8892f;letter-spacing:2px">${reviewStars(r.rating)}</strong>
        <span class="ord-pill">Product: ${esc(r.productId)}</span>
        <span class="ord-pill ${bought ? "ok" : "wait"}">${bought ? "Verified buyer" : "Buyer match nahi mila"}</span>
        <span style="color:#777;font-size:12px">${esc(when)}</span>
      </div>
      ${r.title ? `<h4 style="margin:8px 0 2px">${esc(r.title)}</h4>` : ""}
      <p style="margin:6px 0;white-space:pre-line">${esc(r.text)}</p>
      ${pics.length ? `<div style="display:flex;gap:8px;flex-wrap:wrap;margin:8px 0">${pics.map((u) =>
        `<a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" alt="Review photo" style="width:80px;height:80px;object-fit:cover;border-radius:8px;border:1px solid #ddd"></a>`
      ).join("")}</div>` : ""}
      <div style="font-size:12.5px;color:#666;margin-bottom:8px">By <strong>${esc(r.userName || "Customer")}</strong></div>
      <div class="admin-actions" style="margin-top:6px">
        ${pending ? `<button type="button" class="accept-btn" data-rv="approve">Approve</button>` : ""}
        <button type="button" class="cancel-btn" data-rv="delete">${pending ? "Reject" : "Delete"}</button>
      </div>
    </div>`;
}

async function loadReviews() {
    const pendingBox = $("reviewsPending");
    const approvedBox = $("reviewsApproved");
    if (!pendingBox || !approvedBox) return;

    try {
        const snap = await getDocs(collection(db, "reviews"));

        const list = snap.docs
            .map((d) => ({ id: d.id, ...d.data() }))
            .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));

        const orders = await getOrdersForReviewCheck();

        const pending = list.filter((r) => r.status !== "approved");
        const approved = list.filter((r) => r.status === "approved");

        pendingBox.innerHTML = pending.length
            ? pending.map((r) => reviewCardHtml(r, orders, true)).join("")
            : `<div class="extra-message">Koi pending review nahi hai.</div>`;

        approvedBox.innerHTML = approved.length
            ? approved.slice(0, 50).map((r) => reviewCardHtml(r, orders, false)).join("")
            : `<div class="extra-message">Abhi koi approved review nahi hai.</div>`;

        const tabBtn = $("reviewsTabBtn");
        if (tabBtn) tabBtn.textContent = pending.length ? `Reviews (${pending.length})` : "Reviews";
    } catch (err) {
        console.error("Reviews load error:", err);
        const msg = err.code === "permission-denied"
            ? "Firestore rules me 'reviews' collection ka rule add karna baaki hai."
            : err.message;
        pendingBox.innerHTML = `<div class="extra-message"><strong>Reviews load nahi ho paaye.</strong><br>${esc(msg)}</div>`;
        approvedBox.innerHTML = "";
    }
}

function initReviewsAdmin() {
    const nav = document.querySelector(".admin-nav");
    if (!nav || $("extra-reviews")) return;

    const tabBtn = document.createElement("button");
    tabBtn.type = "button";
    tabBtn.id = "reviewsTabBtn";
    tabBtn.dataset.target = "extra-reviews";
    tabBtn.textContent = "Reviews";
    nav.insertBefore(tabBtn, $("refreshAdminData") || null);

    const sec = document.createElement("section");
    sec.className = "extra-section admin-view";
    sec.id = "extra-reviews";
    sec.innerHTML = `
      <h2>Customer Reviews</h2>
      <p>Customer ke naye reviews pehle yahan "Pending" me aate hain. <strong>Approve</strong> karne par hi website par dikhte hain.</p>
      <div id="reviewsAdminMsg" class="extra-message" hidden></div>
      <h3>Pending approval</h3>
      <div id="reviewsPending"></div>
      <h3 style="margin-top:26px">Approved reviews</h3>
      <div id="reviewsApproved"></div>`;
    document.body.appendChild(sec);

    tabBtn.addEventListener("click", () => {
        document.querySelectorAll(".admin-view").forEach((v) => v.classList.toggle("active", v === sec));
        nav.querySelectorAll("[data-target]").forEach((b) => b.classList.toggle("active", b === tabBtn));
        window.scrollTo({ top: 0, behavior: "smooth" });
        loadReviews();
    });

    // Doosra tab dabane par Reviews tab band ho
    nav.querySelectorAll("[data-target]").forEach((b) => {
        if (b === tabBtn) return;
        b.addEventListener("click", () => {
            sec.classList.remove("active");
            tabBtn.classList.remove("active");
        });
    });

    sec.addEventListener("click", async (e) => {
        const btn = e.target.closest("[data-rv]");
        if (!btn || btn.disabled) return;

        const card = btn.closest("[data-id]");
        const id = card?.dataset.id;
        if (!id) return;

        btn.disabled = true;

        try {
            if (btn.dataset.rv === "approve") {
                const snap = await getDoc(doc(db, "reviews", id));
                if (!snap.exists()) throw new Error("Review nahi mila (shayad customer ne hata diya).");

                const data = { id, ...snap.data() };
                const orders = await getOrdersForReviewCheck();

                await updateDoc(doc(db, "reviews", id), {
                    status: "approved",
                    verifiedBuyer: hasPurchased(data, orders),
                    approvedAt: serverTimestamp()
                });

                flash("reviewsAdminMsg", "Review approve ho gaya. Ab website par dikhega.");
            } else if (btn.dataset.rv === "delete") {
                if (!confirm("Is review ko permanently delete karna hai?")) {
                    btn.disabled = false;
                    return;
                }
                await deleteDoc(doc(db, "reviews", id));
                flash("reviewsAdminMsg", "Review delete ho gaya.");
            }

            await loadReviews();
        } catch (err) {
            console.error("Review action error:", err);
            flash("reviewsAdminMsg", "Action fail hua: " + err.message, true);
            btn.disabled = false;
        }
    });
}

initReviewsAdmin();

// =====================================================
// START
// =====================================================

onAuthStateChanged(auth, (user) => {
    if (user && ADMIN_UIDS.includes(user.uid)) {
        loadOrders();
        loadProducts();
        loadReviews();
    }
});
