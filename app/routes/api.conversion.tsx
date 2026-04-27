import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { unauthenticated } from "../shopify.server";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
} as const;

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
  const installation = subData?.currentAppInstallation;
  const activeLineItemId = installation?.activeSubscriptions?.[0]?.lineItems?.[0]?.id;

  if (!activeLineItemId) {
    return null;
  }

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

// Handles CORS preflight from the Web Pixel sandbox
export async function loader({ request }: LoaderFunctionArgs) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  return new Response(null, { status: 404 });
}

export async function action({ request }: ActionFunctionArgs) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: CORS_HEADERS });
  }

  let body: {
    shop?: string;
    orderId?: string;
    orderTotal?: string;
    affiliateCode?: string;
  };

  try {
    body = await request.json();
  } catch {
    return new Response("Invalid JSON", { status: 400, headers: CORS_HEADERS });
  }

  const { shop, orderId, orderTotal, affiliateCode } = body;

  if (!shop || !orderId || !orderTotal || !affiliateCode) {
    return new Response("Missing required fields", { status: 400, headers: CORS_HEADERS });
  }

  const total = parseFloat(orderTotal);
  if (isNaN(total) || total <= 0) {
    return new Response("Invalid orderTotal", { status: 400, headers: CORS_HEADERS });
  }

  // Reject requests from shops that never installed the app
  const shopRecord = await prisma.shop.findUnique({ where: { shop } });
  if (!shopRecord) {
    return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
  }

  const affiliate = await prisma.affiliate.findFirst({
    where: { shop, code: affiliateCode, isActive: true },
  });
  if (!affiliate) {
    return new Response("Affiliate not found", { status: 400, headers: CORS_HEADERS });
  }

  const appCommission = parseFloat((total * 0.05).toFixed(2));
  const affiliatePayout = parseFloat((total * affiliate.commissionRate).toFixed(2));

  let conversion;
  try {
    conversion = await prisma.conversion.create({
      data: {
        shop,
        affiliateId: affiliate.id,
        orderId,
        orderTotal: total,
        appCommission,
        affiliatePayout,
      },
    });
  } catch (error: unknown) {
    const prismaError = error as { code?: string };
    if (prismaError.code === "P2002") {
      return new Response("Already processed", { status: 200, headers: CORS_HEADERS });
    }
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

  return new Response("OK", { status: 200, headers: CORS_HEADERS });
}
