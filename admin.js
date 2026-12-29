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
    getFirestore, collection, getDocs, getDoc, addDoc, setDoc, updateDoc, deleteDoc, doc,
    runTransaction, serverTimestamp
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
// WHATSAPP (manual: button dabane par WhatsApp khulta hai, message pehle se likha hota hai)
// =====================================================

// Indian number ko wa.me format (91XXXXXXXXXX) me badalta hai. Galat ho to "" return.
function waPhone(raw) {
    const d = String(raw || "").replace(/\D/g, "");
    const last10 = d.length >= 10 ? d.slice(-10) : "";
    return /^[6-9]\d{9}$/.test(last10) ? "91" + last10 : "";
}

// Order ke abhi ke stage ke hisaab se customer ko bhejne wala message
function whatsappContent(o, stage) {
    const name = o.customerName || "Customer";
    const id = o.orderId || o.firebaseId;
    const awb = o.awb || o.trackingNumber || "";
    const courier = o.courier || "Fship";
    const track = TRACK_BASE_URL + encodeURIComponent(id);

    switch (stage) {
        case "CANCELLED":
            return {
                type: "Cancelled",
                text: cancelMessage(o, o.cancelReason || "Order cancelled", o.refundStatus === "FAILED" ? "NONE" : o.refundStatus)
            };
        case "DELIVERED":
            return {
                type: "Delivered",
                text: `AYONIZA Order Delivered ✅\n\nHi ${name},\n\nYour order ${id} has been delivered.\n\n` +
                    `We hope you love your jewellery! If you have a moment, please share a review on our website.\n\n` +
                    `Thank you for shopping with AYONIZA.`
            };
        case "PICKED_UP":
        case "IN_TRANSIT":
            return {
                type: "Shipped",
                text: `AYONIZA Order Shipped 🚚\n\nHi ${name},\n\nYour order ${id} is on its way.\n\n` +
                    `${awb ? `Tracking ID: ${awb}\nCourier: ${courier}\n\n` : ""}Track your order:\n${track}\n\n` +
                    `Thank you for shopping with AYONIZA.`
            };
        case "SHIPMENT_CREATED":
            return { type: "Confirmed", text: confirmMessage(o, awb, courier) };
        default:
            return {
                type: "Received",
                text: `AYONIZA Order Received 🎉\n\nHi ${name},\n\nWe have received your order ${id} of ${money(o.total)}.\n\n` +
                    `We are preparing it and will share the tracking details soon.\n\n` +
                    `Track your order:\n${track}\n\nThank you for shopping with AYONIZA.`
            };
    }
}

// Click ke andar hi window.open (popup blocker se bachne ke liye), phir record save
function sendWhatsApp(o, btn) {
    const phone = waPhone(o.phone || o.mobile);
    if (!phone) {
        alert("Is order me customer ka valid 10-digit mobile number nahi hai.");
        return;
    }

    const stage = stageOf(o);
    const { type, text } = whatsappContent(o, stage);

    window.open(`https://wa.me/${phone}?text=${encodeURIComponent(text)}`, "_blank", "noopener");

    // Record rakho ki kaun sa message kab bheja (background me)
    patchOrder(o, { whatsappLastType: type, whatsappSentAt: serverTimestamp() })
        .then(() => {
            if (btn) btn.textContent = `WhatsApp opened (${type}) ✓`;
        })
        .catch((err) => console.error("WhatsApp record save failed:", err));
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
          <div class="admin-actions">
            <button class="ord-btn" data-action="whatsapp" ${waPhone(o.phone || o.mobile) ? "" : "disabled title=\"Valid mobile number nahi hai\""}>Send WhatsApp: ${esc(whatsappContent(o, stage).type)}</button>
            ${o.whatsappSentAt ? `<span class="ord-pill ok">Last sent: ${esc(o.whatsappLastType || "")} • ${fmtDate(o.whatsappSentAt)}</span>` : ""}
          </div>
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
            case "whatsapp": sendWhatsApp(o, btn); break;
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

// =====================================================
// PART 4: REPORTS / PAYMENTS / CUSTOMERS / OFFERS (pehle admin-extra.js)
// Apne alag scope me, taaki upar ke naamo se takraav na ho.
// =====================================================

(function () {
const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);
const ADMIN_UIDS = ["t8lcx1r7jdSXowv4EPgxJA8FXKn1", "ZWCoYQo4EwN6T58bYcxbw27KN4D3"];
const $ = (id) => document.getElementById(id);
let ordersCache = [], usersCache = [], offersCache = [];
const rupee = (n) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(Number(n || 0));
const safe = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const dateText = (v) => { try { if (!v) return "—"; const d = typeof v?.toDate === "function" ? v.toDate() : new Date(typeof v === "number" ? (v < 1e12 ? v * 1000 : v) : v); return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("en-IN"); } catch { return "—"; } };
function setMsg(id, msg, bad=false) { const el=$(id); if(!el)return; el.textContent=msg; el.hidden=false; el.style.color=bad?"#b42318":"#176b35"; }
function showTable(id, headers, rows) { const el=$(id); if(!el)return; el.innerHTML = `<div class="extra-table-wrap"><table class="extra-table"><thead><tr>${headers.map(h=>`<th>${safe(h)}</th>`).join("")}</tr></thead><tbody>${rows.length ? rows.join("") : `<tr><td colspan="${headers.length}">No records found.</td></tr>`}</tbody></table></div>`; }
async function loadExtraData() {
  const [os, us, fs] = await Promise.all([getDocs(collection(db,"orders")), getDocs(collection(db,"users")), getDocs(collection(db,"offers"))]);
  ordersCache = os.docs.map(d=>({id:d.id,...d.data()}));
  usersCache = us.docs.map(d=>({id:d.id,...d.data()}));
  offersCache = fs.docs.map(d=>({id:d.id,...d.data()}));
  renderReports(); renderPayments(); renderCustomers(); renderOffers();
}
function renderReports() {
  const paid = ordersCache.filter(o=>String(o.paymentStatus||"").toUpperCase()==="PAID" || String(o.paymentStatus||"").toUpperCase()==="SUCCESS" || String(o.paymentStatus||"").toUpperCase()==="VERIFIED");
  const revenue = paid.reduce((s,o)=>s+Number(o.total ?? o.amount ?? 0),0);
  const delivered = ordersCache.filter(o=>String(o.orderStatus||"").toUpperCase()==="DELIVERED").length;
  const pending = ordersCache.filter(o=>! ["PAID","SUCCESS","VERIFIED"].includes(String(o.paymentStatus||"").toUpperCase())).length;
  $("extraRevenue").textContent=rupee(revenue); $("extraOrders").textContent=ordersCache.length; $("extraDelivered").textContent=delivered; $("extraUnpaid").textContent=pending;
  const month = new Date(); const thisMonth = ordersCache.filter(o=>{ const raw=o.createdAt||o.created_at||o.orderDate; if(!raw)return false; const d=typeof raw?.toDate==="function"?raw.toDate():new Date(typeof raw==="number"?(raw<1e12?raw*1000:raw):raw); return !Number.isNaN(d.getTime())&&d.getMonth()===month.getMonth()&&d.getFullYear()===month.getFullYear(); });
  $("extraMonthOrders").textContent=thisMonth.length;
  $("extraMonthRevenue").textContent=rupee(thisMonth.filter(o=>["PAID","SUCCESS","VERIFIED"].includes(String(o.paymentStatus||"").toUpperCase())).reduce((s,o)=>s+Number(o.total??o.amount??0),0));
}
function renderPayments() {
  const rows=ordersCache.slice().sort((a,b)=>String(b.createdAt||"").localeCompare(String(a.createdAt||""))).map(o=>`<tr><td>${safe(o.id)}</td><td>${safe(o.customerName||o.name||o.email||o.userId||"—")}</td><td>${rupee(o.total??o.amount)}</td><td>${safe(o.paymentProvider||o.paymentMethod||"—")}</td><td><span class="extra-status">${safe(o.paymentStatus||"UNKNOWN")}</span></td><td>${safe(o.cashfreePaymentId||o.razorpayPaymentId||o.paymentId||o.transactionId||"—")}</td><td>${safe(dateText(o.createdAt||o.created_at))}</td></tr>`);
  showTable("paymentsTable",["Order ID","Customer","Amount","Provider","Payment Status","Payment Reference","Created"],rows);
}
function renderCustomers() {
  const q=($("customerSearch")?.value||"").toLowerCase();
  const filtered=usersCache.filter(u=>[u.fullName,u.name,u.email,u.phone,u.uid,u.id].some(v=>String(v||"").toLowerCase().includes(q)));
  showTable("customersTable",["Name","Email","Phone","UID","Profile Updated"],filtered.map(u=>`<tr><td>${safe(u.fullName||u.name||"—")}</td><td>${safe(u.email||"—")}</td><td>${safe(u.phone||"—")}</td><td>${safe(u.uid||u.id)}</td><td>${safe(dateText(u.updatedAt||u.createdAt))}</td></tr>`));
  $("customerCount").textContent=filtered.length;
}
function renderOffers() {
  showTable("offersTable",["Code","Type","Value","Minimum Order","Active","Actions"],offersCache.map(o=>`<tr><td>${safe(o.code||o.id)}</td><td>${safe(o.type||"percent")}</td><td>${safe(o.value??0)}${String(o.type||"percent")==="percent"?"%":" ₹"}</td><td>${rupee(o.minimumOrder||0)}</td><td>${o.active===false?"Inactive":"Active"}</td><td><button class="extra-btn danger" data-delete-offer="${safe(o.id)}">Delete</button></td></tr>`));
  document.querySelectorAll("[data-delete-offer]").forEach(btn=>btn.addEventListener("click",async()=>{const id=btn.dataset.deleteOffer;if(!confirm(`Delete offer ${id}?`))return;try{await deleteDoc(doc(db,"offers",id));await loadExtraData();setMsg("offerMessage","Offer deleted.");}catch(e){setMsg("offerMessage",e.message,true);}}));
}
$("customerSearch")?.addEventListener("input",renderCustomers);
$("refreshAdminData")?.addEventListener("click",async()=>{try{await loadExtraData();setMsg("extraMessage","Dashboard data refreshed.");}catch(e){setMsg("extraMessage","Refresh failed: "+e.message,true);}});
$("offerForm")?.addEventListener("submit",async(e)=>{e.preventDefault();const code=$("offerCode").value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g,"");const type=$("offerType").value;const value=Number($("offerValue").value);const minimumOrder=Number($("offerMinimum").value||0);const active=$("offerActive").checked;if(!code||!Number.isFinite(value)||value<=0||(type==="percent"&&value>100)||minimumOrder<0){setMsg("offerMessage","Enter a valid code, value and minimum order.",true);return;}try{await setDoc(doc(db,"offers",code),{code,type,value,minimumOrder,active,updatedAt:serverTimestamp(),createdBy:auth.currentUser.uid},{merge:true});e.target.reset();$("offerActive").checked=true;await loadExtraData();setMsg("offerMessage","Offer saved in Firestore. Website checkout must also read and validate this offer before applying it.");}catch(err){setMsg("offerMessage","Could not save offer: "+err.message,true);}});
onAuthStateChanged(auth,async(user)=>{if(!user){window.location.href="login.html";return;}if(!ADMIN_UIDS.includes(user.uid)){alert("Access denied: admin only.");window.location.href="index.html";return;}try{await loadExtraData();}catch(e){console.error(e);setMsg("extraMessage","Some admin data could not load. Check Firestore Rules and collection names: "+e.message,true);}});
})();

// =====================================================
// PART 5: GST MANAGEMENT (pehle gst-management.js)
// Apne alag scope me, taaki upar ke naamo se takraav na ho.
// =====================================================

(function () {
// AYONIZA GST MANAGEMENT MODULE
// Separate admin module. Existing order/product/payment/shipping code remains untouched.
// Deploy beside admin.html, admin.js and firebase-config.js as gst-management.js.
//
// Review fixes (is version me):
//  - Month/date handling local (IST) time me; pehle UTC ki wajah se 1st ki raat
//    ke invoice pichle mahine me ginte the.
//  - CSV export me Excel formula injection se bachav (customer ka naam wagairah).
//  - Invoice prefix max 4 characters (GST invoice number 16 characters se zyada nahi).
//  - GSTIN validation purchase aur marketplace import me bhi.
//  - GSTR-1 B2B/B2C working sirf website invoices ke liye (marketplace wale ECO me).
//  - GST data tabhi load hota hai jab GST tab khule (Firestore reads bachte hain).
//  - Product matching "productId" slug se bhi.
//  - Print invoice me "undefined" quantity ka bug.
//  - 3B working figures me paise ki rounding.
//  - Bina shipment ke invoice banane par chetavani.





const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const ADMIN_UIDS = new Set([
  "t8lcx1r7jdSXowv4EPgxJA8FXKn1",
  "ZWCoYQo4EwN6T58bYcxbw27KN4D3"
]);

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PREFIX_RE = /^[A-Z0-9]{1,4}$/;
const SHIPPED_STATUSES = ["SHIPMENT_CREATED", "PICKED_UP", "SHIPPED", "IN_TRANSIT", "DELIVERED"];

const $ = (id) => document.getElementById(id);
const money = (n) => "₹" + Number(n || 0).toLocaleString("en-IN", {minimumFractionDigits:2, maximumFractionDigits:2});
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, c => ({
  "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
}[c]));
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const paid = (o) => ["PAID","SUCCESS","VERIFIED"].includes(String(o.paymentStatus || "").toUpperCase());
const cancelled = (o) => String(o.orderStatus || "").toUpperCase() === "CANCELLED";

const pad2 = (n) => String(n).padStart(2, "0");
// Local (IST) mahina "YYYY-MM"
const monthKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
// Local aaj ki date "YYYY-MM-DD"
const todayKey = () => { const d = new Date(); return `${monthKey(d)}-${pad2(d.getDate())}`; };

const dateValue = (v) => {
  if (!v) return null;
  if (v.toDate) return v.toDate();
  // "YYYY-MM-DD" ko local date maano (UTC nahi)
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const [y, m, d] = v.split("-").map(Number);
    return new Date(y, m - 1, d);
  }
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const fmtDate = (v) => {
  const d = dateValue(v);
  return d ? d.toLocaleDateString("en-IN") : "—";
};

// Excel formula injection se bachav: text jo = + - @ se shuru ho, uske aage ' lagao
const csvCell = (v) => {
  let s = String(v ?? "");
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
};
const downloadCsv = (filename, rows) => {
  const csv = rows.map(row => row.map(csvCell).join(",")).join("\r\n");
  const blob = new Blob(["\uFEFF" + csv], {type:"text/csv;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
};

let orders = [];
let products = [];
let invoices = [];
let purchases = [];
let creditNotes = [];
let settings = null;
let dataLoaded = false;
let activeMonth = monthKey(new Date());

function injectStyles() {
  if ($("gstStyles")) return;
  const s = document.createElement("style");
  s.id = "gstStyles";
  s.textContent = `
    #gstManagementSection{max-width:1552px;width:calc(100% - 48px);margin:24px auto;padding:20px;background:#fff;border-radius:14px;box-shadow:0 3px 14px rgba(0,0,0,.07)}
    .gst-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:16px 0}
    .gst-stat{background:#f8f4f6;padding:15px;border-radius:10px}.gst-stat small{display:block;color:#655d62;margin-bottom:8px}.gst-stat strong{font-size:21px}
    .gst-panel{border:1px solid #eee;border-radius:11px;padding:16px;margin:16px 0}
    .gst-panel h3{margin:0 0 12px}.gst-form{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
    .gst-form label{display:flex;flex-direction:column;gap:6px;font-size:13px;font-weight:700}
    .gst-form input,.gst-form select{padding:10px;border:1px solid #ccc;border-radius:7px;font:inherit;min-width:0}
    .gst-btn{border:0;background:#241821;color:#fff;border-radius:7px;padding:10px 13px;cursor:pointer;font-weight:600;margin:4px 5px 4px 0}
    .gst-btn.secondary{background:#f0eaf0;color:#241821}.gst-btn:disabled{opacity:.5;cursor:not-allowed}
    .gst-note{padding:11px 13px;background:#fff8e6;border:1px solid #f1dfaa;border-radius:8px;font-size:13px;line-height:1.5;margin:12px 0}
    .gst-ok{background:#effaf1;border-color:#b9e3c2}.gst-error{background:#fff0ef;border-color:#f2c4c0}
    .gst-table-wrap{overflow:auto}.gst-table{border-collapse:collapse;width:100%;min-width:760px;font-size:13px}
    .gst-table th,.gst-table td{text-align:left;padding:10px;border-bottom:1px solid #eee;vertical-align:top}
    .gst-table th{background:#faf7f8;white-space:nowrap}
    .gst-actions{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}
    .gst-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .gst-muted{color:#666;font-size:12px}
    .gst-tabs{display:flex;gap:8px;flex-wrap:wrap;margin:14px 0}
    .gst-tabs button{border:1px solid #e5dce1;background:#fff;border-radius:8px;padding:9px 12px;cursor:pointer}
    .gst-tabs button.active{background:#241821;color:#fff}
    .gst-hidden{display:none!important}
    @media(max-width:900px){.gst-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.gst-form{grid-template-columns:repeat(2,minmax(0,1fr))}}
    @media(max-width:600px){#gstManagementSection{width:calc(100% - 20px);padding:13px}.gst-grid,.gst-form{grid-template-columns:1fr}}
    @media print{body *{visibility:hidden!important}#gstPrintArea,#gstPrintArea *{visibility:visible!important}#gstPrintArea{position:absolute;left:0;top:0;width:100%}}
  `;
  document.head.appendChild(s);
}

function injectModule() {
  if ($("gstManagementSection")) return;
  injectStyles();
  const nav = document.querySelector(".admin-nav");
  const refresh = $("refreshAdminData");
  const btn = document.createElement("button");
  btn.type = "button"; btn.id = "gstNavBtn"; btn.textContent = "GST Management";
  btn.dataset.target = "gstManagementSection";
  if (nav) nav.insertBefore(btn, refresh || null);

  const section = document.createElement("section");
  section.id = "gstManagementSection";
  section.className = "extra-section admin-view";
  section.innerHTML = `
    <h2>GST Management</h2>
    <p class="gst-muted">AYONIZA • Regular GST • Madhya Pradesh • Monthly compliance</p>
    <div id="gstGlobalMessage" class="gst-note" hidden></div>
    <div class="gst-tabs">
      <button type="button" class="active" data-gst-tab="overview">Overview</button>
      <button type="button" data-gst-tab="settings">GST Settings</button>
      <button type="button" data-gst-tab="invoices">Invoices & Sales</button>
      <button type="button" data-gst-tab="creditnotes">Credit Notes</button>
      <button type="button" data-gst-tab="products">Product Tax Mapping</button>
      <button type="button" data-gst-tab="purchases">Purchases & ITC</button>
      <button type="button" data-gst-tab="returns">Monthly Reports</button>
      <button type="button" data-gst-tab="imports">Marketplace CSV</button>
    </div>

    <div data-gst-view="overview">
      <div class="gst-grid">
        <div class="gst-stat"><small>Paid, non-cancelled orders</small><strong id="gstPaidOrders">0</strong></div>
        <div class="gst-stat"><small>Invoices issued</small><strong id="gstInvoiceCount">0</strong></div>
        <div class="gst-stat"><small>Sales invoice value</small><strong id="gstSalesValue">₹0.00</strong></div>
        <div class="gst-stat"><small>Output GST</small><strong id="gstOutputTax">₹0.00</strong></div>
      </div>
      <div class="gst-note">Invoices are not issued automatically until seller GST details and each product's HSN/rate are configured. This prevents incorrect tax invoices.</div>
      <div class="gst-panel"><h3>Orders waiting for invoice</h3><div id="gstPendingOrders"><p class="gst-muted">Loading...</p></div></div>
      <div class="gst-panel"><h3>Recent invoices</h3><div id="gstRecentInvoices"></div></div>
    </div>

    <div data-gst-view="settings" class="gst-hidden">
      <div class="gst-panel">
        <h3>Seller & Invoice Settings</h3>
        <div class="gst-note">Enter details exactly as shown on your GST registration certificate. Do not use a personal/trading name if it differs from the registered legal name.</div>
        <form id="gstSettingsForm" class="gst-form">
          <label>Legal / Registered Name<input id="gstLegalName" required maxlength="120"></label>
          <label>Trade Name<input id="gstTradeName" maxlength="120"></label>
          <label>GSTIN<input id="gstGstin" required maxlength="15" placeholder="15-character GSTIN"></label>
          <label>Registered Address<input id="gstAddress" required maxlength="300"></label>
          <label>State<input id="gstState" required value="Madhya Pradesh"></label>
          <label>State Code<input id="gstStateCode" required value="23" maxlength="2"></label>
          <label>PIN Code<input id="gstPincode" required maxlength="6"></label>
          <label>Invoice Prefix (max 4 letters/numbers)<input id="gstPrefix" required value="AYO" maxlength="4"></label>
          <label>Default GST Rate (%)<input id="gstDefaultRate" type="number" min="0" max="40" step="0.01" value="3"></label>
          <label>Price includes GST?
            <select id="gstInclusive"><option value="yes">Yes – displayed order price includes GST</option><option value="no">No – order price excludes GST</option></select>
          </label>
          <label>Contact Email<input id="gstEmail" type="email"></label>
          <label>Contact Phone<input id="gstPhone" maxlength="15"></label>
          <div class="gst-inline"><button class="gst-btn" type="submit">Save GST Settings</button></div>
        </form>
      </div>
    </div>

    <div data-gst-view="invoices" class="gst-hidden">
      <div class="gst-panel">
        <h3>Website Sales & Invoice Register</h3>
        <div class="gst-actions"><button class="gst-btn secondary" id="gstRefreshBtn" type="button">Refresh Data</button><button class="gst-btn secondary" id="gstSalesCsvBtn" type="button">Export Sales Register CSV</button></div>
        <div id="gstInvoicesTable"></div>
      </div>
    </div>

    <div data-gst-view="creditnotes" class="gst-hidden">
      <div class="gst-panel">
        <h3>GST Credit Note / Commercial Credit Note</h3>
        <div class="gst-note">Use a GST credit note only where the conditions under Section 34 of the CGST Act are satisfied. A commercial/financial credit note that does not reduce GST liability must be recorded separately. This module records your working; it does not file returns, reverse buyer ITC, issue IRN, or process a refund. Confirm eligibility, reporting time limit and buyer ITC treatment with your GST practitioner before issue.</div>
        <form id="gstCreditNoteForm" class="gst-form">
          <input type="hidden" id="gcnDraftId" value="">
          <label>Original invoice<select id="gcnInvoice" required><option value="">Select an issued invoice</option></select></label>
          <label>Credit note type<select id="gcnType"><option value="GST">GST credit note – tax adjustment claimed</option><option value="COMMERCIAL">Commercial credit note – no GST reduction</option></select></label>
          <label>Credit note date<input id="gcnDate" type="date" required></label>
          <label>Reason<select id="gcnReason" required><option value="">Select reason</option><option>Sales return</option><option>Goods or services deficient</option><option>Invoice value or taxable value reduced</option><option>Discount as per applicable agreement</option><option>Order cancelled after invoice</option><option>Other eligible reason – verify</option></select></label>
          <label>Taxable value reduction (₹)<input id="gcnTaxable" type="number" min="0.01" step="0.01" required></label>
          <label>CGST reduction (₹)<input id="gcnCgst" type="number" min="0" step="0.01" value="0"></label>
          <label>SGST reduction (₹)<input id="gcnSgst" type="number" min="0" step="0.01" value="0"></label>
          <label>IGST reduction (₹)<input id="gcnIgst" type="number" min="0" step="0.01" value="0"></label>
          <label>Credit note total (₹)<input id="gcnTotal" type="number" min="0.01" step="0.01" required></label>
          <label>Refund / adjustment reference<input id="gcnRefundRef" maxlength="100" placeholder="Optional refund / adjustment ID"></label>
          <label>Section 34 recipient condition<select id="gcnItc"><option value="PENDING">Not verified – do not claim GST reduction</option><option value="REVERSED">Registered buyer: attributable ITC reversed</option><option value="INCIDENCE_NOT_PASSED">Unregistered buyer: tax incidence not passed on</option></select></label>
          <label>Eligibility checked by<input id="gcnReviewedBy" maxlength="100" placeholder="Name / CA reference"></label>
          <div class="gst-inline"><button class="gst-btn" type="submit">Issue Credit Note</button></div>
        </form>
        <p class="gst-muted">Amounts must be the actual reduction against the selected invoice, not merely the cash refund. For a GST credit note, the total should reconcile to taxable reduction plus tax reductions. The system blocks amounts exceeding the remaining original invoice balance.</p>
      </div>
      <div class="gst-panel"><h3>Credit Note Register</h3><div class="gst-actions"><button class="gst-btn secondary" id="gstCreditCsvBtn" type="button">Export Credit Note Register CSV</button></div><div id="gstCreditNotesTable"></div></div>
    </div>

    <div data-gst-view="products" class="gst-hidden">
      <div class="gst-panel">
        <h3>Product-wise HSN & GST Rate</h3>
        <div class="gst-note">Set HSN and GST rate for each product. The suggested 7117 / 3% is not automatically applied to every product. Verify classification and rate before issuing invoices.</div>
        <div id="gstProductTaxTable"></div>
      </div>
    </div>

    <div data-gst-view="purchases" class="gst-hidden">
      <div class="gst-panel">
        <h3>Add Purchase / Expense Tax Invoice</h3>
        <form id="gstPurchaseForm" class="gst-form">
          <label>Supplier Name<input id="gpSupplier" required></label>
          <label>Supplier GSTIN<input id="gpGstin" maxlength="15"></label>
          <label>Supplier Invoice No.<input id="gpInvoiceNo" required></label>
          <label>Invoice Date<input id="gpDate" type="date" required></label>
          <label>Taxable Value (₹)<input id="gpTaxable" type="number" min="0" step="0.01" required></label>
          <label>CGST (₹)<input id="gpCgst" type="number" min="0" step="0.01" value="0"></label>
          <label>SGST (₹)<input id="gpSgst" type="number" min="0" step="0.01" value="0"></label>
          <label>IGST (₹)<input id="gpIgst" type="number" min="0" step="0.01" value="0"></label>
          <label>Invoice Total (₹)<input id="gpTotal" type="number" min="0" step="0.01" required></label>
          <label>ITC eligibility
            <select id="gpEligible"><option value="yes">Potentially eligible – verify conditions</option><option value="no">Not eligible</option></select>
          </label>
          <label>Matched in GSTR-2B?
            <select id="gp2b"><option value="no">Not yet / No</option><option value="yes">Yes</option></select>
          </label>
          <div class="gst-inline"><button class="gst-btn" type="submit">Save Purchase</button></div>
        </form>
        <div class="gst-note">ITC is included in the eligible total only when marked eligible AND matched in GSTR-2B. Final legal eligibility still needs review under GST rules.</div>
        <div id="gstPurchasesTable"></div>
      </div>
    </div>

    <div data-gst-view="returns" class="gst-hidden">
      <div class="gst-panel">
        <h3>Monthly GST Reports</h3>
        <div class="gst-inline"><label>Return month <input id="gstMonth" type="month"></label><button class="gst-btn" id="gstBuildReports" type="button">Build Reports</button></div>
        <div id="gstMonthlySummary"></div>
        <p class="gst-muted">B2B / B2C working files sirf website invoices ke hain. Marketplace (Meesho/Amazon/Flipkart) invoices "Marketplace ECO working CSV" me aate hain.</p>
        <div class="gst-actions">
          <button class="gst-btn secondary" data-export="sales">Sales Register CSV</button>
          <button class="gst-btn secondary" data-export="b2b">GSTR-1 B2B working CSV</button>
          <button class="gst-btn secondary" data-export="b2c">GSTR-1 B2C working CSV</button>
          <button class="gst-btn secondary" data-export="eco">Marketplace ECO working CSV</button>
          <button class="gst-btn secondary" data-export="gstr3b">GSTR-3B working summary CSV</button>
          <button class="gst-btn secondary" data-export="itc">Purchase & ITC register CSV</button>
        </div>
      </div>
    </div>

    <div data-gst-view="imports" class="gst-hidden">
      <div class="gst-panel">
        <h3>Marketplace invoice CSV import</h3>
        <p class="gst-muted">Import invoice-level sales from Meesho, Amazon or Flipkart. Use the template headers below; do not import settlement/payout totals as sales invoices.</p>
        <p><code>channel,invoiceNo,invoiceDate,customerName,customerGSTIN,placeOfSupply,hsnCode,taxableValue,gstRate,cgst,sgst,igst,total</code></p>
        <label>Marketplace CSV<input id="gstMarketplaceFile" type="file" accept=".csv,text/csv"></label>
        <div class="gst-actions"><button class="gst-btn" id="gstImportBtn" type="button">Import Marketplace Invoices</button><button class="gst-btn secondary" id="gstTemplateBtn" type="button">Download CSV Template</button></div>
        <div id="gstImportMessage" class="gst-note" hidden></div>
      </div>
    </div>
  `;
  document.body.appendChild(section);

  btn.addEventListener("click", () => {
    activateMainView("gstManagementSection");
    // Data tabhi load hota hai jab GST tab pehli baar khule (reads bachte hain)
    ensureLoaded().catch(err => notify("GST module load nahi hua: " + err.message, true));
  });

  document.querySelectorAll(".admin-nav [data-target]").forEach(b => {
    b.addEventListener("click", () => {
      if (b !== btn) {
        section.classList.remove("active");
        btn.classList.remove("active");
      }
    });
  });
  section.querySelectorAll("[data-gst-tab]").forEach(tab => tab.addEventListener("click", () => activateGstTab(tab.dataset.gstTab)));
  $("gstMonth").value = activeMonth;
  $("gpDate").value = todayKey();
  bindEvents();
}

function activateMainView(id) {
  document.querySelectorAll(".admin-view").forEach(v => v.classList.toggle("active", v.id === id));
  document.querySelectorAll(".admin-nav [data-target]").forEach(b => b.classList.toggle("active", b.dataset.target === id));
  window.scrollTo({top:0,behavior:"smooth"});
}

function activateGstTab(name) {
  document.querySelectorAll("[data-gst-view]").forEach(v => v.classList.toggle("gst-hidden", v.dataset.gstView !== name));
  document.querySelectorAll("[data-gst-tab]").forEach(b => b.classList.toggle("active", b.dataset.gstTab === name));
  if (name === "settings") fillSettings();
  if (name === "products") renderProductTaxMap();
  if (name === "purchases") renderPurchases();
  if (name === "invoices") renderInvoices();
  if (name === "creditnotes") renderCreditNotes();
  if (name === "returns") buildMonthlyReport();
}

function notify(message, error=false, target="gstGlobalMessage") {
  const el = $(target);
  if (!el) return;
  el.textContent = message; el.hidden = false;
  el.className = "gst-note " + (error ? "gst-error" : "gst-ok");
}

async function loadAll() {
  const [oSnap,pSnap,iSnap,bSnap,sSnap,cnSnap] = await Promise.all([
    getDocs(collection(db,"orders")),
    getDocs(collection(db,"products")),
    getDocs(collection(db,"gst_invoices")),
    getDocs(collection(db,"gst_purchases")),
    getDoc(doc(db,"gst_settings","profile")),
    getDocs(collection(db,"gst_credit_notes"))
  ]);
  orders = oSnap.docs.map(d => ({firebaseId:d.id,...d.data()}));
  products = pSnap.docs.map(d => ({id:d.id,...d.data()}));
  invoices = iSnap.docs.map(d => ({id:d.id,...d.data()}));
  purchases = bSnap.docs.map(d => ({id:d.id,...d.data()}));
  settings = sSnap.exists() ? sSnap.data() : null;
  creditNotes = cnSnap.docs.map(d => ({id:d.id,...d.data()}));
  dataLoaded = true;
  renderOverview();
  renderCreditNotes();
}

async function ensureLoaded() {
  if (dataLoaded) return;
  await loadAll();
  fillSettings();
  renderInvoices();
  renderPurchases();
}

function getOrderItems(o) { return Array.isArray(o.items) ? o.items : []; }
function productForItem(item) {
  const id = String(item.productId || item.id || "");
  const sku = String(item.sku || "");
  return products.find(p =>
    p.id === id ||
    (id && String(p.productId || "") === id) ||
    (sku && String(p.sku || p.SKU || "") === sku) ||
    String(p.name || p.title || "") === String(item.productName || item.name || "")
  ) || null;
}
function itemQty(i) { return Math.max(1, Math.floor(Number(i.quantity || i.qty || 1))); }
function itemGross(i) {
  const q = itemQty(i);
  const line = Number(i.lineTotal);
  if (Number.isFinite(line) && line >= 0) return round2(line);
  const unit = Number(i.price ?? i.unitPrice ?? 0);
  return round2(unit * q);
}
function monthMatches(value, month) {
  const d = dateValue(value);
  return !!d && monthKey(d) === month;
}
function financialYear(d) {
  const y = d.getFullYear(), m = d.getMonth();
  const start = m >= 3 ? y : y - 1;
  return `${String(start).slice(-2)}-${String(start+1).slice(-2)}`;
}
function invoiceNumber(seq, d) {
  const fy = financialYear(d);
  return `${String(settings?.invoicePrefix || "AYO").trim()}/${fy}/${String(seq).padStart(4,"0")}`;
}
const isShipped = (o) =>
  !!(o.awb || o.trackingNumber) || SHIPPED_STATUSES.includes(String(o.orderStatus || "").toUpperCase());
const isWebsite = (i) => (i.sourceChannel || "WEBSITE") === "WEBSITE";

function renderOverview() {
  const eligibleOrders = orders.filter(o => paid(o) && !cancelled(o));
  $("gstPaidOrders").textContent = eligibleOrders.length;
  $("gstInvoiceCount").textContent = invoices.filter(i => i.status === "ISSUED").length;
  $("gstSalesValue").textContent = money(invoices.filter(i=>i.status==="ISSUED").reduce((s,i)=>s+Number(i.total||0),0));
  $("gstOutputTax").textContent = money(invoices.filter(i=>i.status==="ISSUED").reduce((s,i)=>s+Number(i.totalTax||0),0));
  const pending = eligibleOrders.filter(o => !invoices.some(i => i.orderDocId === o.firebaseId));
  $("gstPendingOrders").innerHTML = pending.length ? `<div class="gst-table-wrap"><table class="gst-table"><thead><tr><th>Order</th><th>Date</th><th>Customer</th><th>Amount</th><th>Order status</th><th>Action</th></tr></thead><tbody>${pending.slice(0,100).map(o=>`<tr><td>${esc(o.orderId||o.firebaseId)}</td><td>${fmtDate(o.createdAt)}</td><td>${esc(o.customerName||"")}</td><td>${money(o.total)}</td><td>${esc(o.orderStatus||"")}</td><td><button class="gst-btn" data-issue="${esc(o.firebaseId)}">Prepare Invoice</button></td></tr>`).join("")}</tbody></table></div>` : `<p>No paid orders are waiting for an invoice.</p>`;
  const recent = [...invoices].sort((a,b)=>(dateValue(b.invoiceDate)?.getTime()||0)-(dateValue(a.invoiceDate)?.getTime()||0)).slice(0,10);
  $("gstRecentInvoices").innerHTML = recent.length ? `<div class="gst-table-wrap"><table class="gst-table"><thead><tr><th>Invoice</th><th>Date</th><th>Order</th><th>Total</th><th>Action</th></tr></thead><tbody>${recent.map(i=>`<tr><td>${esc(i.invoiceNo)}</td><td>${fmtDate(i.invoiceDate)}</td><td>${esc(i.orderId||"")}</td><td>${money(i.total)}</td><td><button class="gst-btn secondary" data-print="${esc(i.id)}">Print</button></td></tr>`).join("")}</tbody></table></div>` : `<p>No invoices issued yet.</p>`;
}

function fillSettings() {
  const s = settings || {};
  $("gstLegalName").value = s.legalName || "";
  $("gstTradeName").value = s.tradeName || "AYONIZA";
  $("gstGstin").value = s.gstin || "";
  $("gstAddress").value = s.address || "";
  $("gstState").value = s.state || "Madhya Pradesh";
  $("gstStateCode").value = s.stateCode || "23";
  $("gstPincode").value = s.pincode || "";
  $("gstPrefix").value = s.invoicePrefix || "AYO";
  $("gstDefaultRate").value = s.defaultRate ?? 3;
  $("gstInclusive").value = s.pricesIncludeGst === false ? "no" : "yes";
  $("gstEmail").value = s.email || "";
  $("gstPhone").value = s.phone || "";
}

async function saveSettings(e) {
  e.preventDefault();
  const data = {
    legalName:$("gstLegalName").value.trim(), tradeName:$("gstTradeName").value.trim(),
    gstin:$("gstGstin").value.trim().toUpperCase(), address:$("gstAddress").value.trim(),
    state:$("gstState").value.trim(), stateCode:$("gstStateCode").value.trim(),
    pincode:$("gstPincode").value.trim(), invoicePrefix:$("gstPrefix").value.trim().toUpperCase(),
    defaultRate:Number($("gstDefaultRate").value), pricesIncludeGst:$("gstInclusive").value==="yes",
    email:$("gstEmail").value.trim(), phone:$("gstPhone").value.trim(), updatedAt:serverTimestamp()
  };
  if (!GSTIN_RE.test(data.gstin)) throw new Error("GSTIN format valid nahi hai. GST certificate se verify karein.");
  if (!data.legalName || !data.address || !/^\d{6}$/.test(data.pincode)) throw new Error("Legal name, registered address aur 6-digit PIN required hain.");
  if (!PREFIX_RE.test(data.invoicePrefix)) throw new Error("Invoice prefix 1 se 4 letters/numbers ka hona chahiye (GST invoice number 16 characters se zyada nahi ho sakta).");
  if (!/^\d{2}$/.test(data.stateCode)) throw new Error("State code 2 digits ka hona chahiye (Madhya Pradesh = 23).");
  if (!Number.isFinite(data.defaultRate) || data.defaultRate < 0 || data.defaultRate > 40) throw new Error("GST rate valid nahi hai.");

  // Invoice issue hone ke baad prefix badalne se numbering ka silsila tootta hai
  const oldPrefix = String(settings?.invoicePrefix || "");
  const hasInvoices = invoices.some(i => isWebsite(i));
  if (hasInvoices && oldPrefix && oldPrefix !== data.invoicePrefix &&
      !confirm(`Invoices pehle se ban chuke hain. Prefix "${oldPrefix}" se "${data.invoicePrefix}" badalne se numbering ka silsila tootega. Phir bhi badalna hai?`)) {
    return;
  }

  await setDoc(doc(db,"gst_settings","profile"),data,{merge:true});
  settings = {...settings,...data};
  notify("GST settings save ho gayi.");
}

function renderProductTaxMap() {
  $("gstProductTaxTable").innerHTML = `<div class="gst-table-wrap"><table class="gst-table"><thead><tr><th>Product</th><th>SKU</th><th>HSN</th><th>GST %</th><th>Action</th></tr></thead><tbody>${products.map(p=>`<tr data-product="${esc(p.id)}"><td>${esc(p.name||p.title||p.productName||"Unnamed")}</td><td>${esc(p.sku||p.SKU||"")}</td><td><input data-hsn value="${esc(p.hsnCode||"")}"></td><td><input data-rate type="number" min="0" max="40" step="0.01" value="${esc(p.gstRate ?? "")}" style="width:90px"></td><td><button class="gst-btn" data-save-tax="${esc(p.id)}">Save</button></td></tr>`).join("")}</tbody></table></div>`;
}

async function saveProductTax(btn) {
  const row = btn.closest("tr");
  const id = btn.dataset.saveTax;
  const hsn = row.querySelector("[data-hsn]").value.trim();
  const rate = Number(row.querySelector("[data-rate]").value);
  if (!hsn || !Number.isFinite(rate) || rate < 0 || rate > 40) throw new Error("HSN aur valid GST rate required hai.");
  await updateDoc(doc(db,"products",id),{hsnCode:hsn,gstRate:rate,gstUpdatedAt:serverTimestamp()});
  const p=products.find(x=>x.id===id); if(p){p.hsnCode=hsn;p.gstRate=rate;}
  notify("Product tax mapping save ho gayi.");
}

// GST calculation aur paise-level split: CGST + SGST / IGST hamesha total tax ke barabar.
function splitTax(gross, rate, intra) {
  const taxable = settings?.pricesIncludeGst === false
    ? round2(gross)
    : round2(gross / (1 + rate / 100));

  const tax = round2(
    settings?.pricesIncludeGst === false
      ? taxable * rate / 100
      : Number(gross) - taxable
  );

  if (intra) {
    // Pehle CGST round karo, bacha hua paisa SGST me.
    const cgst = round2(tax / 2);
    const sgst = round2(tax - cgst);

    return {
      taxable,
      cgst,
      sgst,
      igst: 0,
      tax: round2(cgst + sgst)
    };
  }

  return {
    taxable,
    cgst: 0,
    sgst: 0,
    igst: tax,
    tax
  };
}

function stateCodeFromOrder(o) {
  const explicit = String(o.placeOfSupplyCode || o.stateCode || "").trim();
  if (/^\d{2}$/.test(explicit)) return explicit;
  const st = String(o.state || o.shippingState || o.customerState || "").trim().toLowerCase();
  const codes = {
    "jammu and kashmir":"01","jammu & kashmir":"01","himachal pradesh":"02","punjab":"03",
    "chandigarh":"04","uttarakhand":"05","haryana":"06","delhi":"07","rajasthan":"08",
    "uttar pradesh":"09","bihar":"10","sikkim":"11","arunachal pradesh":"12","nagaland":"13",
    "manipur":"14","mizoram":"15","tripura":"16","meghalaya":"17","assam":"18",
    "west bengal":"19","jharkhand":"20","odisha":"21","orissa":"21","chhattisgarh":"22",
    "madhya pradesh":"23","mp":"23","gujarat":"24","dadra and nagar haveli and daman and diu":"26",
    "maharashtra":"27","andhra pradesh":"37","karnataka":"29","goa":"30","lakshadweep":"31",
    "kerala":"32","tamil nadu":"33","puducherry":"34","pondicherry":"34","andaman and nicobar islands":"35",
    "telangana":"36","ladakh":"38"
  };
  return codes[st] || (/^\d{2}$/.test(st) ? st : "");
}

function validateSeller() {
  if (!settings?.gstin || !settings?.legalName || !settings?.address || !settings?.pincode) {
    throw new Error("Pehle GST Settings mein legal name, GSTIN, registered address aur PIN save karein.");
  }
}

async function issueInvoice(orderDocId) {
  validateSeller();
  const order = orders.find(o=>o.firebaseId===orderDocId);
  if(!order) throw new Error("Order reload karke dobara try karein.");
  if(!paid(order) || cancelled(order)) throw new Error("Sirf verified paid aur non-cancelled order ka invoice issue hoga.");
  if(invoices.some(i=>i.orderDocId===orderDocId)) throw new Error("Is order ka invoice pehle issue ho chuka hai.");

  const items = getOrderItems(order);
  if(!items.length) throw new Error("Order items nahi mile.");

  const customerState = String(order.state || order.shippingState || order.customerState || "").trim();
  const buyerPin = String(order.pincode || order.pinCode || "").trim();

  if(!customerState || !/^\d{6}$/.test(buyerPin)) {
    throw new Error("Order mein customer state ya 6-digit PIN missing hai.");
  }

  const placeCode = stateCodeFromOrder(order);
  if(!placeCode) {
    throw new Error("Customer state code identify nahi hua. Order details mein placeOfSupplyCode/stateCode add karein.");
  }

  const intra = placeCode === String(settings.stateCode || "23");
  const lines = [];

  for (const item of items) {
    const p = productForItem(item);
    const hsn = String(item.hsnCode || p?.hsnCode || "").trim();
    const rate = Number(item.gstRate ?? p?.gstRate);

    if (!hsn || !Number.isFinite(rate) || rate < 0) {
      throw new Error(`"${item.productName||item.name||"Product"}" ke liye Product Tax Mapping mein HSN aur GST rate save karein.`);
    }

    const gross = itemGross(item);
    const tax = splitTax(gross, rate, intra);

    lines.push({
      productName:String(item.productName||item.name||p?.name||"Product"),
      sku:String(item.sku||p?.sku||""),
      hsnCode:hsn,
      quantity:itemQty(item),
      unitPrice:Number(item.price??item.unitPrice??0),
      gross,
      taxable:tax.taxable,
      gstRate:rate,
      cgst:tax.cgst,
      sgst:tax.sgst,
      igst:tax.igst,
      totalTax:tax.tax,
      lineTotal:round2(tax.taxable+tax.tax)
    });
  }

  const lineGross = round2(lines.reduce((s,x)=>s+x.gross,0));
  const orderTotal = round2(Number(order.total ?? order.amount ?? lineGross));

  if (Math.abs(lineGross-orderTotal) > 1) {
    throw new Error(`Order total ${money(orderTotal)} aur item total ${money(lineGross)} match nahi karte. Shipping/discount allocation verify karein; invoice issue roka gaya hai.`);
  }

  const taxableValue = round2(lines.reduce((s,x)=>s+x.taxable,0));
  const cgst = round2(lines.reduce((s,x)=>s+x.cgst,0));
  const sgst = round2(lines.reduce((s,x)=>s+x.sgst,0));
  const igst = round2(lines.reduce((s,x)=>s+x.igst,0));
  const totalTax = round2(cgst+sgst+igst);

  const now = new Date();
  const fy = financialYear(now);
  const invoiceId = orderDocId;
  let issued;

  await runTransaction(db, async tx => {
    const invoiceRef = doc(db,"gst_invoices",invoiceId);
    const existing = await tx.get(invoiceRef);

    if(existing.exists()) {
      throw new Error("Invoice already exists for this order. Duplicate invoice prevented.");
    }

    const counterRef = doc(db,"gst_counters",fy);
    const counterSnap = await tx.get(counterRef);
    const next = Number(counterSnap.exists()?counterSnap.data().lastNumber:0)+1;
    const no = invoiceNumber(next,now);

    tx.set(counterRef,{lastNumber:next,financialYear:fy,updatedAt:serverTimestamp()},{merge:true});

    const record = {
      invoiceNo:no,
      invoiceDate:now.toISOString(),
      financialYear:fy,
      status:"ISSUED",
      sourceChannel:"WEBSITE",
      orderDocId,
      orderId:String(order.orderId||orderDocId),
      seller:{
        legalName:settings.legalName,
        tradeName:settings.tradeName||"AYONIZA",
        gstin:settings.gstin,
        address:settings.address,
        state:settings.state,
        stateCode:settings.stateCode,
        pincode:settings.pincode
      },
      buyer:{
        name:String(order.customerName||order.name||""),
        address:String(order.address||""),
        state:customerState,
        pincode:buyerPin,
        gstin:String(order.customerGSTIN||order.gstin||"")
      },
      placeOfSupply:customerState,
      placeOfSupplyCode:placeCode,
      reverseCharge:"N",
      items:lines,
      taxableValue,
      cgst,
      sgst,
      igst,
      totalTax,
      total:orderTotal,
      paymentStatus:String(order.paymentStatus||""),
      paymentId:String(order.cashfreePaymentId||order.razorpayPaymentId||""),
      awb:String(order.awb||order.trackingNumber||""),
      createdAt:serverTimestamp()
    };

    tx.set(invoiceRef,record);
    issued={id:invoiceId,...record};
  });

  invoices.push(issued);
  renderOverview();
  renderInvoices();
  notify(`Tax invoice ${issued.invoiceNo} issue ho gaya.`);
}

// Automatic cancellation draft. This creates a reviewable draft only; it never
// issues a statutory credit note or reduces output tax by itself.
async function createAutomaticCreditNoteDraft(orderDocId, eventType="CANCELLATION", reason="Order cancelled") {
  if (!orderDocId) return {created:false, reason:"Missing order document ID"};
  const invRef = doc(db,"gst_invoices",String(orderDocId));
  const draftId = `AUTO_${String(eventType).replace(/[^A-Z0-9_-]/gi,"_")}_${String(orderDocId)}`;
  const draftRef = doc(db,"gst_credit_notes",draftId);
  let result = {created:false, reason:""};

  await runTransaction(db, async tx => {
    const [invSnap,draftSnap] = await Promise.all([tx.get(invRef),tx.get(draftRef)]);
    if (draftSnap.exists()) {
      result = {created:false, exists:true, draftId};
      return;
    }
    if (!invSnap.exists()) {
      result = {created:false, noInvoice:true, reason:"No issued GST invoice exists for this order"};
      return;
    }
    const inv = invSnap.data();
    if (inv.status !== "ISSUED") {
      result = {created:false, noInvoice:true, reason:"Original invoice is not in ISSUED status"};
      return;
    }
    const taxableValue = round2(Number(inv.taxableValue||0));
    const cgst = round2(Number(inv.cgst||0));
    const sgst = round2(Number(inv.sgst||0));
    const igst = round2(Number(inv.igst||0));
    const total = round2(Number(inv.total||0));
    if (!(taxableValue > 0 && total > 0)) {
      result = {created:false, reason:"Invoice totals are incomplete; draft not created"};
      return;
    }
    const record = {
      creditNoteNo:"DRAFT-PENDING-ISSUE",
      creditNoteDate:new Date().toISOString(),
      financialYear:financialYear(new Date()),
      status:"DRAFT",
      noteType:"PENDING_REVIEW",
      reason:String(reason||"Order cancelled after invoice"),
      eventType:String(eventType),
      originalInvoiceId:String(orderDocId),
      originalInvoiceNo:String(inv.invoiceNo||""),
      orderDocId:String(orderDocId),
      orderId:String(inv.orderId||orderDocId),
      sourceChannel:inv.sourceChannel||"WEBSITE",
      seller:inv.seller||{}, buyer:inv.buyer||{},
      placeOfSupply:inv.placeOfSupply||"",
      placeOfSupplyCode:inv.placeOfSupplyCode||"",
      taxableValue,cgst,sgst,igst,totalTax:round2(cgst+sgst+igst),total,
      buyerItcStatus:"PENDING",
      reviewedBy:"",
      noteReference:"",
      automaticDraft:true,
      requiresEligibilityReview:true,
      originalInvoiceSnapshot:{invoiceNo:inv.invoiceNo||"",taxableValue,cgst,sgst,igst,total,items:Array.isArray(inv.items)?inv.items:[]},
      createdAt:serverTimestamp(), updatedAt:serverTimestamp()
    };
    tx.set(draftRef,record);
    result = {created:true,draftId,invoiceNo:inv.invoiceNo||""};
  });
  if (result.created) {
    creditNotes.push({id:draftId, ...result, status:"DRAFT", noteType:"PENDING_REVIEW"});
    await loadAll();
    notify(`Cancellation ke liye Credit Note draft bana: Original invoice ${result.invoiceNo}. GST adjustment abhi issue nahi hua.`);
  }
  return result;
}

window.AYONIZA_GST_CREATE_CREDIT_NOTE_DRAFT = createAutomaticCreditNoteDraft;

// Registered address me se duplicate State aur PIN hatao,
// kyunki invoice par wo alag se print hote hain.
function sellerAddressForPrint(seller) {
  let address = String(seller.address || "").trim().replace(/\s+/g, " ");
  const state = String(seller.state || "").trim();
  const pin = String(seller.pincode || "").trim();
  const escapedState = state.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  if (pin) {
    const suffix = new RegExp(
      `[\\s,;\\-–—]*(?:${escapedState}[\\s,;\\-–—]*)?${pin}\\s*$`,
      "i"
    );
    address = address.replace(suffix, "").trim();
  }

  if (state) {
    const stateSuffix = new RegExp(
      `[\\s,;\\-–—]*${escapedState}\\s*$`,
      "i"
    );
    address = address.replace(stateSuffix, "").trim();
  }

  return address.replace(/[\s,;:–—-]+$/, "");
}

function renderInvoiceHtml(inv) {
  const seller=inv.seller||{}, buyer=inv.buyer||{};
  const sellerAddress = sellerAddressForPrint(seller);

  const rows=(inv.items||[]).map((x,i)=>`<tr><td>${i+1}</td><td>${esc(x.productName)}</td><td>${esc(x.hsnCode)}</td><td>${esc(x.quantity ?? "")}</td><td>${money(x.taxable)}</td><td>${esc(x.gstRate)}%</td><td>${money(x.cgst)}</td><td>${money(x.sgst)}</td><td>${money(x.igst)}</td><td>${money(x.lineTotal)}</td></tr>`).join("");

  return `<div id="gstPrintArea" style="font-family:Arial,sans-serif;color:#111;padding:24px">
    <div style="display:flex;justify-content:space-between;border-bottom:2px solid #222;padding-bottom:12px">
      <div>
        <h1 style="margin:0">${esc(seller.tradeName||"AYONIZA")}</h1>
        <strong>${esc(seller.legalName)}</strong>
        <p>${esc(sellerAddress)}${sellerAddress ? ", " : ""}${esc(seller.state)} - ${esc(seller.pincode)}</p>
        <b>GSTIN: ${esc(seller.gstin)}</b>
      </div>
      <div style="text-align:right">
        <h2>TAX INVOICE</h2>
        <p>Invoice: ${esc(inv.invoiceNo)}<br>Date: ${fmtDate(inv.invoiceDate)}<br>Order: ${esc(inv.orderId)}</p>
      </div>
    </div>

    <h3>Bill To / Ship To</h3>
    <p>
      <b>${esc(buyer.name)}</b><br>
      ${esc(buyer.address)}<br>
      ${esc(buyer.state)} - ${esc(buyer.pincode)}<br>
      ${buyer.gstin?`GSTIN: ${esc(buyer.gstin)}`:""}
    </p>

    <div class="gst-table-wrap">
      <table class="gst-table">
        <thead>
          <tr>
            <th>#</th><th>Product</th><th>HSN</th><th>Qty</th>
            <th>Taxable</th><th>Rate</th><th>CGST</th>
            <th>SGST</th><th>IGST</th><th>Total</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>

    <div style="text-align:right;margin-top:18px">
      <p>Taxable Value: <b>${money(inv.taxableValue)}</b></p>
      <p>CGST: ${money(inv.cgst)} | SGST: ${money(inv.sgst)} | IGST: ${money(inv.igst)}</p>
      <h2>Invoice Total: ${money(inv.total)}</h2>
    </div>

    <p style="margin-top:35px">
      Whether tax is payable on reverse charge: No<br>
      Place of Supply: ${esc(inv.placeOfSupply)} (${esc(inv.placeOfSupplyCode)})
    </p>
    <p style="margin-top:45px;text-align:right">
      For ${esc(seller.tradeName||"AYONIZA")}<br><br>
      Authorised Signatory
    </p>
  </div>`;
}

function printInvoice(id) {
  const inv=invoices.find(i=>i.id===id);
  if(!inv) throw new Error("Invoice nahi mila.");

  const w=window.open("","_blank","width=1100,height=800");
  if(!w) throw new Error("Popup blocked. Browser mein popups allow karke dobara try karein.");

  w.document.write(`<!doctype html><html><head>
    <title>${esc(inv.invoiceNo)}</title>
    <meta charset="utf-8">
    <style>
      body{margin:0}
      .gst-table{border-collapse:collapse;width:100%;font-size:12px}
      .gst-table th,.gst-table td{border:1px solid #aaa;padding:7px;text-align:left}
      @media print{button{display:none}}
    </style>
  </head><body>
    ${renderInvoiceHtml(inv)}
    <script>window.onload=()=>window.print();<\/script>
  </body></html>`);

  w.document.close();
}

function renderInvoices() {
  const rows=[...invoices].sort((a,b)=>(dateValue(b.invoiceDate)?.getTime()||0)-(dateValue(a.invoiceDate)?.getTime()||0));

  $("gstInvoicesTable").innerHTML=rows.length
    ? `<div class="gst-table-wrap">
        <table class="gst-table">
          <thead>
            <tr>
              <th>Invoice</th><th>Date</th><th>Channel</th><th>Order</th>
              <th>Taxable</th><th>GST</th><th>Total</th><th>Action</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(i=>`<tr>
              <td>${esc(i.invoiceNo)}</td>
              <td>${fmtDate(i.invoiceDate)}</td>
              <td>${esc(i.sourceChannel||"WEBSITE")}</td>
              <td>${esc(i.orderId||"")}</td>
              <td>${money(i.taxableValue)}</td>
              <td>${money(i.totalTax)}</td>
              <td>${money(i.total)}</td>
              <td><button class="gst-btn secondary" data-print="${esc(i.id)}">Print</button></td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>`
    : "<p>No invoices yet.</p>";
}

function remainingInvoiceAmounts(inv) {
  const issued = creditNotes.filter(c => c.originalInvoiceId === inv.id && c.status === "ISSUED");
  return {
    taxable: round2(Number(inv.taxableValue||0) - issued.reduce((s,c)=>s+Number(c.taxableValue||0),0)),
    cgst: round2(Number(inv.cgst||0) - issued.reduce((s,c)=>s+Number(c.cgst||0),0)),
    sgst: round2(Number(inv.sgst||0) - issued.reduce((s,c)=>s+Number(c.sgst||0),0)),
    igst: round2(Number(inv.igst||0) - issued.reduce((s,c)=>s+Number(c.igst||0),0)),
    total: round2(Number(inv.total||0) - issued.reduce((s,c)=>s+Number(c.total||0),0))
  };
}

function renderCreditNotes() {
  const select = $("gcnInvoice");
  if (select) {
    const chosen = select.value;
    const eligible = invoices.filter(i => i.status === "ISSUED");
    select.innerHTML = '<option value="">Select an issued invoice</option>' + eligible.map(i => {
      const rem = remainingInvoiceAmounts(i);
      return `<option value="${esc(i.id)}">${esc(i.invoiceNo)} • ${esc(i.buyer?.name||"")} • Remaining ${money(rem.total)}</option>`;
    }).join("");
    if (eligible.some(i=>i.id===chosen)) select.value=chosen;
  }
  const rows=[...creditNotes].sort((a,b)=>(dateValue(b.creditNoteDate)?.getTime()||0)-(dateValue(a.creditNoteDate)?.getTime()||0));
  $("gstCreditNotesTable").innerHTML=rows.length ? `<div class="gst-table-wrap"><table class="gst-table"><thead><tr><th>Credit note</th><th>Date</th><th>Original invoice</th><th>Type</th><th>Taxable reduction</th><th>GST reduction</th><th>Total</th><th>Status</th><th>Action</th></tr></thead><tbody>${rows.map(c=>`<tr><td>${esc(c.creditNoteNo)}</td><td>${fmtDate(c.creditNoteDate)}</td><td>${esc(c.originalInvoiceNo)}</td><td>${esc(c.noteType)}</td><td>${money(c.taxableValue)}</td><td>${money(Number(c.cgst||0)+Number(c.sgst||0)+Number(c.igst||0))}</td><td>${money(c.total)}</td><td>${esc(c.status)}</td><td>${c.status==="DRAFT"?`<button class="gst-btn" data-review-credit="${esc(c.id)}">Review Draft</button>`:`<button class="gst-btn secondary" data-print-credit="${esc(c.id)}">Print</button>`}</td></tr>`).join("")}</tbody></table></div>` : '<p>No credit notes issued.</p>';
}

function reviewAutomaticCreditNoteDraft(id) {
  const c = creditNotes.find(x=>x.id===id && x.status==="DRAFT");
  if (!c) throw new Error("Credit Note draft nahi mila. Refresh karke dobara try karein.");
  const inv = invoices.find(x=>x.id===c.originalInvoiceId);
  if (!inv || inv.status!=="ISSUED") throw new Error("Original issued invoice available nahi hai.");
  $("gcnDraftId").value = c.id;
  $("gcnInvoice").value = c.originalInvoiceId;
  $("gcnType").value = "GST";
  $("gcnDate").value = todayKey();
  const reasonSelect = $("gcnReason");
  const preferred = c.eventType==="CANCELLATION" ? "Order cancelled after invoice" : "Sales return";
  reasonSelect.value = [...reasonSelect.options].some(o=>o.value===preferred) ? preferred : reasonSelect.options[1]?.value || "";
  $("gcnTaxable").value = Number(c.taxableValue||0).toFixed(2);
  $("gcnCgst").value = Number(c.cgst||0).toFixed(2);
  $("gcnSgst").value = Number(c.sgst||0).toFixed(2);
  $("gcnIgst").value = Number(c.igst||0).toFixed(2);
  $("gcnTotal").value = Number(c.total||0).toFixed(2);
  $("gcnRefundRef").value = "";
  $("gcnItc").value = "PENDING";
  $("gcnReviewedBy").value = "";
  $("gstCreditNoteForm").scrollIntoView({behavior:"smooth",block:"start"});
  notify("Draft form mein load ho gaya. GST/Commercial treatment aur actual refund/return amount verify karein; bina eligibility proof GST reduction claim na karein.");
}

async function issueCreditNote(e) {
  e.preventDefault();
  validateSeller();
  const invoiceId=$("gcnInvoice").value;
  const inv=invoices.find(i=>i.id===invoiceId);
  if(!inv || inv.status!=="ISSUED") throw new Error("Select a valid issued original invoice.");
  const noteType=$("gcnType").value;
  const taxable=round2(Number($("gcnTaxable").value));
  const cgst=round2(Number($("gcnCgst").value||0));
  const sgst=round2(Number($("gcnSgst").value||0));
  const igst=round2(Number($("gcnIgst").value||0));
  const total=round2(Number($("gcnTotal").value));
  const tax=round2(cgst+sgst+igst);
  if(![taxable,cgst,sgst,igst,total].every(Number.isFinite) || taxable<=0 || total<=0) throw new Error("Enter valid positive taxable reduction and credit note total.");
  if(noteType==="GST" && Math.abs(total-(taxable+tax))>0.02) throw new Error("GST credit note total must equal taxable reduction plus CGST/SGST/IGST reductions.");
  if(noteType==="COMMERCIAL" && tax>0) throw new Error("Commercial credit note must have zero GST reduction.");
  const rem=remainingInvoiceAmounts(inv);
  if(taxable>rem.taxable+0.01 || cgst>rem.cgst+0.01 || sgst>rem.sgst+0.01 || igst>rem.igst+0.01 || total>rem.total+0.01) throw new Error("Credit note amount exceeds the remaining balance of the original invoice.");
  const noteDate=dateValue($("gcnDate").value);
  if(!noteDate) throw new Error("Select a valid credit note date.");
  const buyerGstin=String(inv.buyer?.gstin||"").trim().toUpperCase();
  const itcStatus=$("gcnItc").value;
  if(noteType==="GST" && buyerGstin && itcStatus!=="REVERSED") throw new Error("Registered buyer: record confirmation that the attributable ITC has been reversed before treating this GST credit note as eligible for output-tax reduction.");
  if(noteType==="GST" && !buyerGstin && itcStatus!=="INCIDENCE_NOT_PASSED") throw new Error("Unregistered buyer: confirm that the tax incidence has not been passed on before treating this GST credit note as eligible for output-tax reduction.");
  if(!confirm(`Issue ${noteType} credit note against ${inv.invoiceNo} for ${money(total)}?\n\nIssuing the record is permanent. Confirm the return/refund and GST treatment before proceeding.`)) return;
  const fy=financialYear(noteDate);
  const counterId=`CN_${fy.replace("-","_")}`;
  const counterRef=doc(db,"gst_counters",counterId);
  const draftId=String($("gcnDraftId")?.value||"").trim();
  const noteRef=draftId ? doc(db,"gst_credit_notes",draftId) : doc(collection(db,"gst_credit_notes"));
  let record;
  await runTransaction(db,async tx=>{
    const [counterSnap,invoiceSnap,noteSnap]=await Promise.all([tx.get(counterRef),tx.get(doc(db,"gst_invoices",invoiceId)),tx.get(noteRef)]);
    if(draftId && (!noteSnap.exists() || noteSnap.data().status!=="DRAFT")) throw new Error("Credit Note draft already issued or missing. Refresh and check register.");
    if(!invoiceSnap.exists()) throw new Error("Original invoice no longer exists. Refresh and retry.");
    const current=invoiceSnap.data();
    if(current.status!=="ISSUED") throw new Error("Original invoice is not in ISSUED status.");
    const seq=Number(counterSnap.exists()?counterSnap.data().lastCreditNoteNumber:0)+1;
    const no=`CN/${fy}/${String(seq).padStart(4,"0")}`;
    if(no.length>16) throw new Error("Credit note number exceeds the 16-character limit. Update numbering format.");
    tx.set(counterRef,{lastCreditNoteNumber:seq,financialYear:fy,updatedAt:serverTimestamp()},{merge:true});
    record={creditNoteNo:no,creditNoteDate:noteDate.toISOString(),financialYear:fy,status:"ISSUED",noteType,reason:$("gcnReason").value,originalInvoiceId:invoiceId,originalInvoiceNo:inv.invoiceNo,orderId:inv.orderId||"",sourceChannel:inv.sourceChannel||"WEBSITE",seller:inv.seller||{},buyer:inv.buyer||{},placeOfSupply:inv.placeOfSupply||"",placeOfSupplyCode:inv.placeOfSupplyCode||"",taxableValue:taxable,cgst:noteType==="GST"?cgst:0,sgst:noteType==="GST"?sgst:0,igst:noteType==="GST"?igst:0,totalTax:noteType==="GST"?tax:0,total,noteReference:String($("gcnRefundRef").value||"").trim(),buyerItcStatus:noteType==="GST"?itcStatus:"NOT_APPLICABLE",reviewedBy:String($("gcnReviewedBy").value||"").trim(),createdAt:serverTimestamp(),legalReviewRequired:true};
    tx.set(noteRef,record);
  });
  creditNotes=creditNotes.filter(c=>c.id!==noteRef.id);
  creditNotes.push({id:noteRef.id,...record});
  renderCreditNotes();
  renderOverview();
  e.target.reset();
  if ($("gcnDraftId")) $("gcnDraftId").value="";
  $("gcnDate").value=todayKey();
  notify(`Credit note ${record.creditNoteNo} issued and saved. Verify its return reporting separately.`);
}

function printCreditNote(id) {
  const c=creditNotes.find(x=>x.id===id);
  if(!c) throw new Error("Credit note not found.");
  const w=window.open("","_blank","width=1000,height=800");
  if(!w) throw new Error("Popup blocked. Allow popups and retry.");
  w.document.write(`<!doctype html><html><head><title>${esc(c.creditNoteNo)}</title><meta charset="utf-8"><style>body{font-family:Arial;padding:28px;color:#111}table{border-collapse:collapse;width:100%}td,th{border:1px solid #aaa;padding:8px;text-align:left}</style></head><body><h1>${esc(c.seller?.tradeName||"AYONIZA")}</h1><h2>${c.noteType==="GST"?"GST CREDIT NOTE":"COMMERCIAL CREDIT NOTE"}</h2><p><b>Credit Note No:</b> ${esc(c.creditNoteNo)} &nbsp; <b>Date:</b> ${fmtDate(c.creditNoteDate)}</p><p><b>Original Invoice:</b> ${esc(c.originalInvoiceNo)}<br><b>Reason:</b> ${esc(c.reason)}<br><b>Buyer:</b> ${esc(c.buyer?.name||"")}<br><b>GSTIN:</b> ${esc(c.buyer?.gstin||"Unregistered")}</p><table><tr><th>Taxable reduction</th><th>CGST</th><th>SGST</th><th>IGST</th><th>Total credit</th></tr><tr><td>${money(c.taxableValue)}</td><td>${money(c.cgst)}</td><td>${money(c.sgst)}</td><td>${money(c.igst)}</td><td>${money(c.total)}</td></tr></table><p>Buyer ITC status: ${esc(c.buyerItcStatus||"")}</p><p>Reference: ${esc(c.noteReference||"—")}</p><p style="margin-top:60px;text-align:right">For ${esc(c.seller?.tradeName||"AYONIZA")}<br><br>Authorised Signatory</p><script>window.onload=()=>window.print();<\/script></body></html>`);
  w.document.close();
}

function exportCreditNotes() {
  const rows=[["Credit Note No","Date","Type","Original Invoice No","Order ID","Reason","Taxable Reduction","CGST","SGST","IGST","Total","Buyer GSTIN","Buyer ITC Status","Reference"]];
  creditNotes.forEach(c=>rows.push([c.creditNoteNo,fmtDate(c.creditNoteDate),c.noteType,c.originalInvoiceNo,c.orderId,c.reason,c.taxableValue,c.cgst,c.sgst,c.igst,c.total,c.buyer?.gstin||"",c.buyerItcStatus||"",c.noteReference||""]));
  downloadCsv("AYONIZA_Credit_Note_Register.csv",rows);
}

function monthInvoices() {
  return invoices.filter(i=>i.status==="ISSUED" && monthMatches(i.invoiceDate,activeMonth));
}

function monthPurchases() {
  return purchases.filter(p=>monthMatches(p.invoiceDate,activeMonth));
}

function buildMonthlyReport() {
  activeMonth=$("gstMonth").value||activeMonth;
  const inv=monthInvoices(), pur=monthPurchases();

  const sums=inv.reduce((a,i)=>{
    a.taxable+=Number(i.taxableValue||0);
    a.cgst+=Number(i.cgst||0);
    a.sgst+=Number(i.sgst||0);
    a.igst+=Number(i.igst||0);
    a.total+=Number(i.total||0);
    return a;
  },{taxable:0,cgst:0,sgst:0,igst:0,total:0});

  const itc=pur.filter(p=>p.itcEligible&&p.gstr2bMatched)
    .reduce((s,p)=>s+Number(p.cgst||0)+Number(p.sgst||0)+Number(p.igst||0),0);

  $("gstMonthlySummary").innerHTML=`<div class="gst-grid">
    <div class="gst-stat"><small>Invoices</small><strong>${inv.length}</strong></div>
    <div class="gst-stat"><small>Taxable Sales</small><strong>${money(sums.taxable)}</strong></div>
    <div class="gst-stat"><small>Output GST</small><strong>${money(sums.cgst+sums.sgst+sums.igst)}</strong></div>
    <div class="gst-stat"><small>Potential matched ITC</small><strong>${money(itc)}</strong></div>
  </div>
  <p><b>CGST:</b> ${money(sums.cgst)} &nbsp; <b>SGST:</b> ${money(sums.sgst)} &nbsp; <b>IGST:</b> ${money(sums.igst)} &nbsp; <b>Invoice total:</b> ${money(sums.total)}</p>
  <p><b>Indicative net tax before statutory credit utilisation:</b> ${money(sums.cgst+sums.sgst+sums.igst-itc)}</p>
  <p class="gst-muted">Working summary only. Review credit utilisation, reversals, amendments, credit notes, advances, marketplace ECO/TCS disclosures and other applicable GSTR-3B/GSTR-1 fields before filing.</p>`;
}

function exportSales() {
  activeMonth=$("gstMonth")?.value||activeMonth;
  const inv=monthInvoices();
  const rows=[["Invoice No","Invoice Date","Channel","Order ID","Customer","Customer GSTIN","Place of Supply","HSN","Taxable Value","GST Rate","CGST","SGST","IGST","Total"]];

  for(const i of inv) {
    for(const x of i.items||[]) {
      rows.push([i.invoiceNo,fmtDate(i.invoiceDate),i.sourceChannel||"WEBSITE",i.orderId,i.buyer?.name,i.buyer?.gstin,i.placeOfSupply,x.hsnCode,x.taxable,x.gstRate,x.cgst,x.sgst,x.igst,x.lineTotal]);
    }
  }

  downloadCsv(`AYONIZA_Sales_Register_${activeMonth}.csv`,rows);
}

function exportB2B() {
  const rows=[["Invoice No","Invoice Date","Customer GSTIN","Customer Name","Place of Supply","Taxable Value","Rate","CGST","SGST","IGST","Invoice Total"]];

  for(const i of monthInvoices().filter(x=>isWebsite(x)&&x.buyer?.gstin)) {
    rows.push([i.invoiceNo,fmtDate(i.invoiceDate),i.buyer.gstin,i.buyer.name,i.placeOfSupply,i.taxableValue,(i.items||[]).map(x=>x.gstRate).join("|"),i.cgst,i.sgst,i.igst,i.total]);
  }

  downloadCsv(`AYONIZA_GSTR1_B2B_working_${activeMonth}.csv`,rows);
}

function exportB2C() {
  const rows=[["Invoice No","Invoice Date","Place of Supply","Taxable Value","CGST","SGST","IGST","Invoice Total"]];

  for(const i of monthInvoices().filter(x=>isWebsite(x)&&!x.buyer?.gstin)) {
    rows.push([i.invoiceNo,fmtDate(i.invoiceDate),i.placeOfSupply,i.taxableValue,i.cgst,i.sgst,i.igst,i.total]);
  }

  downloadCsv(`AYONIZA_GSTR1_B2C_working_${activeMonth}.csv`,rows);
}

function exportEco() {
  const rows=[["E-commerce Operator","Invoice No","Date","Customer GSTIN","Place of Supply","Taxable Value","Rate","CGST","SGST","IGST","Total"]];

  for(const i of monthInvoices().filter(x=>!isWebsite(x))) {
    rows.push([i.sourceChannel,i.invoiceNo,fmtDate(i.invoiceDate),i.buyer?.gstin,i.placeOfSupply,i.taxableValue,(i.items||[]).map(x=>x.gstRate).join("|"),i.cgst,i.sgst,i.igst,i.total]);
  }

  downloadCsv(`AYONIZA_GSTR1_ECO_working_${activeMonth}.csv`,rows);
}

function exportGstr3b() {
  const inv=monthInvoices(), pur=monthPurchases();

  const output=inv.reduce((a,i)=>({
    cgst:a.cgst+Number(i.cgst||0),
    sgst:a.sgst+Number(i.sgst||0),
    igst:a.igst+Number(i.igst||0),
    taxable:a.taxable+Number(i.taxableValue||0)
  }),{cgst:0,sgst:0,igst:0,taxable:0});

  const itc=pur.filter(p=>p.itcEligible&&p.gstr2bMatched).reduce((a,p)=>({
    cgst:a.cgst+Number(p.cgst||0),
    sgst:a.sgst+Number(p.sgst||0),
    igst:a.igst+Number(p.igst||0)
  }),{cgst:0,sgst:0,igst:0});

  downloadCsv(`AYONIZA_GSTR3B_working_${activeMonth}.csv`,[
    ["Particular","Taxable Value","IGST","CGST","SGST"],
    ["Outward taxable supplies",round2(output.taxable),round2(output.igst),round2(output.cgst),round2(output.sgst)],
    ["Eligible ITC (working figure)",0,round2(itc.igst),round2(itc.cgst),round2(itc.sgst)],
    ["Indicative net before utilisation",0,round2(output.igst-itc.igst),round2(output.cgst-itc.cgst),round2(output.sgst-itc.sgst)]
  ]);
}

function exportItc() {
  const rows=[["Supplier","Supplier GSTIN","Invoice No","Date","Taxable","CGST","SGST","IGST","Total","ITC Eligible","GSTR-2B Matched"]];

  for(const p of monthPurchases()) {
    rows.push([p.supplier,p.supplierGstin,p.supplierInvoiceNo,fmtDate(p.invoiceDate),p.taxableValue,p.cgst,p.sgst,p.igst,p.total,p.itcEligible?"Yes":"No",p.gstr2bMatched?"Yes":"No"]);
  }

  downloadCsv(`AYONIZA_Purchase_ITC_${activeMonth}.csv`,rows);
}

async function savePurchase(e) {
  e.preventDefault();

  const p={
    supplier:$("gpSupplier").value.trim(),
    supplierGstin:$("gpGstin").value.trim().toUpperCase(),
    supplierInvoiceNo:$("gpInvoiceNo").value.trim(),
    invoiceDate:$("gpDate").value,
    taxableValue:round2(Number($("gpTaxable").value)),
    cgst:round2(Number($("gpCgst").value||0)),
    sgst:round2(Number($("gpSgst").value||0)),
    igst:round2(Number($("gpIgst").value||0)),
    total:round2(Number($("gpTotal").value)),
    itcEligible:$("gpEligible").value==="yes",
    gstr2bMatched:$("gp2b").value==="yes",
    createdAt:serverTimestamp()
  };

  if(!p.supplier||!p.supplierInvoiceNo||!p.invoiceDate||!(p.total>0)) {
    throw new Error("Purchase invoice details complete karein.");
  }

  if(p.supplierGstin && !GSTIN_RE.test(p.supplierGstin)) {
    throw new Error("Supplier GSTIN ka format valid nahi hai.");
  }

  if(Math.abs((p.taxableValue+p.cgst+p.sgst+p.igst)-p.total)>1) {
    throw new Error("Taxable + GST total invoice value se match nahi karta.");
  }

  const ref = await addDoc(collection(db,"gst_purchases"),p);
  purchases.push({id:ref.id,...p});
  $("gstPurchaseForm").reset();
  $("gpDate").value=todayKey();
  renderPurchases();
  buildMonthlyReport();
  notify("Purchase invoice save ho gaya.");
}

function renderPurchases() {
  $("gstPurchasesTable").innerHTML=purchases.length
    ? `<div class="gst-table-wrap">
        <table class="gst-table">
          <thead><tr><th>Supplier</th><th>Invoice</th><th>Date</th><th>Taxable</th><th>GST</th><th>ITC</th><th>2B</th></tr></thead>
          <tbody>
            ${purchases.map(p=>`<tr>
              <td>${esc(p.supplier)}</td>
              <td>${esc(p.supplierInvoiceNo)}</td>
              <td>${fmtDate(p.invoiceDate)}</td>
              <td>${money(p.taxableValue)}</td>
              <td>${money(Number(p.cgst)+Number(p.sgst)+Number(p.igst))}</td>
              <td>${p.itcEligible?"Potential":"No"}</td>
              <td>${p.gstr2bMatched?"Yes":"No"}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>`
    : "<p>No purchase invoices added.</p>";
}

function parseCsv(text) {
  const rows=[];
  let row=[],cell="",quoted=false;

  for(let i=0;i<text.length;i++) {
    const c=text[i],n=text[i+1];

    if(c==='"'&&quoted&&n==='"') {
      cell+='"';i++;
    } else if(c==='"') {
      quoted=!quoted;
    } else if(c===","&&!quoted) {
      row.push(cell);cell="";
    } else if((c==="\n"||c==="\r")&&!quoted) {
      if(c==="\r"&&n==="\n")i++;
      row.push(cell);
      if(row.some(x=>x.trim()))rows.push(row);
      row=[];cell="";
    } else {
      cell+=c;
    }
  }

  row.push(cell);
  if(row.some(x=>x.trim()))rows.push(row);
  return rows;
}

async function importMarketplaceCsv() {
  const file=$("gstMarketplaceFile").files?.[0];
  if(!file) throw new Error("Pehle CSV file select karein.");

  const parsed=parseCsv(await file.text());
  if(parsed.length<2) throw new Error("CSV mein data rows nahi hain.");

  const headers=parsed[0].map(x=>x.trim().replace(/^\uFEFF/,""));
  const idx=Object.fromEntries(headers.map((h,i)=>[h,i]));
  const required=["channel","invoiceNo","invoiceDate","placeOfSupply","hsnCode","taxableValue","gstRate","total"];
  const missing=required.filter(k=>idx[k]===undefined);

  if(missing.length) {
    throw new Error("Required CSV headers missing: "+missing.join(", "));
  }

  let imported=0, skipped=0;

  for(const row of parsed.slice(1)) {
    const v=k=>row[idx[k]]??"";
    const channel=String(v("channel")).trim().toUpperCase();
    const invoiceNo=String(v("invoiceNo")).trim();

    if(!channel||!invoiceNo||!String(v("placeOfSupply")).trim()) {
      skipped++;
      continue;
    }

    const customerGstin=String(v("customerGSTIN")||"").trim().toUpperCase();
    if(customerGstin && !GSTIN_RE.test(customerGstin)) {
      skipped++;
      continue;
    }

    const id="market_"+channel.toLowerCase().replace(/[^a-z0-9]/g,"_")+"_"+invoiceNo.replace(/[^a-zA-Z0-9_-]/g,"_");
    const ref=doc(db,"gst_invoices",id);
    const existing=await getDoc(ref);

    if(existing.exists()) {
      skipped++;
      continue;
    }

    const cgst=Number(v("cgst")||0);
    const sgst=Number(v("sgst")||0);
    const igst=Number(v("igst")||0);
    const invoiceDate = dateValue(String(v("invoiceDate")).trim());

    if(!invoiceDate) {
      skipped++;
      continue;
    }

    const record={
      invoiceNo,
      invoiceDate:invoiceDate.toISOString(),
      financialYear:financialYear(invoiceDate),
      status:"ISSUED",
      sourceChannel:channel,
      orderId:String(v("orderId")||""),
      buyer:{
        name:String(v("customerName")||""),
        gstin:customerGstin
      },
      placeOfSupply:String(v("placeOfSupply")),
      items:[{
        productName:String(v("productName")||"Marketplace product"),
        hsnCode:String(v("hsnCode")),
        gstRate:Number(v("gstRate")),
        taxable:Number(v("taxableValue")),
        cgst,sgst,igst,
        lineTotal:Number(v("total"))
      }],
      taxableValue:Number(v("taxableValue")),
      cgst,sgst,igst,
      totalTax:cgst+sgst+igst,
      total:Number(v("total")),
      importedAt:serverTimestamp()
    };

    if(![record.taxableValue,record.total,record.items[0].gstRate,cgst,sgst,igst].every(Number.isFinite)) {
      skipped++;
      continue;
    }

    await setDoc(ref,record);
    invoices.push({id,...record});
    imported++;
  }

  renderOverview();
  renderInvoices();
  notify(`Marketplace import complete: ${imported} imported, ${skipped} duplicate/invalid skipped.`,false,"gstImportMessage");
}

function renderTemplate() {
  downloadCsv("AYONIZA_Marketplace_Invoice_Import_Template.csv",[
    ["channel","invoiceNo","invoiceDate","customerName","customerGSTIN","placeOfSupply","hsnCode","taxableValue","gstRate","cgst","sgst","igst","total","orderId","productName"],
    ["MEESHO","MEE/001","2026-12-01","Customer","","Madhya Pradesh","7117","193.20","3","1.45","1.45","0","196.10","ORDER001","Imitation jewellery"]
  ]);
}

function bindEvents() {
  $("gstSettingsForm").addEventListener("submit",e=>saveSettings(e).catch(err=>notify(err.message,true)));
  $("gstPurchaseForm").addEventListener("submit",e=>savePurchase(e).catch(err=>notify(err.message,true)));
  $("gstCreditNoteForm").addEventListener("submit",e=>issueCreditNote(e).catch(err=>notify(err.message,true)));
  $("gstCreditCsvBtn").addEventListener("click",exportCreditNotes);
  $("gcnDate").value=todayKey();

  $("gstRefreshBtn").addEventListener("click",()=>loadAll()
    .then(()=>{fillSettings();renderInvoices();renderPurchases();notify("GST data refreshed.");})
    .catch(err=>notify(err.message,true)));

  $("gstBuildReports").addEventListener("click",buildMonthlyReport);
  $("gstSalesCsvBtn").addEventListener("click",exportSales);
  $("gstTemplateBtn").addEventListener("click",renderTemplate);

  $("gstImportBtn").addEventListener("click",()=>importMarketplaceCsv()
    .catch(err=>notify(err.message,true,"gstImportMessage")));

  sectionClickHandler();

  document.querySelectorAll("[data-export]").forEach(b=>b.addEventListener("click",()=>{
    activeMonth=$("gstMonth").value||activeMonth;
    const type=b.dataset.export;

    ({
      sales:exportSales,
      b2b:exportB2B,
      b2c:exportB2C,
      eco:exportEco,
      gstr3b:exportGstr3b,
      itc:exportItc
    }[type]||(()=>{}))();
  }));
}

function sectionClickHandler() {
  $("gstManagementSection").addEventListener("click",async e=>{
    const issue=e.target.closest("[data-issue]");
    const print=e.target.closest("[data-print]");
    const save=e.target.closest("[data-save-tax]");
    const printCredit=e.target.closest("[data-print-credit]");
    const reviewCredit=e.target.closest("[data-review-credit]");

    try {
      if(issue) {
        // GST invoice normally maal bhejte waqt issue hota hai. Bina shipment ke
        // banaya aur baad me order cancel hua to credit note chahiye hoga.
        const o = orders.find(x => x.firebaseId === issue.dataset.issue);
        if (o && !isShipped(o) &&
            !confirm("Is order ki shipment abhi nahi bani hai.\n\nGST invoice normally maal bhejte waqt (ya usse pehle) issue hota hai. Agar ye order baad me cancel ya return hua, to credit note banana padega.\n\nPhir bhi invoice banana hai?")) {
          return;
        }

        issue.disabled=true;
        issue.textContent="Preparing...";
        await issueInvoice(issue.dataset.issue);
      }

      if(print) {
        printInvoice(print.dataset.print);
      }

      if(save) {
        save.disabled=true;
        await saveProductTax(save);
      }
      if(printCredit) printCreditNote(printCredit.dataset.printCredit);
      if(reviewCredit) reviewAutomaticCreditNoteDraft(reviewCredit.dataset.reviewCredit);
    } catch(err) {
      notify(err.message,true);
    } finally {
      if(issue) {
        issue.disabled=false;
        issue.textContent="Prepare Invoice";
      }
      if(save) save.disabled=false;
    }
  });
}

onAuthStateChanged(auth, user => {
  if (!user || !ADMIN_UIDS.has(user.uid)) return;

  try {
    // Sirf tab/button banao. Data tab load hoga jab GST tab pehli baar khulega.
    injectModule();
  } catch(err) {
    console.error("GST module load failed:",err);
  }
});
})();

// =====================================================
// PART 6: MONTHLY PROFIT ("Profit" tab)
// Collections (sab sirf admin ke liye): product_costs, order_costs, expenses, profit_settings
// Cost price alag collection me hai, kyunki "products" public-readable hai.
// =====================================================

(function () {
  const PF = {
    orders: [], products: [], costs: {}, orderCosts: {}, expenses: [],
    settings: null, loaded: false
  };

  const DEFAULTS = {
    defaultShipping: 0,   // har order par shipping ka average kharcha (₹)
    packaging: 0,         // har order par packaging (₹)
    feePct: 2,            // payment gateway fee % (apna actual rate daalein)
    gstRate: 3,           // jin products par GST rate set nahi
    exGst: true,          // sales me se GST alag karein
    feeOnCancelled: true  // cancel hue paid order ki gateway fee bhi kharcha maanein
  };

  const EXPENSE_CATEGORIES = [
    "Ads / Marketing", "Packaging", "Photography / Content", "Salary / Labour",
    "Rent", "Software / Tools", "Travel", "Other"
  ];

  const pad = (n) => String(n).padStart(2, "0");
  const mKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  const todayStr = () => { const d = new Date(); return `${mKey(d)}-${pad(d.getDate())}`; };
  const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  const rupee = (n) => "₹" + Number(n || 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const toDate = (v) => {
    if (!v) return null;
    if (v.toDate) return v.toDate();
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
      const [y, m, d] = v.split("-").map(Number);
      return new Date(y, m - 1, d);
    }
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  const paidOrder = (o) => ["PAID", "SUCCESS", "VERIFIED"].includes(String(o.paymentStatus || "").toUpperCase());
  const cancelledOrder = (o) => String(o.orderStatus || "").toUpperCase() === "CANCELLED";

  const cfg = () => ({ ...DEFAULTS, ...(PF.settings || {}) });

  // CSV me Excel formula injection se bachav
  const csvCell = (v) => {
    let s = String(v ?? "");
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };

  // <calc>
  function findProduct(item, products) {
    const id = String(item.productId || item.id || "");
    const name = String(item.productName || item.name || "");
    return products.find((p) => p.id === id) ||
      products.find((p) => String(p.name || p.title || p.productName || "") === name) || null;
  }

  // Ek order ka hisaab. ctx = { products, costs, orderCosts, c }
  function calcOrder(o, ctx) {
    const { products, costs, orderCosts, c } = ctx;
    const items = Array.isArray(o.items) ? o.items : [];
    const gross = r2(Number(o.total) || 0);
    const cancelled = cancelledOrder(o);

    let linesSum = 0, gstRaw = 0, cogs = 0, missing = 0;
    const missingNames = [];

    items.forEach((it) => {
      const p = findProduct(it, products);
      const qty = Math.max(1, Math.floor(Number(it.quantity || it.qty || 1)));
      const lt = Number(it.lineTotal);
      const line = Number.isFinite(lt) && lt >= 0 ? lt : Number(it.price || 0) * qty;
      linesSum += line;

      const itemRate = Number(it.gstRate);
      const prodRate = p ? Number(p.gstRate) : NaN;
      const rate = Number.isFinite(itemRate) ? itemRate : (Number.isFinite(prodRate) ? prodRate : Number(c.gstRate));

      if (c.exGst && rate > 0) gstRaw += line - line / (1 + rate / 100);

      const cost = p ? costs[p.id] : undefined;
      if (cost === undefined || !Number.isFinite(Number(cost))) {
        missing++;
        missingNames.push(String(it.productName || it.name || "Product"));
      } else {
        cogs += Number(cost) * qty;
      }
    });

    // Discount/coupon se order total lines se alag ho to GST usi anupat me
    const gst = linesSum > 0 ? r2(gstRaw * (gross / linesSum)) : 0;

    const fee = r2(gross * Number(c.feePct || 0) / 100);

    if (cancelled) {
      // Cancel + refund: sales nahi, maal nahi gaya. Sirf gateway fee doob jati hai.
      const lost = c.feeOnCancelled ? fee : 0;
      return {
        o, cancelled: true, gross, gst: 0, revenue: 0, cogs: 0, shipping: 0, packaging: 0,
        fee: lost, profit: r2(-lost), missing: 0, missingNames: []
      };
    }

    const oc = orderCosts[o.firebaseId];
    const shipping = oc && Number.isFinite(Number(oc.shippingCost))
      ? Number(oc.shippingCost)
      : Number(c.defaultShipping || 0);
    const packaging = Number(c.packaging || 0);
    const revenue = r2(gross - gst);
    cogs = r2(cogs);

    return {
      o, cancelled: false, gross, gst, revenue, cogs,
      shipping: r2(shipping), packaging: r2(packaging), fee,
      profit: r2(revenue - cogs - shipping - packaging - fee),
      missing, missingNames,
      shippingIsCustom: !!(oc && Number.isFinite(Number(oc.shippingCost)))
    };
  }
  // </calc>

  // ---------- Styles ----------
  const style = document.createElement("style");
  style.textContent = `
    #profitSection{max-width:1552px;width:calc(100% - 48px);margin:24px auto;padding:20px;background:#fff;border-radius:14px;box-shadow:0 3px 14px rgba(0,0,0,.07)}
    .pf-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:16px 0}
    .pf-stat{background:#f8f4f6;padding:14px;border-radius:10px}
    .pf-stat small{display:block;color:#655d62;margin-bottom:6px}
    .pf-stat strong{font-size:19px}
    .pf-stat.big{background:#241821;color:#fff}.pf-stat.big small{color:#d9ccd4}
    .pf-stat.loss{background:#b42318}
    .pf-panel{border:1px solid #eee;border-radius:11px;padding:16px;margin:16px 0}
    .pf-panel h3{margin:0 0 12px}
    .pf-form{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
    .pf-form label{display:flex;flex-direction:column;gap:6px;font-size:13px;font-weight:700}
    .pf-form input,.pf-form select,.pf-inp{padding:9px;border:1px solid #ccc;border-radius:7px;font:inherit;min-width:0}
    .pf-btn{border:0;background:#241821;color:#fff;border-radius:7px;padding:10px 13px;cursor:pointer;font-weight:600;margin:4px 5px 4px 0}
    .pf-btn.secondary{background:#f0eaf0;color:#241821}
    .pf-btn:disabled{opacity:.5;cursor:not-allowed}
    .pf-note{padding:11px 13px;background:#fff8e6;border:1px solid #f1dfaa;border-radius:8px;font-size:13px;line-height:1.5;margin:12px 0}
    .pf-ok{background:#effaf1;border-color:#b9e3c2}.pf-err{background:#fff0ef;border-color:#f2c4c0}
    .pf-wrap{overflow:auto}
    .pf-table{border-collapse:collapse;width:100%;min-width:900px;font-size:13px}
    .pf-table th,.pf-table td{text-align:left;padding:9px;border-bottom:1px solid #eee;vertical-align:middle}
    .pf-table th{background:#faf7f8;white-space:nowrap}
    .pf-table td.num,.pf-table th.num{text-align:right;white-space:nowrap}
    .pf-pos{color:#1c6b2b;font-weight:700}.pf-neg{color:#b42318;font-weight:700}
    .pf-muted{color:#666;font-size:12px}
    .pf-inline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .pf-pill{display:inline-block;padding:2px 8px;border-radius:99px;font-size:11px;font-weight:700;background:#f2f2f2}
    .pf-pill.bad{background:#fde4e1;color:#b42318}
    details.pf-panel>summary{cursor:pointer;font-weight:700;font-size:16px}
    @media(max-width:900px){.pf-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.pf-form{grid-template-columns:repeat(2,minmax(0,1fr))}}
    @media(max-width:600px){#profitSection{width:calc(100% - 20px);padding:13px}.pf-grid,.pf-form{grid-template-columns:1fr}}
  `;
  document.head.appendChild(style);

  function notify(message, error = false) {
    const el = $("pfMessage");
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
    el.className = "pf-note " + (error ? "pf-err" : "pf-ok");
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 6000);
  }

  // ---------- Tab inject ----------
  function injectModule() {
    if ($("profitSection")) return;

    const nav = document.querySelector(".admin-nav");
    const refresh = $("refreshAdminData");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "profitNavBtn";
    btn.textContent = "Profit";
    btn.dataset.target = "profitSection";
    if (nav) nav.insertBefore(btn, refresh || null);

    const section = document.createElement("section");
    section.id = "profitSection";
    section.className = "extra-section admin-view";
    section.innerHTML = `
      <h2>Monthly Profit</h2>
      <p class="pf-muted">Paid orders ke hisaab se. Sales me se GST alag, phir maal ki cost, shipping, gateway fee aur baaki kharche ghata kar net profit.</p>
      <div id="pfMessage" class="pf-note" hidden></div>
      <div class="pf-inline">
        <label>Month <input id="pfMonth" type="month" class="pf-inp"></label>
        <button type="button" class="pf-btn secondary" id="pfReload">Refresh data</button>
        <button type="button" class="pf-btn secondary" id="pfExport">Download CSV</button>
      </div>
      <div id="pfBody"><p class="pf-muted">Loading...</p></div>
    `;
    document.body.appendChild(section);

    $("pfMonth").value = mKey(new Date());

    btn.addEventListener("click", () => {
      document.querySelectorAll(".admin-view").forEach((v) => v.classList.toggle("active", v === section));
      document.querySelectorAll(".admin-nav [data-target]").forEach((b) => b.classList.toggle("active", b === btn));
      window.scrollTo({ top: 0, behavior: "smooth" });
      ensureLoaded().catch((err) => notify("Profit data load nahi hua: " + err.message, true));
    });

    document.querySelectorAll(".admin-nav [data-target]").forEach((b) => {
      if (b === btn) return;
      b.addEventListener("click", () => {
        section.classList.remove("active");
        btn.classList.remove("active");
      });
    });

    $("pfMonth").addEventListener("change", render);
    $("pfReload").addEventListener("click", () =>
      loadAll().then(() => notify("Data refresh ho gaya.")).catch((err) => notify(err.message, true)));
    $("pfExport").addEventListener("click", exportCsv);
    section.addEventListener("click", onClick);
    section.addEventListener("submit", onSubmit);
  }

  // ---------- Data ----------
  async function safeDocs(name) {
    try {
      return (await getDocs(collection(db, name))).docs;
    } catch (err) {
      if (err.code === "permission-denied") {
        throw new Error(`Firestore rules me "${name}" collection ka admin rule add karna baaki hai.`);
      }
      throw err;
    }
  }

  async function loadAll() {
    const [oDocs, pDocs, cDocs, ocDocs, eDocs] = await Promise.all([
      safeDocs("orders"), safeDocs("products"), safeDocs("product_costs"),
      safeDocs("order_costs"), safeDocs("expenses")
    ]);

    PF.orders = oDocs.map((d) => ({ firebaseId: d.id, ...d.data() }));
    PF.products = pDocs.map((d) => ({ id: d.id, ...d.data() }))
      .sort((a, b) => String(a.name || a.title || "").localeCompare(String(b.name || b.title || "")));

    PF.costs = {};
    cDocs.forEach((d) => {
      const v = Number(d.data().costPrice);
      if (Number.isFinite(v)) PF.costs[d.id] = v;
    });

    PF.orderCosts = {};
    ocDocs.forEach((d) => { PF.orderCosts[d.id] = d.data(); });

    PF.expenses = eDocs.map((d) => ({ id: d.id, ...d.data() }));

    try {
      const s = await getDoc(doc(db, "profit_settings", "profile"));
      PF.settings = s.exists() ? s.data() : null;
    } catch (err) {
      if (err.code === "permission-denied") {
        throw new Error('Firestore rules me "profit_settings" collection ka admin rule add karna baaki hai.');
      }
      throw err;
    }

    PF.loaded = true;
    render();
  }

  async function ensureLoaded() {
    if (PF.loaded) { render(); return; }
    await loadAll();
  }

  // ---------- Report ----------
  let lastRows = [];
  let lastExpenses = [];
  let lastSum = null;

  function currentMonth() {
    return $("pfMonth").value || mKey(new Date());
  }

  function render() {
    const body = $("pfBody");
    if (!body) return;

    const month = currentMonth();
    const c = cfg();
    const ctx = { products: PF.products, costs: PF.costs, orderCosts: PF.orderCosts, c };

    const rows = PF.orders
      .filter((o) => paidOrder(o))
      .filter((o) => { const d = toDate(o.createdAt); return d && mKey(d) === month; })
      .sort((a, b) => (toDate(b.createdAt)?.getTime() || 0) - (toDate(a.createdAt)?.getTime() || 0))
      .map((o) => calcOrder(o, ctx));

    const exps = PF.expenses
      .filter((e) => { const d = toDate(e.date); return d && mKey(d) === month; })
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));

    const live = rows.filter((r) => !r.cancelled);
    const sum = {
      orders: live.length,
      cancelled: rows.length - live.length,
      gross: r2(live.reduce((s, r) => s + r.gross, 0)),
      gst: r2(live.reduce((s, r) => s + r.gst, 0)),
      revenue: r2(live.reduce((s, r) => s + r.revenue, 0)),
      cogs: r2(live.reduce((s, r) => s + r.cogs, 0)),
      shipping: r2(live.reduce((s, r) => s + r.shipping, 0)),
      packaging: r2(live.reduce((s, r) => s + r.packaging, 0)),
      fee: r2(live.reduce((s, r) => s + r.fee, 0)),
      lostFee: r2(rows.filter((r) => r.cancelled).reduce((s, r) => s + r.fee, 0)),
      missingItems: live.reduce((s, r) => s + r.missing, 0)
    };
    sum.orderProfit = r2(rows.reduce((s, r) => s + r.profit, 0));
    sum.otherExpenses = r2(exps.reduce((s, e) => s + Number(e.amount || 0), 0));
    sum.net = r2(sum.orderProfit - sum.otherExpenses);
    sum.margin = sum.revenue > 0 ? r2(sum.net / sum.revenue * 100) : 0;

    lastRows = rows; lastExpenses = exps; lastSum = sum;

    const missingProducts = new Set();
    live.forEach((r) => r.missingNames.forEach((n) => missingProducts.add(n)));

    const stat = (label, value, cls = "") => `<div class="pf-stat ${cls}"><small>${label}</small><strong>${value}</strong></div>`;

    const orderRows = rows.map((r) => {
      const o = r.o;
      const d = toDate(o.createdAt);
      return `<tr>
        <td>${esc(o.orderId || o.firebaseId)}${r.cancelled ? ' <span class="pf-pill bad">Cancelled</span>' : ""}${r.missing ? ' <span class="pf-pill bad" title="Cost price missing">cost?</span>' : ""}</td>
        <td>${d ? d.toLocaleDateString("en-IN") : "—"}</td>
        <td class="num">${rupee(r.gross)}</td>
        <td class="num">${rupee(r.gst)}</td>
        <td class="num">${rupee(r.revenue)}</td>
        <td class="num">${rupee(r.cogs)}</td>
        <td class="num">${r.cancelled ? rupee(0) : `<input class="pf-inp" style="width:90px" type="number" min="0" step="0.01" data-ship-input="${esc(o.firebaseId)}" value="${r.shipping}"> <button type="button" class="pf-btn secondary" style="padding:6px 9px" data-save-ship="${esc(o.firebaseId)}">Save</button>`}</td>
        <td class="num">${rupee(r.fee)}</td>
        <td class="num ${r.profit >= 0 ? "pf-pos" : "pf-neg"}">${rupee(r.profit)}</td>
      </tr>`;
    }).join("");

    const expRows = exps.map((e) => `<tr>
        <td>${esc(e.date)}</td><td>${esc(e.category || "")}</td><td>${esc(e.note || "")}</td>
        <td class="num">${rupee(e.amount)}</td>
        <td><button type="button" class="pf-btn secondary" style="padding:6px 9px" data-del-expense="${esc(e.id)}">Delete</button></td>
      </tr>`).join("");

    const costRows = PF.products.map((p) => `<tr>
        <td>${esc(p.name || p.title || p.productName || "Unnamed")}</td>
        <td class="num">${rupee(p.price)}</td>
        <td><input class="pf-inp" style="width:110px" type="number" min="0" step="0.01" data-cost-input="${esc(p.id)}" value="${PF.costs[p.id] ?? ""}" placeholder="Cost ₹"></td>
        <td><button type="button" class="pf-btn secondary" style="padding:6px 9px" data-save-cost="${esc(p.id)}">Save</button></td>
      </tr>`).join("");

    body.innerHTML = `
      ${sum.missingItems ? `<div class="pf-note">${sum.missingItems} item(s) ka cost price set nahi hai (${[...missingProducts].slice(0, 5).map(esc).join(", ")}${missingProducts.size > 5 ? "..." : ""}). Unki cost 0 maani gayi hai, isliye profit asli se <b>zyada</b> dikh raha hai. Neeche "Product cost prices" me bharein.</div>` : ""}

      <div class="pf-grid">
        ${stat("Net profit (is mahine)", rupee(sum.net), "big" + (sum.net < 0 ? " loss" : ""))}
        ${stat("Profit margin (revenue par)", sum.margin + "%")}
        ${stat("Orders (paid, active)", sum.orders + (sum.cancelled ? ` <span class="pf-muted">+${sum.cancelled} cancelled</span>` : ""))}
        ${stat("Gross sales (GST ke saath)", rupee(sum.gross))}
        ${stat("GST (sales me included)", rupee(sum.gst))}
        ${stat("Revenue (GST ke bina)", rupee(sum.revenue))}
        ${stat("Product cost", rupee(sum.cogs))}
        ${stat("Shipping + packaging", rupee(sum.shipping + sum.packaging))}
        ${stat("Gateway fee", rupee(sum.fee + sum.lostFee))}
        ${stat("Baaki kharche", rupee(sum.otherExpenses))}
        ${stat("Orders se profit", rupee(sum.orderProfit))}
      </div>

      <p class="pf-muted">Net profit = Revenue − Product cost − Shipping − Packaging − Gateway fee − Baaki kharche. Ye aapke GST filing ka hisaab nahi hai; GST Management tab alag hai.</p>

      <div class="pf-panel">
        <h3>Orders ka hisaab</h3>
        <div class="pf-wrap">${rows.length ? `<table class="pf-table"><thead><tr><th>Order</th><th>Date</th><th class="num">Sales</th><th class="num">GST</th><th class="num">Revenue</th><th class="num">Cost</th><th class="num">Shipping</th><th class="num">Gateway fee</th><th class="num">Profit</th></tr></thead><tbody>${orderRows}</tbody></table>` : "<p>Is mahine koi paid order nahi hai.</p>"}</div>
        <p class="pf-muted">Shipping ka asli kharcha FShip se dekh kar yahan order-wise save kar sakte ho. Khali chhodne par Settings wala average lagta hai.</p>
      </div>

      <div class="pf-panel">
        <h3>Baaki kharche (ads, rent, salary, etc.)</h3>
        <form id="pfExpenseForm" class="pf-form">
          <label>Date<input id="pfExpDate" type="date" required class="pf-inp" value="${todayStr()}"></label>
          <label>Category<select id="pfExpCat" class="pf-inp">${EXPENSE_CATEGORIES.map((x) => `<option>${esc(x)}</option>`).join("")}</select></label>
          <label>Amount (₹)<input id="pfExpAmt" type="number" min="0.01" step="0.01" required class="pf-inp"></label>
          <label style="grid-column:1/-1">Note (optional)<input id="pfExpNote" maxlength="120" class="pf-inp"></label>
          <div class="pf-inline"><button class="pf-btn" type="submit">Add expense</button></div>
        </form>
        <div class="pf-wrap" style="margin-top:12px">${exps.length ? `<table class="pf-table" style="min-width:600px"><thead><tr><th>Date</th><th>Category</th><th>Note</th><th class="num">Amount</th><th></th></tr></thead><tbody>${expRows}</tbody></table>` : '<p class="pf-muted">Is mahine koi kharcha add nahi hua.</p>'}</div>
      </div>

      <details class="pf-panel" ${sum.missingItems ? "open" : ""}>
        <summary>Product cost prices (maal ki kharid keemat)</summary>
        <p class="pf-muted">Ye sirf admin ko dikhta hai, customers ko nahi.</p>
        <div class="pf-wrap"><table class="pf-table" style="min-width:560px"><thead><tr><th>Product</th><th class="num">Selling price</th><th>Cost price (₹ per piece)</th><th></th></tr></thead><tbody>${costRows}</tbody></table></div>
      </details>

      <details class="pf-panel">
        <summary>Settings</summary>
        <form id="pfSettingsForm" class="pf-form" style="margin-top:12px">
          <label>Average shipping per order (₹)<input id="pfSetShip" type="number" min="0" step="0.01" class="pf-inp" value="${c.defaultShipping}"></label>
          <label>Packaging per order (₹)<input id="pfSetPack" type="number" min="0" step="0.01" class="pf-inp" value="${c.packaging}"></label>
          <label>Payment gateway fee (%)<input id="pfSetFee" type="number" min="0" max="10" step="0.01" class="pf-inp" value="${c.feePct}"></label>
          <label>Default GST rate (%) (jin products par set nahi)<input id="pfSetGst" type="number" min="0" max="40" step="0.01" class="pf-inp" value="${c.gstRate}"></label>
          <label>Sales me se GST alag karein?
            <select id="pfSetEx" class="pf-inp"><option value="yes" ${c.exGst ? "selected" : ""}>Haan (prices GST-inclusive)</option><option value="no" ${c.exGst ? "" : "selected"}>Nahi</option></select>
          </label>
          <label>Cancel order ki gateway fee kharcha maane?
            <select id="pfSetCxl" class="pf-inp"><option value="yes" ${c.feeOnCancelled ? "selected" : ""}>Haan</option><option value="no" ${c.feeOnCancelled ? "" : "selected"}>Nahi</option></select>
          </label>
          <div class="pf-inline"><button class="pf-btn" type="submit">Save settings</button></div>
        </form>
        <p class="pf-muted">Gateway fee ka sahi % Cashfree dashboard / invoice se dekh kar daalein. GST products ka rate "GST Management → Product Tax Mapping" se aata hai.</p>
      </details>
    `;
  }

  // ---------- Actions ----------
  async function onSubmit(e) {
    e.preventDefault();

    try {
      if (e.target.id === "pfExpenseForm") {
        const amount = r2(Number($("pfExpAmt").value));
        const date = $("pfExpDate").value;
        if (!date || !(amount > 0)) throw new Error("Date aur valid amount daalein.");

        const rec = {
          date, amount,
          category: $("pfExpCat").value,
          note: $("pfExpNote").value.trim().slice(0, 120),
          createdAt: serverTimestamp()
        };
        const ref = await addDoc(collection(db, "expenses"), rec);
        PF.expenses.push({ id: ref.id, ...rec });
        render();
        notify("Kharcha add ho gaya.");
      }

      if (e.target.id === "pfSettingsForm") {
        const data = {
          defaultShipping: Math.max(0, Number($("pfSetShip").value) || 0),
          packaging: Math.max(0, Number($("pfSetPack").value) || 0),
          feePct: Math.max(0, Number($("pfSetFee").value) || 0),
          gstRate: Math.max(0, Number($("pfSetGst").value) || 0),
          exGst: $("pfSetEx").value === "yes",
          feeOnCancelled: $("pfSetCxl").value === "yes",
          updatedAt: serverTimestamp()
        };
        await setDoc(doc(db, "profit_settings", "profile"), data, { merge: true });
        PF.settings = { ...(PF.settings || {}), ...data };
        render();
        notify("Settings save ho gayi.");
      }
    } catch (err) {
      notify(err.message, true);
    }
  }

  async function onClick(e) {
    const ship = e.target.closest("[data-save-ship]");
    const cost = e.target.closest("[data-save-cost]");
    const del = e.target.closest("[data-del-expense]");

    try {
      if (ship) {
        const id = ship.dataset.saveShip;
        const input = document.querySelector(`[data-ship-input="${CSS.escape(id)}"]`);
        const v = Number(input.value);
        if (!Number.isFinite(v) || v < 0) throw new Error("Valid shipping amount daalein.");

        ship.disabled = true;
        await setDoc(doc(db, "order_costs", id), { shippingCost: r2(v), updatedAt: serverTimestamp() }, { merge: true });
        PF.orderCosts[id] = { ...(PF.orderCosts[id] || {}), shippingCost: r2(v) };
        render();
        notify("Shipping cost save ho gayi.");
      }

      if (cost) {
        const id = cost.dataset.saveCost;
        const input = document.querySelector(`[data-cost-input="${CSS.escape(id)}"]`);
        const v = Number(input.value);
        if (input.value === "" || !Number.isFinite(v) || v < 0) throw new Error("Valid cost price daalein.");

        cost.disabled = true;
        await setDoc(doc(db, "product_costs", id), { costPrice: r2(v), updatedAt: serverTimestamp() }, { merge: true });
        PF.costs[id] = r2(v);
        render();
        notify("Cost price save ho gayi.");
      }

      if (del) {
        if (!confirm("Is kharche ko delete karna hai?")) return;
        del.disabled = true;
        await deleteDoc(doc(db, "expenses", del.dataset.delExpense));
        PF.expenses = PF.expenses.filter((x) => x.id !== del.dataset.delExpense);
        render();
        notify("Kharcha delete ho gaya.");
      }
    } catch (err) {
      notify(err.message, true);
      if (ship) ship.disabled = false;
      if (cost) cost.disabled = false;
    }
  }

  function exportCsv() {
    if (!lastSum) { notify("Pehle data load hone dein.", true); return; }
    const month = currentMonth();

    const rows = [
      ["Month", month],
      ["Orders (paid, active)", lastSum.orders],
      ["Gross sales", lastSum.gross],
      ["GST included", lastSum.gst],
      ["Revenue (ex-GST)", lastSum.revenue],
      ["Product cost", lastSum.cogs],
      ["Shipping", lastSum.shipping],
      ["Packaging", lastSum.packaging],
      ["Gateway fee", r2(lastSum.fee + lastSum.lostFee)],
      ["Other expenses", lastSum.otherExpenses],
      ["Net profit", lastSum.net],
      ["Margin % (on revenue)", lastSum.margin],
      [],
      ["Order", "Date", "Status", "Sales", "GST", "Revenue", "Cost", "Shipping", "Packaging", "Gateway fee", "Profit"]
    ];

    lastRows.forEach((r) => {
      const d = toDate(r.o.createdAt);
      rows.push([
        r.o.orderId || r.o.firebaseId, d ? d.toLocaleDateString("en-IN") : "",
        r.cancelled ? "CANCELLED" : "ACTIVE", r.gross, r.gst, r.revenue, r.cogs,
        r.shipping, r.packaging, r.fee, r.profit
      ]);
    });

    rows.push([], ["Expense date", "Category", "Note", "Amount"]);
    lastExpenses.forEach((x) => rows.push([x.date, x.category, x.note || "", x.amount]));

    const csv = rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
    const blob = new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `AYONIZA_Profit_${month}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  onAuthStateChanged(auth, (user) => {
    if (!user || !ADMIN_UIDS.includes(user.uid)) return;
    try { injectModule(); } catch (err) { console.error("Profit module load failed:", err); }
  });
})();
