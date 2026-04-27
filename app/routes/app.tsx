import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, useLoaderData, useRouteError } from "react-router";
import { useEffect } from "react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate, syncPixelUrl } from "../shopify.server";
import prisma from "../db.server";

const GET_SUBSCRIPTIONS = `#graphql
  query GetCurrentSubscription {
    currentAppInstallation {
      activeSubscriptions {
        id
        lineItems { id }
      }
      allSubscriptions(first: 10) {
        edges {
          node {
            id
            status
            lineItems { id }
            createdAt
            test
          }
        }
      }
    }
  }
`;

const CANCEL_SUBSCRIPTION = `#graphql
  mutation AppSubscriptionCancel($id: ID!) {
    appSubscriptionCancel(id: $id) {
      appSubscription { id status }
      userErrors { field message }
    }
  }
`;

const CREATE_SUBSCRIPTION = `#graphql
  mutation AppSubscriptionCreate($returnUrl: URL!) {
    appSubscriptionCreate(
      name: "Affiliate Commission Plan"
      returnUrl: $returnUrl
      test: true
      lineItems: [{
        plan: {
          appUsagePricingDetails: {
            cappedAmount: { amount: "100.00", currencyCode: USD }
            terms: "5% service fee on each referred sale, up to $100/month."
          }
        }
      }]
    ) {
      appSubscription {
        id
        lineItems { id }
      }
      confirmationUrl
      userErrors { field message }
    }
  }
`;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await authenticate.admin(request);

  // Keep pixel settings current when the dev tunnel URL rotates between restarts
  await syncPixelUrl(admin, session.shop).catch(() => {});

  const shop = await prisma.shop.findUnique({ where: { shop: session.shop } });

  const subCheck = await admin.graphql(GET_SUBSCRIPTIONS);
  const { data: subCheckData } = await subCheck.json();
  const hasActiveSubscription = (subCheckData?.currentAppInstallation?.activeSubscriptions?.length ?? 0) > 0;

  if (!shop?.lineItemId || !hasActiveSubscription) {
    const url = new URL(request.url);
    const returnUrl = `${url.origin}/app`;

    const subResponse = await admin.graphql(GET_SUBSCRIPTIONS);
    const { data: subData } = await subResponse.json();
    const installation = subData?.currentAppInstallation;
    const active = installation?.activeSubscriptions?.[0];
    const allSubs = installation?.allSubscriptions?.edges?.map(
      (e: { node: { id: string; status: string; lineItems: { id: string }[] } }) => e.node
    ) ?? [];
    const pending = allSubs.find((s: { status: string }) => s.status === "PENDING");

    if (active?.id) {
      await prisma.shop.upsert({
        where: { shop: session.shop },
        create: {
          shop: session.shop,
          subscriptionId: active.id,
          lineItemId: active.lineItems?.[0]?.id,
        },
        update: {
          subscriptionId: active.id,
          lineItemId: active.lineItems?.[0]?.id,
        },
      });
    } else {
      if (pending?.id) {
        await admin.graphql(CANCEL_SUBSCRIPTION, {
          variables: { id: pending.id },
        });
      }

      const response = await admin.graphql(CREATE_SUBSCRIPTION, {
        variables: { returnUrl },
      });
      const { data } = await response.json();
      const result = data?.appSubscriptionCreate;

      if (result?.confirmationUrl && !result?.userErrors?.length) {
        const subscriptionId = result.appSubscription?.id;
        const lineItemId = result.appSubscription?.lineItems?.[0]?.id;
        await prisma.shop.upsert({
          where: { shop: session.shop },
          create: { shop: session.shop, subscriptionId, lineItemId },
          update: { subscriptionId, lineItemId },
        });
        return { apiKey: process.env.SHOPIFY_API_KEY || "", confirmationUrl: result.confirmationUrl };
      }
    }
  }

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "", confirmationUrl: null };
};

export default function App() {
  const { apiKey, confirmationUrl } = useLoaderData<typeof loader>();

  useEffect(() => {
    if (confirmationUrl && window.top) {
      window.top.location.href = confirmationUrl;
    }
  }, [confirmationUrl]);

  return (
    <AppProvider embedded apiKey={apiKey}>
      <s-app-nav>
        <s-link href="/app">Dashboard</s-link>
        <s-link href="/app/affiliates">Afiliados</s-link>
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
