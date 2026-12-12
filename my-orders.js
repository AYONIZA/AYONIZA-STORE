import {
    getApps,
    initializeApp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";

import {
    getAuth,
    onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";

import {
    getFirestore,
    collection,
    query,
    where,
    getDocs
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

import {
    firebaseConfig
} from "./firebase-config.js";


// =====================================================
// FIREBASE
// =====================================================

const firebaseApp =
    getApps().length > 0
        ? getApps()[0]
        : initializeApp(firebaseConfig);

const auth = getAuth(firebaseApp);
const db = getFirestore(firebaseApp);

const WORKER_URL = "https://ayoniza-payment.ayoniza-support.workers.dev";


// =====================================================
// DOM
// =====================================================

const loading = document.getElementById("loading");
const loginMessage = document.getElementById("loginMessage");
const emptyMessage = document.getElementById("emptyMessage");
const errorMessage = document.getElementById("errorMessage");
const errorText = document.getElementById("errorText");
const ordersList = document.getElementById("ordersList");

const ordersById = new Map();
let cancelTarget = null;
let cancelDone = false;


// =====================================================
// STATUS LABELS
// =====================================================

const STATUS_LABELS = {
    NEW: "Order Placed",
    PLACED: "Order Placed",
    ACCEPTED: "Order Confirmed",
    READY_TO_PACK: "Ready to Pack",
    PACKED: "Packed",
    READY_TO_SHIP: "Ready to Ship",
    SHIPMENT_CREATED: "Shipment Created",
    PICKED_UP: "Picked Up",
    SHIPPED: "Shipped",
    IN_TRANSIT: "In Transit",
    DELIVERED: "Delivered",
    CANCELLED: "Cancelled"
};

const CANCEL_REASONS = [
    "Ordered by mistake",
    "Want to change the product",
    "Want to change the delivery address",
    "Found a better price elsewhere",
    "Other"
];

// Shipment banne se pehle ke statuses
const CANCELLABLE_STATUSES = ["", "NEW", "PLACED", "PACKED", "ACCEPTED"];


// =====================================================
// HELPERS
// =====================================================

function formatPrice(amount) {
    return "₹" + Number(amount || 0).toLocaleString("en-IN");
}

function formatDate(timestamp) {
    if (!timestamp) return "Date unavailable";

    try {
        return timestamp.toDate().toLocaleString("en-IN", {
            day: "2-digit",
            month: "short",
            year: "numeric",
            hour: "2-digit",
            minute: "2-digit"
        });
    } catch {
        return "Date unavailable";
    }
}

function escapeHTML(value) {
    const div = document.createElement("div");
    div.textContent = value == null ? "" : String(value);
    return div.innerHTML;
}

function canCancel(order) {
    const status = String(order.orderStatus || "").toUpperCase();
    const hasShipment = !!(order.awb || order.trackingNumber || order.fshipOrderId);
    return !hasShipment && CANCELLABLE_STATUSES.includes(status);
}

function isPaidOrder(order) {
    return ["PAID", "SUCCESS", "VERIFIED"].includes(
        String(order.paymentStatus || "").toUpperCase()
    );
}


// =====================================================
// EXTRA STYLES + CANCEL MODAL
// =====================================================

document.head.insertAdjacentHTML("beforeend", `<style>
.btn-cancel{background:#fff;color:#b42318;border:1px solid #b42318}
.btn-cancel:hover{background:#fff1f0}
.btn:disabled{opacity:.6;cursor:not-allowed}
.cx-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.55);display:none;align-items:center;justify-content:center;padding:20px;z-index:2000}
.cx-backdrop.show{display:flex}
.cx-modal{width:min(460px,100%);background:#fff;border-radius:14px;padding:22px;box-shadow:0 15px 40px rgba(0,0,0,.25)}
.cx-modal h2{margin:0 0 6px;color:#2D0B18;font-family:'Cormorant Garamond',Georgia,serif}
.cx-modal p{margin:6px 0;color:#555;font-size:14px;line-height:1.5}
.cx-modal label{display:block;margin-top:14px;font-weight:600;font-size:14px}
.cx-modal select,.cx-modal textarea{width:100%;margin-top:7px;padding:11px;border:1px solid #ccc;border-radius:8px;font:inherit;background:#fff}
.cx-modal textarea{min-height:70px;resize:vertical}
.cx-note{margin-top:12px;padding:10px 12px;border-radius:8px;background:#f8f3f5;border:1px solid #eadde2;font-size:13px;line-height:1.5}
.cx-msg{margin-top:12px;padding:10px 12px;border-radius:8px;font-size:14px;font-weight:600}
.cx-msg.err{background:#fff1f0;color:#9f1c14}
.cx-msg.ok{background:#e6f7eb;color:#1c6b2b}
.cx-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:18px;flex-wrap:wrap}
.cx-actions button{border:0;padding:10px 16px;border-radius:8px;cursor:pointer;font-size:14px;font-weight:600}
.cx-back{background:#eee;color:#222}
.cx-confirm{background:#b42318;color:#fff}
.cx-actions button:disabled{opacity:.6;cursor:not-allowed}
</style>`);

document.body.insertAdjacentHTML("beforeend", `
<div class="cx-backdrop" id="cxBackdrop" role="dialog" aria-modal="true" aria-labelledby="cxTitle">
  <div class="cx-modal">
    <h2 id="cxTitle">Cancel Order</h2>
    <p id="cxOrderLabel"></p>
    <div class="cx-note" id="cxNote"></div>
    <div id="cxForm">
      <label for="cxReason">Reason for cancellation
        <select id="cxReason">${CANCEL_REASONS.map((r) => `<option>${escapeHTML(r)}</option>`).join("")}</select>
      </label>
      <label for="cxExtra">Additional note (optional)
        <textarea id="cxExtra" maxlength="150" placeholder="Anything you'd like us to know"></textarea>
      </label>
    </div>
    <div class="cx-msg" id="cxMsg" hidden></div>
    <div class="cx-actions">
      <button type="button" class="cx-back" id="cxBackBtn">Keep Order</button>
      <button type="button" class="cx-confirm" id="cxConfirmBtn">Cancel Order</button>
    </div>
  </div>
</div>`);

const cxBackdrop = document.getElementById("cxBackdrop");
const cxMsg = document.getElementById("cxMsg");
const cxConfirmBtn = document.getElementById("cxConfirmBtn");
const cxBackBtn = document.getElementById("cxBackBtn");
const cxForm = document.getElementById("cxForm");

function showCxMessage(text, ok = false) {
    cxMsg.textContent = text;
    cxMsg.className = "cx-msg " + (ok ? "ok" : "err");
    cxMsg.hidden = false;
}

function openCancelModal(order) {
    cancelTarget = order;
    cancelDone = false;

    document.getElementById("cxOrderLabel").textContent =
        "Order: " + (order.orderId || order.firestoreDocId);

    document.getElementById("cxNote").textContent = isPaidOrder(order)
        ? `You paid ${formatPrice(order.total)}. If you cancel, the full amount will be refunded to your original payment method in 5-7 working days.`
        : "This order can be cancelled before it is shipped.";

    document.getElementById("cxReason").value = CANCEL_REASONS[0];
    document.getElementById("cxExtra").value = "";

    cxMsg.hidden = true;
    cxForm.hidden = false;
    cxConfirmBtn.hidden = false;
    cxConfirmBtn.disabled = false;
    cxConfirmBtn.textContent = "Cancel Order";
    cxBackBtn.textContent = "Keep Order";
    cxBackBtn.disabled = false;

    cxBackdrop.classList.add("show");
}

function closeCancelModal() {
    cxBackdrop.classList.remove("show");
    cancelTarget = null;

    if (cancelDone) {
        cancelDone = false;
        const user = auth.currentUser;
        if (user) loadOrders(user);
    }
}

cxBackBtn.addEventListener("click", closeCancelModal);

cxBackdrop.addEventListener("click", (e) => {
    if (e.target === cxBackdrop && !cxConfirmBtn.disabled) closeCancelModal();
});

cxConfirmBtn.addEventListener("click", async () => {
    const order = cancelTarget;
    const user = auth.currentUser;

    if (!order) return;

    if (!user) {
        showCxMessage("Please login again to cancel your order.");
        return;
    }

    const base = document.getElementById("cxReason").value;
    const extra = document.getElementById("cxExtra").value.trim();
    const reason = extra ? `${base} - ${extra}` : base;

    cxConfirmBtn.disabled = true;
    cxBackBtn.disabled = true;
    cxConfirmBtn.textContent = "Cancelling...";
    cxMsg.hidden = true;

    try {
        const token = await user.getIdToken();

        const res = await fetch(WORKER_URL + "/customer/cancel-order", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: "Bearer " + token
            },
            body: JSON.stringify({
                orderId: order.firestoreDocId,
                reason
            })
        });

        const data = await res.json().catch(() => ({}));

        if (!res.ok || !data.success) {
            throw new Error(data.message || "Order could not be cancelled. Please try again.");
        }

        cancelDone = true;
        cxForm.hidden = true;
        cxConfirmBtn.hidden = true;
        cxBackBtn.disabled = false;
        cxBackBtn.textContent = "Done";
        showCxMessage(data.message || "Your order has been cancelled.", true);
    } catch (error) {
        console.error("Cancel order error:", error);
        showCxMessage(error.message || "Order could not be cancelled. Please try again.");
        cxConfirmBtn.disabled = false;
        cxBackBtn.disabled = false;
        cxConfirmBtn.textContent = "Cancel Order";
    }
});


// =====================================================
// RENDER ITEMS
// =====================================================

function renderItems(items) {
    if (!Array.isArray(items) || items.length === 0) {
        return `<div class="item-meta">No product information available.</div>`;
    }

    return items.map((item) => {
        const quantity = Number(item.quantity || 1);
        const price = Number(item.price || 0);
        const lineTotal = Number(item.lineTotal || (price * quantity));

        return `
            <div class="item">
                <img src="${escapeHTML(item.image || "")}" alt="${escapeHTML(item.productName || "Product")}">
                <div class="item-info">
                    <div class="item-name">${escapeHTML(item.productName || "Product")}</div>
                    <div class="item-meta">
                        Qty: ${quantity} &nbsp; | &nbsp; Price: ${formatPrice(price)}
                        <br>
                        Item Total: ${formatPrice(lineTotal)}
                    </div>
                </div>
            </div>`;
    }).join("");
}


// =====================================================
// CANCELLED ORDER BLOCK
// =====================================================

function renderCancelledBlock(order) {
    let refundLine = "";

    if (isPaidOrder(order)) {
        const st = String(order.refundStatus || "PENDING").toUpperCase();

        if (st === "REFUNDED") {
            refundLine = `<br>Refund: <strong>Completed</strong>. The amount has been sent to your original payment method.`;
        } else {
            refundLine = `<br>Refund: <strong>In progress</strong>. It usually reflects in 5-7 working days.`;
        }
    }

    return `
        <div class="message" style="margin-top:18px;color:#9f1c14;background:#fff1f0;">
            <strong>Order Cancelled</strong>
            <br><br>
            Reason: ${escapeHTML(order.cancelReason || "Not provided")}
            ${refundLine}
        </div>`;
}


// =====================================================
// RENDER ONE ORDER
// =====================================================

function renderOrder(order, firestoreDocId) {
    const status = order.orderStatus || "NEW";
    const statusLabel = STATUS_LABELS[status] || status;

    let trackButton = "";

    /*
     * New orders use AYNZ orderId as Firestore document ID.
     * Old test orders may still have random Firestore document IDs.
     */

    if (status === "CANCELLED") {
        trackButton = "";
    } else if (order.trackingUrl) {
        trackButton = `
            <a class="btn btn-primary" href="${escapeHTML(order.trackingUrl)}">Track Order</a>`;
    } else if (order.orderId === firestoreDocId) {
        trackButton = `
            <a class="btn btn-primary" href="track-order.html?orderId=${encodeURIComponent(order.orderId)}">Track Order</a>`;
    } else {
        trackButton = `
            <span class="unavailable">Tracking link will be available after order confirmation.</span>`;
    }

    const cancelButton = canCancel(order)
        ? `<button type="button" class="btn btn-cancel" data-action="cancel" data-id="${escapeHTML(firestoreDocId)}">Cancel Order</button>`
        : "";

    const card = document.createElement("article");
    card.className = "order-card";

    card.innerHTML = `
        <div class="order-head">
            <div>
                <div class="order-id">${escapeHTML(order.orderId || firestoreDocId)}</div>
                <div class="order-date">${formatDate(order.createdAt)}</div>
            </div>
            <div class="status-badge">${escapeHTML(statusLabel)}</div>
        </div>

        <div class="order-body">
            <div class="items">${renderItems(order.items)}</div>

            <div class="order-footer">
                <div>
                    <div class="amount">${formatPrice(order.total)}</div>
                    <div class="payment">
                        Payment: <strong>${escapeHTML(order.paymentStatus || "Unknown")}</strong>
                    </div>
                </div>

                <div class="actions">
                    ${trackButton}
                    ${cancelButton}
                </div>
            </div>

            ${status === "CANCELLED" ? renderCancelledBlock(order) : ""}
        </div>`;

    return card;
}


// =====================================================
// LOAD CUSTOMER ORDERS
// =====================================================

async function loadOrders(user) {
    loading.hidden = false;
    loginMessage.hidden = true;
    emptyMessage.hidden = true;
    errorMessage.hidden = true;
    ordersList.hidden = true;
    ordersList.innerHTML = "";
    ordersById.clear();

    try {
        /*
         * IMPORTANT: filter by userId so the customer
         * receives ONLY their own orders.
         */

        const ordersQuery = query(
            collection(db, "orders"),
            where("userId", "==", user.uid)
        );

        const snapshot = await getDocs(ordersQuery);

        const orders = snapshot.docs.map((item) => ({
            firestoreDocId: item.id,
            ...item.data()
        }));

        // Latest first (JavaScript me sort, taaki Firestore index na lage)
        orders.sort((a, b) => {
            const aTime = a.createdAt?.toMillis?.() || 0;
            const bTime = b.createdAt?.toMillis?.() || 0;
            return bTime - aTime;
        });

        loading.hidden = true;

        if (orders.length === 0) {
            emptyMessage.hidden = false;
            return;
        }

        orders.forEach((order) => {
            ordersById.set(order.firestoreDocId, order);
            ordersList.appendChild(renderOrder(order, order.firestoreDocId));
        });

        ordersList.hidden = false;
    } catch (error) {
        console.error("My orders error:", error);

        loading.hidden = true;
        errorMessage.hidden = false;
        errorText.textContent = error.message || "Unable to load your orders.";
    }
}

ordersList.addEventListener("click", (e) => {
    const btn = e.target.closest('[data-action="cancel"]');
    if (!btn) return;

    const order = ordersById.get(btn.dataset.id);
    if (order) openCancelModal(order);
});


// =====================================================
// AUTH
// =====================================================

onAuthStateChanged(auth, (user) => {
    if (!user) {
        loading.hidden = true;
        ordersList.hidden = true;
        emptyMessage.hidden = true;
        errorMessage.hidden = true;
        loginMessage.hidden = false;
        return;
    }

    loadOrders(user);
});
