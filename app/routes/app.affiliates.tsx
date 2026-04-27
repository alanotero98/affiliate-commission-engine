import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs, HeadersFunction } from "react-router";
import { useLoaderData, useFetcher, data } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import type { Affiliate } from "@prisma/client";
import { authenticate } from "../shopify.server";
import db from "../db.server";


type AffiliateWithCount = Affiliate & { _count: { conversions: number } };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);

  const affiliates = await db.affiliate.findMany({
    where: { shop: session.shop },
    include: { _count: { select: { conversions: true } } },
    orderBy: { createdAt: "desc" },
  });

  return data({ affiliates });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const formData = await request.formData();
  const intent = formData.get("intent") as string;

  if (intent === "create") {
    const code = (formData.get("code") as string).toUpperCase().trim();
    const name = (formData.get("name") as string).trim();
    const email = (formData.get("email") as string | null)?.trim() || null;
    const commissionRate = parseFloat(formData.get("commissionRate") as string) / 100;

    if (!code || !name) {
      return data({ error: "Nombre y código son obligatorios" }, { status: 400 });
    }
    if (commissionRate < 0 || commissionRate > 1) {
      return data({ error: "La comisión debe estar entre 0 y 100%" }, { status: 400 });
    }

    const existing = await db.affiliate.findUnique({
      where: { shop_code: { shop: session.shop, code } },
    });
    if (existing) {
      return data({ error: `El código ${code} ya existe` }, { status: 400 });
    }

    await db.affiliate.create({
      data: { shop: session.shop, code, name, email, commissionRate },
    });

    return data({ ok: true });
  }

  if (intent === "toggle") {
    const id = formData.get("id") as string;
    const affiliate = await db.affiliate.findFirst({ where: { id, shop: session.shop } });
    if (!affiliate) return data({ error: "Afiliado no encontrado" }, { status: 404 });

    await db.affiliate.update({ where: { id }, data: { isActive: !affiliate.isActive } });
    return data({ ok: true });
  }

  if (intent === "delete") {
    const id = formData.get("id") as string;
    await db.affiliate.deleteMany({ where: { id, shop: session.shop } });
    return data({ ok: true });
  }

  return data({ error: "Acción no válida" }, { status: 400 });
};

export default function AffiliatesPage() {
  const { affiliates } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const [showForm, setShowForm] = useState(false);
  const [commissionRate, setCommissionRate] = useState("10");

  const isCreating = fetcher.state !== "idle" && fetcher.formData?.get("intent") === "create";
  const error = fetcher.data && "error" in fetcher.data ? fetcher.data.error : null;

  return (
    <s-page heading="Gestión de Afiliados">
      <s-button
        slot="primary-action"
        onClick={() => setShowForm(!showForm)}
        variant={showForm ? "secondary" : "primary"}
      >
        {showForm ? "Cancelar" : "Nuevo afiliado"}
      </s-button>

      {showForm && (
        <s-section heading="Crear nuevo afiliado">
          <fetcher.Form method="POST">
            <input type="hidden" name="intent" value="create" />
            <s-stack direction="block" gap="base">
              {error && (
                <s-box padding="base" background="strong" borderRadius="base">
                  <s-text tone="critical">{error}</s-text>
                </s-box>
              )}
              <s-stack direction="inline" gap="base">
                <s-text-field
                  label="Nombre del afiliado"
                  name="name"
                  placeholder="Ej: Juan García"
                  required
                />
                <s-text-field
                  label="Código único"
                  name="code"
                  placeholder="Ej: JUAN2026"
                  details="Se usará en el link: ?ref=JUAN2026"
                  required
                />
              </s-stack>
              <s-stack direction="inline" gap="base">
                <s-email-field
                  label="Email (opcional)"
                  name="email"
                  placeholder="juan@email.com"
                />
                <s-number-field
                  label="Comisión para el afiliado (%)"
                  min={0}
                  max={100}
                  step={0.1}
                  placeholder="10"
                  value={commissionRate}
                  details="Porcentaje de la venta que recibe el afiliado"
                  onInput={(e: Event) => setCommissionRate((e.target as HTMLInputElement).value)}
                  required
                />
                <input type="hidden" name="commissionRate" value={commissionRate} />
              </s-stack>
              <s-button type="submit" variant="primary" {...(isCreating ? { loading: true } : {})}>
                Crear afiliado
              </s-button>
            </s-stack>
          </fetcher.Form>
        </s-section>
      )}

      <s-section heading={`Afiliados (${affiliates.length})`}>
        {affiliates.length === 0 ? (
          <s-paragraph>No hay afiliados todavía. Creá el primero.</s-paragraph>
        ) : (
          <s-stack direction="block" gap="base">
            {affiliates.map((affiliate: AffiliateWithCount) => (
              <s-box
                key={affiliate.id}
                padding="base"
                borderWidth="base"
                borderRadius="base"
                background={affiliate.isActive ? "base" : "subdued"}
              >
                <s-stack direction="inline" gap="base">
                  <s-stack direction="block" gap="small">
                    <s-text>
                      <strong>{affiliate.name}</strong>
                    </s-text>
                    <s-text>Código: {affiliate.code}</s-text>
                    {affiliate.email && <s-text>{affiliate.email}</s-text>}
                    <s-text>
                      Comisión: {(affiliate.commissionRate * 100).toFixed(1)}% •{" "}
                      {affiliate._count.conversions} conversiones
                    </s-text>
                    <s-text>Link: ?ref={affiliate.code}</s-text>
                  </s-stack>

                  <s-stack direction="inline" gap="small">
                    <fetcher.Form method="POST">
                      <input type="hidden" name="intent" value="toggle" />
                      <input type="hidden" name="id" value={affiliate.id} />
                      <s-button type="submit" variant="secondary">
                        {affiliate.isActive ? "Desactivar" : "Activar"}
                      </s-button>
                    </fetcher.Form>

                    <fetcher.Form
                      method="POST"
                      onSubmit={(e) => {
                        if (!confirm(`¿Eliminar a ${affiliate.name}? Esta acción no se puede deshacer.`)) {
                          e.preventDefault();
                        }
                      }}
                    >
                      <input type="hidden" name="intent" value="delete" />
                      <input type="hidden" name="id" value={affiliate.id} />
                      <s-button type="submit" variant="tertiary" tone="critical">
                        Eliminar
                      </s-button>
                    </fetcher.Form>
                  </s-stack>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        )}
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
