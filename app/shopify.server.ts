import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

const GET_PIXEL = `#graphql
  query GetWebPixel {
    currentAppInstallation {
      webPixel { id }
    }
  }
`;

const CREATE_PIXEL = `#graphql
  mutation WebPixelCreate($input: WebPixelInput!) {
    webPixelCreate(webPixel: $input) {
      webPixel { id }
      userErrors { field message }
    }
  }
`;

const UPDATE_PIXEL = `#graphql
  mutation WebPixelUpdate($id: ID!, $input: WebPixelInput!) {
    webPixelUpdate(id: $id, webPixel: $input) {
      webPixel { id }
      userErrors { field message }
    }
  }
`;

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October25,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
  hooks: {
    afterAuth: async ({ session, admin }) => {
      await prisma.shop.upsert({
        where: { shop: session.shop },
        create: { shop: session.shop },
        update: {},
      });

      const pixelSettings = {
        appUrl: process.env.SHOPIFY_APP_URL,
        shop: session.shop,
      };

      const existing = await admin.graphql(GET_PIXEL);
      const { data } = await existing.json();
      const existingPixelId = data?.currentAppInstallation?.webPixel?.id;

      if (existingPixelId) {
        await admin.graphql(UPDATE_PIXEL, {
          variables: { id: existingPixelId, input: { settings: pixelSettings } },
        });
      } else {
        await admin.graphql(CREATE_PIXEL, {
          variables: { input: { settings: pixelSettings } },
        });
      }
    },
  },
});

export default shopify;
export const apiVersion = ApiVersion.October25;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;

// Tracks the last URL registered so we only hit GraphQL when the tunnel rotates
let lastSyncedAppUrl: string | null = null;

// Call this from the admin layout loader so pixel settings stay current across dev restarts
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function syncPixelUrl(admin: any, shop: string): Promise<void> {
  const currentUrl = process.env.SHOPIFY_APP_URL;
  if (!currentUrl || currentUrl === lastSyncedAppUrl) return;

  const existing = await admin.graphql(GET_PIXEL);
  const { data } = await existing.json();
  const existingPixelId = data?.currentAppInstallation?.webPixel?.id;

  const pixelSettings = { appUrl: currentUrl, shop };

  if (existingPixelId) {
    await admin.graphql(UPDATE_PIXEL, {
      variables: { id: existingPixelId, input: { settings: pixelSettings } },
    });
  } else {
    await admin.graphql(CREATE_PIXEL, {
      variables: { input: { settings: pixelSettings } },
    });
  }

  lastSyncedAppUrl = currentUrl;
}
