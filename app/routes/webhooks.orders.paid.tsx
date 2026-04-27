import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import { unauthenticated } from "../shopify.server";
import prisma from "../db.server";

const GET_ACTIVE_LINE_ITEM = `#graphql
  query GetActiveLineItem {
    currentAppInstallation {
      activeSubscriptions {
        lineItems { id }
      }
    }
  }
`;

const APP_USAGE_RECORD_CREATE = `#graphql
  mutation AppUsageRecordCreate($subscriptionLineItemId: ID!, $price: MoneyInput!, $description: String!) {
    appUsageRecordCreate(
      subscriptionLineItemId: $subscriptionLineItemId
      price: $price
      description: $description
    ) {
      appUsageRecord { id }
      userErrors { field message }
    }
  }
`;

async function createUsageRecordWithRetry(
  shop: string,
  amount: number,
  description: string,
  attempt = 0
): Promise<string | null> {
  if (attempt >= 3) return null;

  const { admin } = await unauthenticated.admin(shop);

  const subResponse = await admin.graphql(GET_ACTIVE_LINE_ITEM);
  const { data: subData } = await subResponse.json();
  const activeLineItemId =
    subData?.currentAppInstallation?.activeSubscriptions?.[0]?.lineItems?.[0]?.id;

  if (!activeLineItemId) return null;

  const response = await admin.graphql(APP_USAGE_RECORD_CREATE, {
    variables: {
      subscriptionLineItemId: activeLineItemId,
      price: { amount: amount.toFixed(2), currencyCode: "USD" },
      description,
    },
  });

  const responseJson = await response.json();
  const { data, extensions } = responseJson;
  const result = data?.appUsageRecordCreate;

  if (result?.userErrors?.some((e: { message: string }) => e.message?.includes("THROTTLED"))) {
    const available = extensions?.cost?.throttleStatus?.currentlyAvailable ?? 0;
    const restoreRate = extensions?.cost?.throttleStatus?.restoreRate ?? 100;
    const waitMs = Math.max(1000, ((100 - available) / restoreRate) * 1000) * Math.pow(2, attempt);
    await new Promise((r) => setTimeout(r, waitMs));
    return createUsageRecordWithRetry(shop, amount, description, attempt + 1);
  }

  return result?.appUsageRecord?.id ?? null;
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, payload } = await authenticate.webhook(request);

  const order = payload as {
    id: number;
    total_price: string;
    note_attributes: { name: string; value: string }[];
  };

  const refAttr = order.note_attributes?.find((a) => a.name === "_affiliate_ref");
  if (!refAttr?.value) return new Response("OK", { status: 200 });

  const orderId = String(order.id);
  const orderTotal = parseFloat(order.total_price);
  const affiliateCode = refAttr.value;

  if (isNaN(orderTotal) || orderTotal <= 0) return new Response("OK", { status: 200 });

  const affiliate = await prisma.affiliate.findFirst({
    where: { shop, code: affiliateCode, isActive: true },
  });
  if (!affiliate) return new Response("OK", { status: 200 });

  const shopRecord = await prisma.shop.findUnique({ where: { shop } });

  const appCommission = parseFloat((orderTotal * 0.05).toFixed(2));
  const affiliatePayout = parseFloat((orderTotal * affiliate.commissionRate).toFixed(2));

  let conversion;
  try {
    conversion = await prisma.conversion.create({
      data: {
        shop,
        affiliateId: affiliate.id,
        orderId,
        orderTotal,
        appCommission,
        affiliatePayout,
      },
    });
  } catch (error: unknown) {
    const prismaError = error as { code?: string };
    if (prismaError.code === "P2002") return new Response("OK", { status: 200 });
    throw error;
  }

  if (shopRecord) {
    const usageRecordId = await createUsageRecordWithRetry(
      shop,
      appCommission,
      `5% commission on order ${orderId}`
    );
    if (usageRecordId) {
      await prisma.conversion.update({
        where: { id: conversion.id },
        data: { usageRecordId },
      });
    }
  }

  return new Response("OK", { status: 200 });
};
