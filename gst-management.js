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

import { getApps, initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore, collection, getDocs, getDoc, doc, setDoc, addDoc, updateDoc,
  runTransaction, serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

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