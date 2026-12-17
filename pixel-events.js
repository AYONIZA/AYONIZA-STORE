(function () {
  function track(name, data) {
    if (typeof fbq === 'function') fbq('track', name, data);
  }

  function cartValue() {
    var el = document.getElementById('cartTotal');
    return el ? Number(el.textContent.replace(/[^0-9.]/g, '')) || 0 : 0;
  }

  function itemData(btn) {
    return {
      content_ids: [btn.dataset.id],
      content_name: btn.dataset.name,
      content_type: 'product',
      value: Number(btn.dataset.price),
      currency: 'INR'
    };
  }

  document.addEventListener('click', function (e) {
    var addBtn = e.target.closest('.add-cart-btn');
    if (addBtn) {
      track('AddToCart', itemData(addBtn));
      return;
    }

    var buyBtn = e.target.closest('.buy-now-btn');
    if (buyBtn) {
      track('AddToCart', itemData(buyBtn));
      track('InitiateCheckout', { value: Number(buyBtn.dataset.price), currency: 'INR' });
      return;
    }

    if (e.target.closest('#checkoutBtn')) {
      track('InitiateCheckout', { value: cartValue(), currency: 'INR' });
    }
  });
})();
