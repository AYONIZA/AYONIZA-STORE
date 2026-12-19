import { getApps, initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { firebaseConfig } from "./firebase-config.js";

// =====================================================
// FIREBASE
// =====================================================

const app = getApps()[0] || initializeApp(firebaseConfig);
const auth = getAuth(app);

let fsPromise;

const fs = () =>
  (fsPromise ||= import(
    "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js"
  ).then((m) => ({
    m,
    db: m.getFirestore(app)
  })));

let currentUser = null;

const authReady = new Promise((resolve) =>
  onAuthStateChanged(auth, (u) => {
    currentUser = u;
    resolve(u);
  })
);

async function getUser() {
  await Promise.race([
    authReady,
    new Promise((r) => setTimeout(r, 4000))
  ]);

  return currentUser || auth.currentUser;
}

async function requireUser(message) {
  const u = await getUser();

  if (!u) {
    alert(message);
    window.location.href = "login.html";
  }

  return u;
}

// =====================================================
// APP
// =====================================================

function initApp() {

  const $ = (id) => document.getElementById(id);

  const isCategoryPage =
    document.body.classList.contains("category-page");

  const LABELS = {
    all: "All Jewellery",
    earrings: "Earrings",
    bracelets: "Bracelets",
    sets: "Jewellery Sets",
    kamarbandh: "Kamarbandh",
    necklaces: "Necklaces",
    hathphool: "Hathphool",
    "hair-accessories": "Hair Accessories",
    anklets: "Anklets",
    rings: "Rings"
  };

  const CART_KEY = "ayonizaCart";
  const BUY_NOW_KEY = "ayonizaBuyNow";
  const OPEN_CART_FLAG = "ayonizaOpenCart";
  const CUSTOMER_INFO_KEY = "ayonizaCustomerInfo";
  const PENDING_PAYMENT_KEY = "ayonizaPendingPayment";
  const PRODUCTS_KEY = "ayonizaProductsV1";
  const PRODUCTS_TIME_KEY = "ayonizaProductsV1Time";
  const PRODUCTS_TTL = 10 * 60 * 1000; // 10 minute

  // ===================================================
  // RAZORPAY CLOUDFLARE WORKER
  // ===================================================

  const RAZORPAY_WORKER_URL =
    "https://ayoniza-payment.ayoniza-support.workers.dev";

  const rupees = (n) =>
    "₹" + Number(n || 0).toLocaleString("en-IN");

  const plural = (n) =>
    `${n} piece${n === 1 ? "" : "s"}`;

  const idle = (fn) =>
    ("requestIdleCallback" in window
      ? requestIdleCallback(fn)
      : setTimeout(fn, 1500));

  const esc = (v) =>
    String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");

  // ===================================================
  // RAZORPAY CHECKOUT LOADER
  // ===================================================

  function loadRazorpayCheckout() {

    if (window.Razorpay) {
      return Promise.resolve(true);
    }

    return new Promise((resolve) => {

      const existing = document.querySelector(
        'script[src="https://checkout.razorpay.com/v1/checkout.js"]'
      );

      if (existing) {

        existing.addEventListener(
          "load",
          () => resolve(true),
          { once: true }
        );

        existing.addEventListener(
          "error",
          () => resolve(false),
          { once: true }
        );

        return;
      }

      const script =
        document.createElement("script");

      script.src =
        "https://checkout.razorpay.com/v1/checkout.js";

      script.async = true;

      script.onload = () => resolve(true);

      script.onerror = () => resolve(false);

      document.head.appendChild(script);
    });
  }

  // ===================================================
  // CARD DECORATION
  // ===================================================

  function decorate(card) {

    const discount =
      Number(card.dataset.discount || 0);

    const priceEl =
      card.querySelector(".product-price");

    const imageEl =
      card.querySelector(".product-image");

    if (
      discount &&
      priceEl &&
      imageEl &&
      !priceEl.closest(".price-group")
    ) {

      const price =
        Number(
          priceEl.dataset.price ||
          priceEl.textContent.replace(/[^\d.]/g, "")
        );

      if (price) {

        const badge =
          document.createElement("span");

        badge.className =
          "discount-badge";

        badge.textContent =
          `${discount}% OFF`;

        imageEl.appendChild(badge);

        const group =
          document.createElement("span");

        group.className =
          "price-group";

        const original =
          document.createElement("span");

        original.className =
          "price-original";

        original.textContent =
          rupees(
            Math.round(
              price / (1 - discount / 100)
            )
          );

        priceEl.replaceWith(group);

        group.append(
          original,
          priceEl
        );
      }
    }

    const stock =
      card.dataset.stock === undefined
        ? NaN
        : Number(card.dataset.stock);

    const info =
      card.querySelector(".product-info");

    if (
      Number.isFinite(stock) &&
      stock <= 5 &&
      info
    ) {

      const badge =
        document.createElement("div");

      badge.className =
        "low-stock-badge";

      if (stock <= 0) {

        badge.classList.add(
          "out-of-stock"
        );

        badge.textContent =
          "Out of Stock";

        card.classList.add(
          "out-of-stock"
        );

        card
          .querySelectorAll(
            ".add-cart-btn, .buy-now-btn"
          )
          .forEach(
            (b) => (b.disabled = true)
          );

      } else {

        badge.textContent =
          stock === 1
            ? "Only 1 piece remaining"
            : `Only ${stock} pieces remaining`;
      }

      const desc =
        info.querySelector(
          ".product-description"
        );

      desc
        ? desc.insertAdjacentElement(
            "afterend",
            badge
          )
        : info.prepend(badge);
    }
  }

  // ===================================================
  // STOCK
  // ===================================================

  const stockCache =
    new Map();

  async function getStock(
    id,
    fresh = false
  ) {

    id = String(id || "");

    if (!id) return null;

    if (
      !fresh &&
      stockCache.has(id)
    ) {
      return stockCache.get(id);
    }

    try {

      const { m, db } =
        await fs();

      const snap =
        await m.getDoc(
          m.doc(
            db,
            "products",
            id
          )
        );

      const n =
        snap.exists()
          ? Number(
              snap.data()?.stock
            )
          : NaN;

      if (Number.isFinite(n)) {

        stockCache.set(
          id,
          n
        );

        return n;
      }

    } catch (error) {

      console.error(
        "Stock read error:",
        error
      );
    }

    return stockCache.has(id)
      ? stockCache.get(id)
      : null;
  }

  async function validateStock(items) {

    const stocks =
      await Promise.all(
        items.map(
          (i) =>
            getStock(
              i.id,
              true
            )
        )
      );

    for (
      let k = 0;
      k < items.length;
      k++
    ) {

      const s =
        stocks[k];

      if (!Number.isFinite(s))
        continue;

      if (s <= 0) {

        return {
          ok: false,
          message:
            `${items[k].name} is out of stock.`
        };
      }

      if (
        items[k].qty > s
      ) {

        return {
          ok: false,
          message:
            `Only ${plural(s)} of ${items[k].name} available.`
        };
      }
    }

    return {
      ok: true
    };
  }

  // ===================================================
  // CART
  // ===================================================

  function loadCart() {

    try {

      const data =
        JSON.parse(
          localStorage.getItem(
            CART_KEY
          ) || "[]"
        );

      if (!Array.isArray(data))
        return [];

      return data
        .filter(
          (i) =>
            i?.id &&
            i?.name &&
            Number(i.price) >= 0 &&
            Number(i.qty) > 0
        )
        .map(
          (i) => ({
            id: String(i.id),
            name: String(i.name),
            price: Number(i.price),
            image: String(
              i.image || ""
            ),
            qty: Math.floor(
              Number(i.qty)
            )
          })
        );

    } catch {

      return [];
    }
  }

  let cart =
    loadCart();

  const cartCountEl =
    $("cartCount");

  const cartItemsEl =
    $("cartItems");

  const cartEmptyEl =
    $("cartEmpty");

  const cartTotalEl =
    $("cartTotal");

  const cartDrawer =
    $("cartDrawer");

  const cartOverlay =
    $("cartOverlay");

  const checkoutBtn =
    $("checkoutBtn");

  function openCart() {

    cartDrawer?.classList.add(
      "open"
    );

    cartOverlay?.classList.add(
      "active"
    );

    cartDrawer?.setAttribute(
      "aria-hidden",
      "false"
    );
  }

  function closeCart() {

    cartDrawer?.classList.remove(
      "open"
    );

    cartOverlay?.classList.remove(
      "active"
    );

    cartDrawer?.setAttribute(
      "aria-hidden",
      "true"
    );
  }

  function renderCart() {

    try {

      localStorage.setItem(
        CART_KEY,
        JSON.stringify(cart)
      );

    } catch {}

    if (cartCountEl) {

      cartCountEl.textContent =
        cart.reduce(
          (s, i) =>
            s + i.qty,
          0
        );
    }

    if (cartTotalEl) {

      cartTotalEl.textContent =
        rupees(
          cart.reduce(
            (s, i) =>
              s +
              i.qty *
                i.price,
            0
          )
        );
    }

    if (checkoutBtn) {

      checkoutBtn.disabled =
        !cart.length;
    }

    if (!cartItemsEl)
      return;

    cartItemsEl
      .querySelectorAll(
        ".cart-item"
      )
      .forEach(
        (el) =>
          el.remove()
      );

    if (cartEmptyEl) {

      cartEmptyEl.hidden =
        cart.length > 0;
    }

    const frag =
      document.createDocumentFragment();

    cart.forEach(
      (item) => {

        const row =
          document.createElement(
            "div"
          );

        row.className =
          "cart-item";

        row.innerHTML = `
          <img src="${esc(item.image)}" alt="${esc(item.name)}">

          <div>

            <p class="cart-item-name">
              ${esc(item.name)}
            </p>

            <p class="cart-item-price">
              ${rupees(item.price)}
            </p>

            <div class="cart-item-qty">

              <button
                class="qty-btn"
                data-action="decrease"
                data-id="${esc(item.id)}"
              >
                −
              </button>

              <span>
                ${item.qty}
              </span>

              <button
                class="qty-btn"
                data-action="increase"
                data-id="${esc(item.id)}"
              >
                +
              </button>

            </div>

          </div>

          <button
            class="remove-item"
            data-action="remove"
            data-id="${esc(item.id)}"
          >
            Remove
          </button>
        `;

        frag.appendChild(
          row
        );
      }
    );

    cartItemsEl.appendChild(
      frag
    );
  }

  function removeItem(id) {

    cart =
      cart.filter(
        (i) =>
          i.id !== id
      );

    renderCart();
  }

  async function changeQty(
    id,
    delta
  ) {

    const item =
      cart.find(
        (i) =>
          i.id === id
      );

    if (!item)
      return;

    if (delta > 0) {

      const stock =
        await getStock(id);

      if (Number.isFinite(stock)) {

        if (stock <= 0) {

          alert(
            `${item.name} is out of stock.`
          );

          return removeItem(
            id
          );
        }

        if (
          item.qty >= stock
        ) {

          return alert(
            `Only ${plural(stock)} available.`
          );
        }
      }
    }

    item.qty +=
      delta;

    item.qty <= 0
      ? removeItem(id)
      : renderCart();
  }

  function addToCart({
    id,
    name,
    price,
    image
  }) {

    const existing =
      cart.find(
        (i) =>
          i.id === String(id)
      );

    existing
      ? existing.qty++
      : cart.push({
          id: String(id),
          name: String(
            name || ""
          ),
          price:
            Number(price) || 0,
          image: String(
            image || ""
          ),
          qty: 1
        });

    renderCart();

    openCart();
  }

  cartItemsEl?.addEventListener(
    "click",
    (e) => {

      const b =
        e.target.closest(
          "button[data-action]"
        );

      if (!b)
        return;

      const {
        action,
        id
      } = b.dataset;

      if (
        action ===
        "increase"
      ) {

        changeQty(
          id,
          1
        );

      } else if (
        action ===
        "decrease"
      ) {

        changeQty(
          id,
          -1
        );

      } else if (
        action ===
        "remove"
      ) {

        removeItem(id);
      }
    }
  );

  $("openCartBtn")?.addEventListener(
    "click",
    openCart
  );

  $("closeCartBtn")?.addEventListener(
    "click",
    closeCart
  );

  $("continueShoppingBtn")?.addEventListener(
    "click",
    closeCart
  );

  cartOverlay?.addEventListener(
    "click",
    closeCart
  );

  const syncCart = () => {

    cart =
      loadCart();

    renderCart();
  };

  window.addEventListener(
    "storage",
    (e) => {

      if (
        e.key ===
        CART_KEY
      ) {

        syncCart();
      }
    }
  );

  window.addEventListener(
    "pageshow",
    (e) => {

      if (e.persisted)
        syncCart();
    }
  );

  // ===================================================
  // CHECKOUT
  // ===================================================

  const checkoutOverlay =
    $("checkoutOverlay");

  const checkoutModal =
    $("checkoutModal");

  const checkoutBack =
    $("checkoutBack");

  const checkoutTitle =
    $("checkoutTitle");

  const checkoutForm =
    $("checkoutForm");

  const confirmStep =
    $("checkoutConfirmStep");

  const paymentStep =
    $("checkoutPaymentStep");

  const saveInfoCheckbox =
    $("saveInfo");

  const placeOrderBtn =
    $("placeOrderBtn");

  const stepItems =
    document.querySelectorAll(
      "#checkoutSteps .step-item"
    );

  const STEP_TITLES = {
    1: "Address",
    2: "Confirm Details",
    3: "Payment"
  };

  const FIELDS = {
    custName: "name",
    custMobile: "mobile",
    custAddress: "address",
    custLandmark: "landmark",
    custCity: "city",
    custState: "state",
    custPin: "pin",
    custCountry: "country"
  };

  let checkoutItems = [];

  let checkoutSource =
    "cart";

  let currentStep =
    1;

  function fillForm(
    data,
    onlyEmpty
  ) {

    if (
      !checkoutForm ||
      !data
    )
      return;

    for (
      const [
        field,
        key
      ] of Object.entries(
        FIELDS
      )
    ) {

      const el =
        checkoutForm[field];

      if (
        el &&
        data[key] &&
        !(
          onlyEmpty &&
          el.value &&
          field !==
            "custCountry"
        )
      ) {

        el.value =
          data[key];
      }
    }

    if (
      saveInfoCheckbox
    ) {

      saveInfoCheckbox.checked =
        true;
    }
  }

  function loadSavedInfo() {

    try {

      return JSON.parse(
        localStorage.getItem(
          CUSTOMER_INFO_KEY
        ) || "null"
      );

    } catch {

      return null;
    }
  }

  async function loadProfile(
    user
  ) {

    try {

      const {
        m,
        db
      } = await fs();

      const snap =
        await m.getDoc(
          m.doc(
            db,
            "users",
            user.uid
          )
        );

      if (
        !snap.exists()
      )
        return null;

      const d =
        snap.data();

      return {

        name:
          d.fullName ||
          user.displayName ||
          "",

        mobile:
          d.phone || "",

        address:
          d.address || "",

        landmark:
          d.landmark || "",

        city:
          d.city || "",

        state:
          d.state || "",

        pin:
          d.pin ||
          d.pincode ||
          "",

        country:
          d.country ||
          "India"
      };

    } catch (error) {

      console.error(
        "Profile load error:",
        error
      );

      return null;
    }
  }

  // ===================================================
  // CHECKOUT HELPERS
  // ===================================================

  function getCheckoutData() {

    if (!checkoutForm)
      return null;

    return {

      name:
        checkoutForm.custName?.value.trim() || "",

      mobile:
        checkoutForm.custMobile?.value.trim() || "",

      address:
        checkoutForm.custAddress?.value.trim() || "",

      landmark:
        checkoutForm.custLandmark?.value.trim() || "",

      city:
        checkoutForm.custCity?.value.trim() || "",

      state:
        checkoutForm.custState?.value.trim() || "",

      pin:
        checkoutForm.custPin?.value.trim() || "",

      country:
        checkoutForm.custCountry?.value.trim() ||
        "India"
    };
  }


  function saveCustomerInfo(info) {

    try {

      localStorage.setItem(
        CUSTOMER_INFO_KEY,
        JSON.stringify(info)
      );

    } catch (error) {

      console.error(
        "Customer info save error:",
        error
      );
    }
  }


  function validateCustomerInfo(info) {

    if (!info.name) {

      return {
        ok: false,
        message: "Please enter your full name."
      };
    }

    if (!info.mobile) {

      return {
        ok: false,
        message: "Please enter your mobile number."
      };
    }

    const mobile =
      info.mobile.replace(/\D/g, "");

    if (
      mobile.length !== 10
    ) {

      return {
        ok: false,
        message:
          "Please enter a valid 10-digit mobile number."
      };
    }

    if (!info.address) {

      return {
        ok: false,
        message:
          "Please enter your complete address."
      };
    }

    if (!info.city) {

      return {
        ok: false,
        message:
          "Please enter your city."
      };
    }

    if (!info.state) {

      return {
        ok: false,
        message:
          "Please enter your state."
      };
    }

    if (!info.pin) {

      return {
        ok: false,
        message:
          "Please enter your PIN code."
      };
    }

    const pin =
      info.pin.replace(/\D/g, "");

    if (
      pin.length !== 6
    ) {

      return {
        ok: false,
        message:
          "Please enter a valid 6-digit PIN code."
      };
    }

    return {
      ok: true
    };
  }

    function generateOrderId() {
    const time = String(Date.now() % 1000000).padStart(6, "0");
    const rand = String(
      crypto.getRandomValues(new Uint32Array(1))[0] % 100000
    ).padStart(5, "0");
    return "AYNZ" + time + rand;
  }

  function getCheckoutTotal() {

    return checkoutItems.reduce(
      (sum, item) =>
        sum +
        (
          Number(item.price) || 0
        ) *
        (
          Number(item.qty) || 1
        ),
      0
    );
  }


  // FIX: ab Confirm step (confirmOrderSummary / confirmOrderTotal)
  // aur Payment step (orderSummary / orderTotal) dono me summary dikhti hai.
  function renderOrderSummary() {

    const summaries =
      [
        $("orderSummary"),
        $("confirmOrderSummary")
      ].filter(Boolean);

    const totals =
      [
        $("orderTotal"),
        $("confirmOrderTotal")
      ].filter(Boolean);

    if (!summaries.length)
      return;

    summaries.forEach(
      (summary) => {

        summary.innerHTML = "";

        checkoutItems.forEach(
          (item) => {

            const row =
              document.createElement(
                "div"
              );

            row.className =
              "order-summary-item";

            row.innerHTML = `
              <div style="
                display:flex;
                align-items:center;
                gap:12px;
                padding:10px 0;
                border-bottom:1px solid #eee;
              ">

                <img
                  src="${esc(item.image || "")}"
                  alt="${esc(item.name || "")}"
                  style="
                    width:55px;
                    height:55px;
                    object-fit:cover;
                    border-radius:8px;
                    border:1px solid #eee;
                  "
                >

                <div style="flex:1;">

                  <div style="
                    font-size:14px;
                    font-weight:600;
                  ">
                    ${esc(item.name)}
                  </div>

                  <div style="
                    font-size:13px;
                    color:#777;
                    margin-top:4px;
                  ">
                    Qty: ${Number(item.qty) || 1}
                  </div>

                </div>

                <strong>
                  ${rupees(
                    (
                      Number(item.price) || 0
                    ) *
                    (
                      Number(item.qty) || 1
                    )
                  )}
                </strong>

              </div>
            `;

            summary.appendChild(
              row
            );
          }
        );
      }
    );

    const total =
      getCheckoutTotal();

    totals.forEach(
      (el) => {

        el.textContent =
          rupees(total);
      }
    );
  }


  function updateCheckoutStep(
    step
  ) {

    currentStep =
      Number(step);

    if (
      checkoutForm
    ) {

      checkoutForm.hidden =
        currentStep !== 1;
    }

    if (
      confirmStep
    ) {

      confirmStep.hidden =
        currentStep !== 2;
    }

    if (
      paymentStep
    ) {

      paymentStep.hidden =
        currentStep !== 3;
    }

    // FIX: Back arrow step 1 par hidden, step 2/3 par visible
    if (
      checkoutBack
    ) {

      checkoutBack.hidden =
        currentStep === 1;
    }

    if (
      checkoutTitle
    ) {

      checkoutTitle.textContent =
        STEP_TITLES[
          currentStep
        ] ||
        "Checkout";
    }

    stepItems.forEach(
      (item) => {

        const itemStep =
          Number(
            item.dataset.step
          );

        item.classList.toggle(
          "active",
          itemStep === currentStep
        );

        item.classList.toggle(
          "completed",
          itemStep < currentStep
        );
      }
    );
  }


  function openCheckout(
    items,
    source = "cart"
  ) {

    checkoutItems =
      Array.isArray(items)
        ? items
        : [];

    checkoutSource =
      source;

    if (
      !checkoutItems.length
    ) {

      alert(
        "Your cart is empty."
      );

      return;
    }

    checkoutOverlay?.classList.add(
      "active"
    );

    checkoutModal?.classList.add(
      "open"
    );

    checkoutOverlay?.setAttribute(
      "aria-hidden",
      "false"
    );

    checkoutModal?.setAttribute(
      "aria-hidden",
      "false"
    );

    currentStep = 1;

    updateCheckoutStep(
      1
    );

    renderOrderSummary();

    const saved =
      loadSavedInfo();

    if (saved) {

      fillForm(
        saved,
        true
      );
    }

    getUser().then(
      async (user) => {

        if (!user)
          return;

        const profile =
          await loadProfile(
            user
          );

        if (profile) {

          fillForm(
            profile,
            true
          );
        }
      }
    );
  }


  function closeCheckout() {

    checkoutOverlay?.classList.remove(
      "active"
    );

    checkoutModal?.classList.remove(
      "open"
    );

    checkoutOverlay?.setAttribute(
      "aria-hidden",
      "true"
    );

    checkoutModal?.setAttribute(
      "aria-hidden",
      "true"
    );

    currentStep = 1;

    updateCheckoutStep(
      1
    );
  }


  // ===================================================
  // CHECKOUT OPEN BUTTON
  // ===================================================

  checkoutBtn?.addEventListener(
    "click",
    async () => {

      const user =
        await requireUser(
          "Please login or create an account before placing an order."
        );

      if (!user)
        return;

      if (!cart.length) {

        alert(
          "Your cart is empty."
        );

        return;
      }

      const stockResult =
        await validateStock(
          cart
        );

      if (!stockResult.ok) {

        alert(
          stockResult.message
        );

        return;
      }

      closeCart();

      openCheckout(
        cart.map(
          (item) => ({
            ...item
          })
        ),
        "cart"
      );
    }
  );


  // NOTE: Buy Now aur Add to Cart ka ek hi handler neeche
  // "PRODUCT BUTTONS" section me hai. Pehle yahan duplicate
  // handlers the, jisse ek click par item 2 baar add hota tha.


  // ===================================================
  // CHECKOUT FORM SUBMIT
  // ADDRESS → CONFIRM
  // ===================================================

  checkoutForm?.addEventListener(
    "submit",
    async (e) => {

      e.preventDefault();

      const user =
        await requireUser(
          "Please login before placing an order."
        );

      if (!user)
        return;

      const info =
        getCheckoutData();

      const validation =
        validateCustomerInfo(
          info
        );

      if (!validation.ok) {

        alert(
          validation.message
        );

        return;
      }

      const stockResult =
        await validateStock(
          checkoutItems
        );

      if (!stockResult.ok) {

        alert(
          stockResult.message
        );

        return;
      }

      // Sirf tab save hoga jab "Save this information" checked ho
      if (
        saveInfoCheckbox?.checked
      ) {

        saveCustomerInfo(
          info
        );
      }

      // Show confirmation
      renderOrderSummary();

      // FIX: HTML ke actual ids use kiye (confirmAddressLine, confirmPhoneLine)
      const confirmName =
        $("confirmName");

      const confirmAddressLine =
        $("confirmAddressLine");

      const confirmPhoneLine =
        $("confirmPhoneLine");

      if (confirmName)
        confirmName.textContent =
          info.name;

      if (confirmAddressLine)
        confirmAddressLine.textContent =
          [
            info.address,
            info.landmark,
            info.city,
            info.state,
            info.pin,
            info.country
          ]
            .filter(Boolean)
            .join(", ");

      if (confirmPhoneLine)
        confirmPhoneLine.textContent =
          info.mobile;

      updateCheckoutStep(
        2
      );
    }
  );


  // ===================================================
  // CONFIRM → PAYMENT
  // ===================================================

  // FIX: HTML me button ka id "confirmContinueBtn" hai
  // (pehle JS "#confirmOrderBtn" dhoondh raha tha, isliye button kaam nahi karta tha)
  document.addEventListener(
    "click",
    (e) => {

      const button =
        e.target.closest(
          "#confirmContinueBtn, #confirmOrderBtn"
        );

      if (!button)
        return;

      e.preventDefault();

      renderOrderSummary();

      updateCheckoutStep(
        3
      );
    }
  );


  // ===================================================
  // CONFIRM STEP: "Change" LINK
  // ===================================================

  $("changeAddressBtn")?.addEventListener(
    "click",
    () => {

      updateCheckoutStep(
        1
      );
    }
  );


  // ===================================================
  // BACK BUTTONS
  // ===================================================

  checkoutBack?.addEventListener(
    "click",
    () => {

      if (
        currentStep > 1
      ) {

        updateCheckoutStep(
          currentStep - 1
        );

      } else {

        closeCheckout();
      }
    }
  );


  document.addEventListener(
    "click",
    (e) => {

      const button =
        e.target.closest(
          "[data-checkout-back]"
        );

      if (!button)
        return;

      e.preventDefault();

      if (
        currentStep > 1
      ) {

        updateCheckoutStep(
          currentStep - 1
        );
      }
    }
  );


  // FIX: HTML me close button ka id "checkoutClose" hai
  $("checkoutClose")?.addEventListener(
    "click",
    closeCheckout
  );

  $("closeCheckoutBtn")?.addEventListener(
    "click",
    closeCheckout
  );


  checkoutOverlay?.addEventListener(
    "click",
    (e) => {

      if (
        e.target ===
        checkoutOverlay
      ) {

        closeCheckout();
      }
    }
  );


  // ===================================================
  // RAZORPAY PAYMENT
  // ===================================================

  async function startRazorpayPayment() {

    const user =
      await requireUser(
        "Please login before making payment."
      );

    if (!user)
      return;

    if (
      !checkoutItems.length
    ) {

      alert(
        "No products selected."
      );

      return;
    }

    const info =
      getCheckoutData();

    const validation =
      validateCustomerInfo(
        info
      );

    if (!validation.ok) {

      alert(
        validation.message
      );

      updateCheckoutStep(
        1
      );

      return;
    }

    const stockResult =
      await validateStock(
        checkoutItems
      );

    if (!stockResult.ok) {

      alert(
        stockResult.message
      );

      return;
    }

    const total =
      getCheckoutTotal();

    if (
      !Number.isFinite(total) ||
      total <= 0
    ) {

      alert(
        "Invalid order amount."
      );

      return;
    }

    // -----------------------------------------------
    // LOAD RAZORPAY CHECKOUT
    // -----------------------------------------------

    placeOrderBtn.disabled =
      true;

    placeOrderBtn.textContent =
      "Opening Payment...";

    const razorpayLoaded =
      await loadRazorpayCheckout();

    if (
      !razorpayLoaded ||
      !window.Razorpay
    ) {

      placeOrderBtn.disabled =
        false;

      placeOrderBtn.textContent =
        "Pay Now";

      alert(
        "Razorpay payment system could not be loaded. Please check your internet connection and try again."
      );

      return;
    }

    try {

      // ---------------------------------------------
      // CREATE RAZORPAY ORDER
      // ---------------------------------------------

      const createOrderResponse =
        await fetch(
          `${RAZORPAY_WORKER_URL}/create-order`,
          {

            method:
              "POST",

            headers: {
              "Content-Type":
                "application/json"
            },

            body:
              JSON.stringify({
                amount:
                  total
              })
          }
        );

      let orderData =
        {};

      try {

        orderData =
          await createOrderResponse.json();

      } catch {

        throw new Error(
          "Invalid response from payment server."
        );
      }

      if (
        !createOrderResponse.ok ||
        !orderData?.success ||
        !orderData?.order?.id ||
        !orderData?.keyId
      ) {

        throw new Error(
          orderData?.message ||
          "Unable to create Razorpay order."
        );
      }

      const razorpayOrderId =
        orderData.order.id;

      // ---------------------------------------------
      // PAYMENT DRAFT
      // ---------------------------------------------

      const paymentDraft = {

        customerUid:
          user.uid,

        customerName:
          info.name,

        email:
          user.email || "",

        phone:
          info.mobile,

        address:
          info.address,

        landmark:
          info.landmark || "",

        city:
          info.city,

        state:
          info.state,

        pincode:
          info.pin,

        country:
          info.country || "India",

        items:
          checkoutItems.map(
            (i) => ({

              productId:
                i.id,

              productName:
                i.name,

              price:
                Number(i.price) || 0,

              quantity:
                Number(i.qty) || 1,

              image:
                i.image || "",

              lineTotal:
                (
                  Number(i.price) || 0
                ) *
                (
                  Number(i.qty) || 1
                )

            })
          ),

        total:
          total,

        gstIncluded:
          true,

        paymentMethod:
          "RAZORPAY",

        paymentProvider:
          "RAZORPAY",

        paymentStatus:
          "PENDING",

        orderStatus:
          "PAYMENT_PENDING",

        checkoutSource:
          checkoutSource,

        razorpayOrderId:
          razorpayOrderId,

        createdAt:
          Date.now()
      };

      localStorage.setItem(
        PENDING_PAYMENT_KEY,
        JSON.stringify(
          paymentDraft
        )
      );

      // ---------------------------------------------
      // RAZORPAY CHECKOUT OPTIONS
      // ---------------------------------------------

      const options = {

        key:
          orderData.keyId,

        amount:
          orderData.order.amount,

        currency:
          orderData.order.currency ||
          "INR",

        name:
          "AYONIZA",

        description:
          "AYONIZA Jewellery Order",

        order_id:
          razorpayOrderId,

        // -------------------------------------------
        // UPI ENABLED
        // -------------------------------------------

        method: {

          upi: true,

          card: true,

          netbanking: true,

          wallet: true
        },

        prefill: {

          name:
            info.name,

          email:
            user.email || "",

          contact:
            info.mobile
        },

        notes: {

          customer_uid:
            user.uid,

          checkout_source:
            checkoutSource
        },

        theme: {

          color:
            "#111111"
        },

        // -------------------------------------------
        // PAYMENT SUCCESS
        // -------------------------------------------

        handler:
          async function (
            response
          ) {

            try {

              placeOrderBtn.disabled =
                true;

              placeOrderBtn.textContent =
                "Verifying Payment...";

              // -------------------------------------
              // VERIFY PAYMENT
              // -------------------------------------

              const verifyResponse =
                await fetch(
                  `${RAZORPAY_WORKER_URL}/verify-payment`,
                  {

                    method:
                      "POST",

                    headers: {

                      "Content-Type":
                        "application/json"
                    },

                    body:
                      JSON.stringify({

                        razorpay_order_id:
                          response.razorpay_order_id,

                        razorpay_payment_id:
                          response.razorpay_payment_id,

                        razorpay_signature:
                          response.razorpay_signature
                      })
                  }
                );

              let verifyData =
                {};

              try {

                verifyData =
                  await verifyResponse.json();

              } catch {

                throw new Error(
                  "Invalid payment verification response."
                );
              }

              // -------------------------------------
              // PAYMENT NOT VERIFIED
              // -------------------------------------

              if (
                !verifyResponse.ok ||
                !verifyData?.success ||
                verifyData?.paymentStatus !==
                  "PAID"
              ) {

                throw new Error(
                  verifyData?.message ||
                  "Payment verification failed."
                );
              }

              // -------------------------------------
              // PAYMENT VERIFIED
              // -------------------------------------

              paymentDraft.razorpayPaymentId =
                response.razorpay_payment_id;

              paymentDraft.razorpaySignature =
                response.razorpay_signature;

              paymentDraft.paymentStatus =
                "PAID";

              paymentDraft.orderStatus =
                "PLACED";

              paymentDraft.verifiedAt =
                Date.now();

              localStorage.setItem(
                PENDING_PAYMENT_KEY,
                JSON.stringify(
                  paymentDraft
                )
              );

              // -------------------------------------
              // CREATE FIREBASE ORDER
              // -------------------------------------

              const {
                m,
                db
              } = await fs();

                           const orderRef =
                m.doc(db, "orders", generateOrderId());

              await m.setDoc(
                orderRef,
                {

                  orderId:
                    orderRef.id,

                  userId:
                    user.uid,

                  customerName:
                    info.name,

                  email:
                    user.email || "",

                  phone:
                    info.mobile,

                  address:
                    info.address,

                  landmark:
                    info.landmark || "",

                  city:
                    info.city,

                  state:
                    info.state,

                  pincode:
                    info.pin,

                  country:
                    info.country ||
                    "India",

                  items:

                    checkoutItems.map(
                      (item) => ({

                        productId:
                          item.id || "",

                        productName:
                          item.name || "",

                        price:
                          Number(
                            item.price
                          ) || 0,

                        quantity:
                          Number(
                            item.qty
                          ) || 1,

                        image:
                          item.image || "",

                        lineTotal:
                          (
                            Number(
                              item.price
                            ) || 0
                          ) *
                          (
                            Number(
                              item.qty
                            ) || 1
                          )

                      })
                    ),

                  total:
                    total,

                  gstIncluded:
                    true,

                  paymentMethod:
                    "RAZORPAY",

                  paymentProvider:
                    "RAZORPAY",

                  paymentStatus:
                    "PAID",

                  orderStatus:
                    "PLACED",

                  razorpayOrderId:
                    response.razorpay_order_id,

                  razorpayPaymentId:
                    response.razorpay_payment_id,

                  razorpaySignature:
                    response.razorpay_signature,

                  checkoutSource:
                    checkoutSource,

                  createdAt:
                    m.serverTimestamp()
                }
              );
              // META PIXEL: Purchase
              try {
                if (typeof window.fbq === "function") {
                  window.fbq(
                    "track",
                    "Purchase",
                    {
                      value: total,
                      currency: "INR",
                      content_type: "product",
                      content_ids: checkoutItems.map((i) => String(i.id)),
                      num_items: checkoutItems.reduce(
                        (s, i) => s + (Number(i.qty) || 1),
                        0
                      )
                    },
                    { eventID: orderRef.id }
                  );
                }
              } catch (pixelError) {
                console.error("Pixel Purchase error:", pixelError);
              }
              // -------------------------------------
              // CLEAR PENDING PAYMENT
              // -------------------------------------

              localStorage.removeItem(
                PENDING_PAYMENT_KEY
              );

              // -------------------------------------
              // CLEAR CART
              // (sirf tab jab order cart se bana ho)
              // -------------------------------------

              if (
                checkoutSource ===
                "cart"
              ) {

                cart = [];

                renderCart();
              }

              // -------------------------------------
              // CLOSE CHECKOUT
              // -------------------------------------

              closeCheckout();

              // -------------------------------------
              // SUCCESS
              // -------------------------------------

              alert(
                "Payment successful! Your order has been placed."
              );

              // -------------------------------------
              // ORDER SUCCESS PAGE
              // -------------------------------------

              window.location.href =
                `order-success.html?orderId=${encodeURIComponent(
                  orderRef.id
                )}`;

            } catch (error) {

              console.error(
                "Razorpay payment verification/order error:",
                error
              );

              alert(
                "Payment received, but order confirmation could not be completed.\n\n" +
                "Please contact AYONIZA support with your Razorpay Payment ID:\n" +
                (
                  response?.razorpay_payment_id ||
                  "Not available"
                )
              );

            } finally {

              placeOrderBtn.disabled =
                false;

              placeOrderBtn.textContent =
                "Pay Now";
            }
          },

        // -------------------------------------------
        // CHECKOUT CLOSED
        // -------------------------------------------

        modal: {

          ondismiss:
            function () {

              placeOrderBtn.disabled =
                false;

              placeOrderBtn.textContent =
                "Pay Now";

              console.log(
                "Razorpay Checkout closed by customer."
              );
            }
        }
      };

      // ---------------------------------------------
      // CREATE RAZORPAY INSTANCE
      // ---------------------------------------------

      const razorpay =
        new window.Razorpay(
          options
        );

      // ---------------------------------------------
      // PAYMENT FAILED
      // ---------------------------------------------

      razorpay.on(
        "payment.failed",
        function (
          response
        ) {

          console.error(
            "Razorpay payment failed:",
            response
          );

          placeOrderBtn.disabled =
            false;

          placeOrderBtn.textContent =
            "Pay Now";

          alert(
            response?.error?.description ||
            "Payment failed. Please try again."
          );
        }
      );

      // ---------------------------------------------
      // OPEN RAZORPAY CHECKOUT
      // ---------------------------------------------

      razorpay.open();

    } catch (error) {

      console.error(
        "Razorpay start payment error:",
        error
      );

      placeOrderBtn.disabled =
        false;

      placeOrderBtn.textContent =
        "Pay Now";

      alert(
        error?.message ||
        "Unable to start payment. Please try again."
      );
    }
  }


  // ===================================================
  // PAY NOW BUTTON
  // ===================================================

  placeOrderBtn?.addEventListener(
    "click",
    async () => {

      if (
        currentStep !== 3
      ) {

        return;
      }

      await startRazorpayPayment();
    }
  );

  // ===================================================
  // PRODUCT BUTTONS
  // ek hi listener, sab cards + product.html ke liye
  // ===================================================

  document.addEventListener(
    "click",
    async (e) => {

      const btn =
        e.target.closest(
          ".add-cart-btn, .buy-now-btn"
        );

      if (
        !btn ||
        btn.disabled
      )
        return;

      const isBuy =
        btn.classList.contains(
          "buy-now-btn"
        );

      const user =
        await requireUser(
          isBuy
            ? "Please login before buying."
            : "Please login before adding products to cart."
        );

      if (!user)
        return;

      const {
        id,
        name = "Product",
        price,
        image = ""
      } = btn.dataset;

      const stock =
        await getStock(id);

      if (
        Number.isFinite(stock)
      ) {

        if (
          stock <= 0
        ) {

          return alert(
            `${name} is out of stock.`
          );
        }

        if (!isBuy) {

          const inCart =
            cart.find(
              (i) =>
                i.id === id
            )?.qty || 0;

          if (
            inCart >= stock
          ) {

            return alert(
              `Only ${plural(stock)} available.`
            );
          }
        }
      }

      const item = {

        id,

        name,

        price:
          Number(price) || 0,

        image,

        qty: 1
      };

      if (!isBuy)
        return addToCart(item);

      // product.html par checkout modal nahi hota
      // index.html par seedha checkout khulega

      if (!checkoutForm) {

        localStorage.setItem(
          BUY_NOW_KEY,
          JSON.stringify(item)
        );

        window.location.href =
          "index.html";

        return;
      }

      openCheckout(
        [item],
        "buynow"
      );
    }
  );

  // ===================================================
  // PRODUCTS
  // Firestore, ek hi query + local cache
  // ===================================================

  function createCard(p) {

    const id =
      String(
        p.productId ||
        p.firebaseId ||
        ""
      );

    const price =
      Number(
        p.price || 0
      );

    const name =
      p.name ||
      "Product";

    const image =
      p.image ||
      "";

    const cat =
      String(
        p.category || ""
      );

    const card =
      document.createElement(
        "article"
      );

    card.className =
      "product-card";

    card.dataset.category =
      cat;

    card.dataset.discount =
      String(
        Number(
          p.discount || 0
        )
      );

    card.dataset.stock =
      String(
        Number(
          p.stock ?? 0
        )
      );

    const data = `
      data-id="${esc(id)}"
      data-name="${esc(name)}"
      data-price="${price}"
      data-image="${esc(image)}"
    `;

    card.innerHTML = `

      <div class="product-image">

        <img
          src="${esc(image)}"
          alt="${esc(name)}"
          decoding="async"
        >

      </div>

      <div class="product-info">

        <p class="product-category">
          ${esc(
            LABELS[cat] ||
            cat ||
            "Jewellery"
          )}
        </p>

        <h3>
          ${esc(
            p.name ||
            "Unnamed Product"
          )}
        </h3>

        <p class="product-description">
          ${esc(
            p.description ||
            ""
          )}
        </p>

        <div class="product-bottom">

          <span
            class="product-price"
            data-price="${price}"
          >
            ${rupees(price)}
          </span>

          <div class="product-actions">

            <button
              class="add-cart-btn"
              ${data}
            >
              Add to Cart
            </button>

            <button
              class="product-button buy-now-btn"
              ${data}
            >
              Buy Now
            </button>

          </div>

        </div>

      </div>
    `;

    return card;
  }

  async function fetchProducts(force = false) {

    // Taaza cache ho to Firestore ko dobara mat padho (reads bachte hain)
    if (!force) {
      const cachedList = readProductsCache();
      let cachedAt = 0;

      try {
        cachedAt = Number(localStorage.getItem(PRODUCTS_TIME_KEY) || 0);
      } catch {}

      if (
        Array.isArray(cachedList) &&
        cachedList.length &&
        Date.now() - cachedAt < PRODUCTS_TTL
      ) {
        cachedList.forEach((p) => {
          const s = Number(p.stock);
          if (Number.isFinite(s)) {
            stockCache.set(String(p.productId || p.firebaseId), s);
          }
        });

        return cachedList;
      }
    }

    const {
      m,
      db
    } = await fs();

    const snap =
      await m.getDocs(
        m.collection(
          db,
          "products"
        )
      );

    const list =
      snap.docs
        .map(
          (d) => ({
            firebaseId:
              d.id,
            ...d.data()
          })
        )
        .filter(
          (p) =>
            p.listed !== false
        );

    list.forEach(
      (p) => {

        const s =
          Number(
            p.stock
          );

        if (
          Number.isFinite(s)
        ) {

          stockCache.set(
            String(
              p.productId ||
              p.firebaseId
            ),
            s
          );
        }
      }
    );

    try {

      localStorage.setItem(
        PRODUCTS_KEY,
        JSON.stringify(list)
      );
     localStorage.setItem(PRODUCTS_TIME_KEY, String(Date.now()));

    } catch {}

    return list;
  }

  function readProductsCache() {

    try {

      return JSON.parse(
        localStorage.getItem(
          PRODUCTS_KEY
        ) || "null"
      );

    } catch {

      return null;
    }
  }

  // ===================================================
  // DYNAMIC CATEGORIES (Firestore "categories")
  // Admin se add ki gayi nayi categories yahan apne aap dikhti hain.
  // ===================================================

  const CATS_KEY = "ayonizaCategoriesV1";
  const CATS_TTL = 10 * 60 * 1000;

  async function loadDynamicCategories() {
    let list = null;

    try {
      const c = JSON.parse(localStorage.getItem(CATS_KEY) || "null");
      if (c && Array.isArray(c.list) && Date.now() - c.t < CATS_TTL) list = c.list;
    } catch {}

    if (!list) {
      try {
        const { m, db } = await fs();
        const snap = await m.getDocs(m.collection(db, "categories"));
        list = snap.docs
          .map((d) => ({
            id: d.id,
            name: String(d.data().name || "").trim(),
            image: String(d.data().image || "").trim()
          }))
          .filter((c) => c.id && c.name);
        try {
          localStorage.setItem(CATS_KEY, JSON.stringify({ t: Date.now(), list }));
        } catch {}
      } catch (err) {
        console.warn("Categories load nahi hui:", err);
        return;
      }
    }

    const fresh = list.filter((c) => !LABELS[c.id]);
    list.forEach((c) => { LABELS[c.id] = c.name; });
    if (!fresh.length) return;

    // 1) Category page ka title
    if (isCategoryPage) {
      const t = $("selectedCategoryTitle");
      const cur = new URLSearchParams(window.location.search).get("cat") || "all";
      if (t && LABELS[cur]) t.textContent = LABELS[cur];
    }

    // 2) Footer "Shop by Category" links
    document.querySelectorAll(".footer-cat-links").forEach((box) => {
      fresh.forEach((c) => {
        if (box.querySelector(`a[href$="cat=${encodeURIComponent(c.id)}"]`)) return;
        const a = document.createElement("a");
        a.href = "category.html?cat=" + encodeURIComponent(c.id);
        a.textContent = c.name;
        box.appendChild(a);
      });
    });

    // 3) Home page tiles (image: category ki image ya uske pehle product ki)
    const strip = document.querySelector(".collection-strip-track");
    const grid = $("categoryGrid");
    if (!strip && !grid) return;

    let prods = [];
    try { prods = await fetchProducts(); } catch {}

    fresh.forEach((c) => {
      const first = prods.find((p) => String(p.category || "") === c.id && p.image);
      const img = c.image || (first && first.image) || "";
      const href = "category.html?cat=" + encodeURIComponent(c.id);

      if (strip && !strip.querySelector(`a[href$="cat=${encodeURIComponent(c.id)}"]`)) {
        const a = document.createElement("a");
        a.className = "collection-tile";
        a.href = href;
        a.innerHTML =
          `<div class="collection-tile-arch">${img ? `<img src="${esc(img)}" alt="${esc(c.name)}" loading="lazy">` : ""}</div>` +
          `<span class="collection-tile-label">${esc(c.name)} &rarr;</span>`;
        strip.appendChild(a);
      }

      if (grid && !grid.querySelector(`a[href$="cat=${encodeURIComponent(c.id)}"]`)) {
        const a = document.createElement("a");
        a.className = "category-tile";
        a.href = href;
        a.innerHTML =
          `<div class="category-tile-media">${img ? `<img src="${esc(img)}" alt="${esc(c.name)} Collection" loading="lazy">` : ""}</div>` +
          `<div class="category-tile-caption"><div class="cat-caption-info">` +
          `<h3 class="cat-name">${esc(c.name)}</h3><p class="cat-subtitle">Explore the collection</p></div>` +
          `<span class="cat-action-btn" aria-hidden="true"><span>Explore</span></span></div>`;
        grid.appendChild(a);
      }
    });
  }

  loadDynamicCategories();

  // ===================================================
  // CATEGORY PAGE
  // ===================================================

  const searchBar =
    $("searchBar");

  const searchInput =
    $("searchInput");

  $("openSearchBtn")?.addEventListener(
    "click",
    () => {

      searchBar?.classList.toggle(
        "open"
      );

      if (
        searchBar?.classList.contains(
          "open"
        )
      ) {

        searchInput?.focus();
      }
    }
  );

  if (isCategoryPage) {

    const grid =
      $("productsGrid");

    const noResults =
      $("noResults");

    const params =
      new URLSearchParams(
        window.location.search
      );

    const cat =
      params.get("cat") ||
      "all";

    let cards = [];

    let query =
      (
        params.get("q") ||
        ""
      ).toLowerCase();

    const titleEl =
      $("selectedCategoryTitle");

    if (titleEl) {

      titleEl.textContent =
        LABELS[cat] ||
        cat;
    }

    function render() {

      if (!grid)
        return;

      const frag =
        document.createDocumentFragment();

      let shown = 0;

      cards.forEach(
        (card) => {

          if (
            cat !== "all" &&
            card.dataset.category !==
              cat
          ) {

            return;
          }

          const text = (

            (

              card.querySelector(
                "h3"
              )?.textContent ||
              ""
            ) +

            " " +

            (

              card.querySelector(
                ".product-description"
              )?.textContent ||
              ""
            )

          ).toLowerCase();

          if (
            query &&
            !text.includes(
              query
            )
          ) {

            return;
          }

          const clone =
            card.cloneNode(
              true
            );

          decorate(
            clone
          );

          clone
            .querySelectorAll(
              "img"
            )
            .forEach(
              (img) => {

                img.loading =
                  shown < 6
                    ? "eager"
                    : "lazy";

                img.decoding =
                  "async";
              }
            );

          frag.appendChild(
            clone
          );

          shown++;
        }
      );

      grid.replaceChildren(
        frag
      );

      if (noResults) {

        noResults.hidden =
          shown !== 0;
      }
    }

    const showList =
      (list) => {

        cards =
          list.map(
            createCard
          );

        render();
      };

    async function loadStaticCards() {

      const html =
        await (
          await fetch(
            "index.html"
          )
        ).text();

      cards =
        [
          ...new DOMParser()
            .parseFromString(
              html,
              "text/html"
            )
            .querySelectorAll(
              ".product-card"
            )
        ];

      render();
    }

    (async () => {

      const cached =
        readProductsCache();

      if (
        cached?.length
      ) {

        showList(
          cached
        );

      } else if (grid) {

        grid.innerHTML =
          '<p class="no-results">Loading products...</p>';
      }

      try {

        const list =
          await fetchProducts();

        if (!list.length) {

          await loadStaticCards();

        } else if (
          JSON.stringify(list) !==
          JSON.stringify(cached)
        ) {

          showList(
            list
          );
        }

      } catch (error) {

        console.error(
          "Category product load error:",
          error
        );

        if (
          !cached?.length
        ) {

          try {

            await loadStaticCards();

          } catch {

            if (grid) {

              grid.innerHTML =
                '<p class="no-results">Products load nahi ho paaye.</p>';
            }
          }
        }
      }

    })();

    if (searchInput) {

      searchInput.value =
        params.get("q") ||
        "";

      searchInput.addEventListener(
        "input",
        () => {

          query =
            searchInput.value
              .trim()
              .toLowerCase();

          render();
        }
      );
    }

  } else {

    searchInput?.addEventListener(
      "keydown",
      (e) => {

        if (
          e.key ===
            "Enter" &&
          searchInput.value.trim()
        ) {

          window.location.href =
            "category.html?cat=all&q=" +
            encodeURIComponent(
              searchInput.value.trim()
            );
        }
      }
    );

    // Khali time me products + Firebase pehle se load kar lo
    idle(
      () => {
        fetchProducts()
          .catch(() => {});
      }
    );
  }

  // ===================================================
  // CATEGORY TILES
  // ===================================================

  document.addEventListener(
    "click",
    (e) => {

      const tile =
        e.target.closest(
          ".category-tile[data-category]"
        );

      if (
        tile &&
        tile.tagName !== "A"
      ) {

        window.location.href =
          "category.html?cat=" +
          encodeURIComponent(
            tile.dataset.category
          );
      }
    }
  );

  // ===================================================
  // MOBILE MENU
  // ===================================================

  const menuToggle =
    $("menuToggle");

  const primaryNav =
    $("primaryNav");

  menuToggle?.addEventListener(
    "click",
    () => {

      const open =
        primaryNav?.classList.toggle(
          "open"
        );

      menuToggle.setAttribute(
        "aria-expanded",
        String(!!open)
      );
    }
  );

  primaryNav
    ?.querySelectorAll("a")
    .forEach(
      (link) =>
        link.addEventListener(
          "click",
          () => {

            primaryNav.classList.remove(
              "open"
            );

            menuToggle?.setAttribute(
              "aria-expanded",
              "false"
            );
          }
        )
    );



  // ===================================================
  // INIT
  // ===================================================

  renderCart();

  let pendingBuyNow =
    null;

  try {

    pendingBuyNow =
      JSON.parse(
        localStorage.getItem(
          BUY_NOW_KEY
        ) || "null"
      );

  } catch {}

  localStorage.removeItem(
    BUY_NOW_KEY
  );

  if (
    pendingBuyNow?.id &&
    checkoutForm
  ) {

    openCheckout(
      [pendingBuyNow],
      "buynow"
    );

  } else if (
    localStorage.getItem(
      OPEN_CART_FLAG
    ) === "1"
  ) {

    localStorage.removeItem(
      OPEN_CART_FLAG
    );

    if (
      cart.length
    ) {

      openCart();
    }
  }
}

document.readyState ===
"loading"

  ? document.addEventListener(
      "DOMContentLoaded",
      initApp
    )

  : initApp();
