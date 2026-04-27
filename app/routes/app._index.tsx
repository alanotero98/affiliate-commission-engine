import { useState } from "react";
import type { LoaderFunctionArgs, ActionFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData, useFetcher, data } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const [conversions, affiliates] = await Promise.all([
    db.conversion.findMany({ where: { shop: session.shop } }),
    db.affiliate.findMany({
      where: { shop: session.shop, isActive: true },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const totalSales = conversions.reduce((sum, c) => sum + c.orderTotal, 0);
  const totalAppCommission = conversions.reduce((sum, c) => sum + c.appCommission, 0);
  const totalAffiliatePayout = conversions.reduce((sum, c) => sum + c.affiliatePayout, 0);

  return data({
    shop: session.shop,
    totalSales,
    totalAppCommission,
    totalAffiliatePayout,
    totalConversions: conversions.length,
    affiliateCount: affiliates.length,
    affiliates,
  });
};

// Simulates what the Web Pixel would POST to /api/conversion
export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();

  const affiliateCode = (formData.get("affiliateCode") as string).toUpperCase().trim();
  const orderTotalStr = formData.get("orderTotal") as string;

  if (!affiliateCode || !orderTotalStr) {
    return data({ error: "Código y monto son obligatorios" }, { status: 400 });
  }

  const orderTotal = parseFloat(orderTotalStr);
  if (isNaN(orderTotal) || orderTotal <= 0) {
    return data({ error: "Monto inválido" }, { status: 400 });
  }

  const affiliate = await db.affiliate.findFirst({
    where: { shop: session.shop, code: affiliateCode, isActive: true },
  });
  if (!affiliate) {
    return data({ error: `Afiliado "${affiliateCode}" no encontrado o inactivo` }, { status: 400 });
  }

  const orderId = `DEV-${Date.now()}`;
  const appCommission = parseFloat((orderTotal * 0.05).toFixed(2));
  const affiliatePayout = parseFloat((orderTotal * affiliate.commissionRate).toFixed(2));

  await db.conversion.create({
    data: {
      shop: session.shop,
      affiliateId: affiliate.id,
      orderId,
      orderTotal,
      appCommission,
      affiliatePayout,
    },
  });

  return data({
    ok: true,
    orderId,
    appCommission,
    affiliatePayout,
    affiliateName: affiliate.name,
  });
};

function formatCurrency(amount: number) {
  return new Intl.NumberFormat("es-AR", { style: "currency", currency: "USD" }).format(amount);
}

export default function Dashboard() {
  const { totalSales, totalAppCommission, totalAffiliatePayout, totalConversions, affiliates } =
    useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();

  const [orderTotal, setOrderTotal] = useState("100.00");

  const isSimulating = fetcher.state !== "idle";
  const simError = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;
  const simOk = fetcher.data && "ok" in fetcher.data ? fetcher.data : null;

  return (
    <s-page heading="Dashboard — Affiliate Engine">
      <s-section heading="Resumen general">
        <s-stack direction="inline" gap="base">
          <s-box padding="base" borderWidth="base" borderRadius="base" background="base">
            <s-stack direction="block" gap="small">
              <s-text>Ventas referidas totales</s-text>
              <s-heading>{formatCurrency(totalSales)}</s-heading>
              <s-text>{totalConversions} conversiones</s-text>
            </s-stack>
          </s-box>

          <s-box padding="base" borderWidth="base" borderRadius="base" background="base">
            <s-stack direction="block" gap="small">
              <s-text>Comisiones cobradas por la app</s-text>
              <s-heading>{formatCurrency(totalAppCommission)}</s-heading>
              <s-text>5% sobre ventas referidas</s-text>
            </s-stack>
          </s-box>

          <s-box padding="base" borderWidth="base" borderRadius="base" background="base">
            <s-stack direction="block" gap="small">
              <s-text>A pagar a afiliados</s-text>
              <s-heading>{formatCurrency(totalAffiliatePayout)}</s-heading>
            </s-stack>
          </s-box>
        </s-stack>
      </s-section>

      <s-section heading="Simular conversión">
        <fetcher.Form method="POST">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              El Web Pixel opera en el sandbox de checkout de Shopify, que bloquea URLs de tunnels
              temporales en desarrollo. Este formulario ejecuta el mismo pipeline de conversión para
              verificar el flujo completo localmente.
            </s-paragraph>

            {simError && (
              <s-box padding="base" borderWidth="base" borderRadius="base" background="base">
                <s-text tone="critical">{simError}</s-text>
              </s-box>
            )}

            {simOk && (
              <s-box padding="base" borderWidth="base" borderRadius="base" background="base">
                <s-stack direction="block" gap="small">
                  <s-text tone="success">
                    ✓ Conversión registrada — Orden {simOk.orderId}
                  </s-text>
                  <s-text>
                    App: {formatCurrency(simOk.appCommission)} · Afiliado ({simOk.affiliateName}
                    ): {formatCurrency(simOk.affiliatePayout)}
                  </s-text>
                </s-stack>
              </s-box>
            )}

            <s-stack direction="inline" gap="base">
              <s-text-field
                label="Código de afiliado"
                name="affiliateCode"
                placeholder={affiliates[0]?.code ?? "TEST2026"}
                details={`Afiliados activos: ${affiliates.map((a: { code: string }) => a.code).join(", ") || "ninguno"}`}
                required
              />
              <s-number-field
                label="Monto de la orden (USD)"
                min={0.01}
                step={0.01}
                placeholder="100.00"
                value={orderTotal}
                onInput={(e: Event) => setOrderTotal((e.target as HTMLInputElement).value)}
                required
              />
              <input type="hidden" name="orderTotal" value={orderTotal} />
            </s-stack>

            <s-button
              type="submit"
              variant="primary"
              {...(isSimulating ? { loading: true } : {})}
            >
              Simular conversión
            </s-button>
          </s-stack>
        </fetcher.Form>
      </s-section>

      {totalConversions === 0 && (
        <s-section heading="Primeros pasos">
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Todavía no hay conversiones registradas. Para empezar:
            </s-paragraph>
            <s-unordered-list>
              <s-list-item>
                <s-link href="/app/affiliates">Creá tu primer afiliado</s-link>
              </s-list-item>
              <s-list-item>
                Compartí el link con el parámetro ?ref=CODIGO en tu tienda
              </s-list-item>
              <s-list-item>
                Las conversiones aparecerán aquí automáticamente cuando se completen compras
              </s-list-item>
            </s-unordered-list>
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
