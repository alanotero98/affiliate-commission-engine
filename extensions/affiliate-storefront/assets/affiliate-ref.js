(function () {
  var urlParams = new URLSearchParams(window.location.search);
  var ref = urlParams.get("ref");
  if (!ref) return;

  // Only allow alphanumeric, hyphens, underscores — max 64 chars
  var sanitized = ref.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64);
  if (!sanitized) return;

  fetch("/cart.js")
    .then(function (r) { return r.json(); })
    .then(function (cart) {
      if (cart.attributes && cart.attributes._affiliate_ref) return;

      return fetch("/cart/update.js", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ attributes: { _affiliate_ref: sanitized } }),
      });
    })
    .catch(function () {});
})();
