import { register } from "@shopify/web-pixels-extension";

register(({ analytics, settings }) => {
  analytics.subscribe("checkout_completed", (event) => {
    const checkout = event.data?.checkout;
    if (!checkout) return;

    const refAttr = checkout.customAttributes?.find(
      (a) => a.key === "_affiliate_ref"
    );
    if (!refAttr?.value) return;

    const payload = {
      shop: settings.shop,
      orderId: checkout.order?.id,
      orderTotal: checkout.totalPrice?.amount,
      currencyCode: checkout.totalPrice?.currencyCode,
      affiliateCode: refAttr.value,
    };

    fetch(`${settings.appUrl}/api/conversion`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  });
});
