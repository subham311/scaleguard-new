// @ts-check
import { join, dirname } from "path";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import express from "express";
import serveStatic from "serve-static";
import {
  BotActivityDetected,
  CookieNotFound,
  InvalidOAuthError,
  privacyTopics,
} from "@shopify/shopify-api";

import shopify from "./shopify.js";
import productCreator from "./product-creator.js";
import PrivacyWebhookHandlers from "./privacy.js";

import prisma from './backend/config/database.js';

// --- Old Backend Imports ---
import authRoutes from './backend/routes/auth.js';
import billingRoutes from './backend/routes/billing.js';
import customWebhookRoutes from './backend/routes/webhooks.js';
import apiRoutes from './backend/routes/api.js';
import jobRoutes from './backend/routes/jobs.js';
import healthRoutes from './backend/routes/health.js';
import diagnosticsRoutes from './backend/routes/diagnostics.js';
import { startCronWorker } from './backend/jobs/cronWorker.js';
import { startScheduler } from './backend/jobs/scheduler.js';
import { seedPricingPlans } from './backend/jobs/seedPricingPlans.js';
import { errorHandler, notFoundHandler } from './backend/middleware/errorHandler.js';
import { processDataSync } from './backend/jobs/processors/dataSync.js';
import { processAuditRun } from './backend/jobs/processors/auditEngine.js';

import dotenv from 'dotenv';

dotenv.config();
// ----------------------------

const PORT = parseInt(
  process.env.BACKEND_PORT || process.env.PORT || "3000",
  10
);

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const STATIC_PATH =
  process.env.NODE_ENV === "production"
    ? join(__dirname, "frontend", "dist")
    : join(__dirname, "frontend");

console.log('STATIC_PATH------------------------', STATIC_PATH);
console.log('ENVIRONMENT------------------------', process.env.NODE_ENV);

const app = express();

// Set up Shopify authentication and webhook handling
app.get(shopify.config.auth.path, shopify.auth.begin());
app.get(
  shopify.config.auth.callbackPath,
  async (req, res, next) => {
    try {
      // @shopify/shopify-app-express does not pass expiring: true by default,
      // which causes Shopify to return a non-expiring token that is rejected
      // with 403 Forbidden during webhook registration when token expiry is enforced.
      const callbackResponse = await shopify.api.auth.callback({
        rawRequest: req,
        rawResponse: res,
        expiring: true,
      });

      const session = callbackResponse.session;
      console.log(`[OAuth Sync] Callback hit for shop: ${session?.shop}`);
      if (session) {
        console.log(`[OAuth Sync] Session keys: ${Object.keys(session).join(', ')}`);
        await shopify.config.sessionStorage.storeSession(session);

        if (!session.isOnline) {
          try {
            const responsesByTopic = await shopify.api.webhooks.register({ session });
            for (const topic in responsesByTopic) {
              if (!Object.prototype.hasOwnProperty.call(responsesByTopic, topic)) {
                continue;
              }
              for (const response of responsesByTopic[topic]) {
                if (!response.success && !privacyTopics.includes(topic)) {
                  const result = response.result;
                  console.error(
                    `Failed to register ${topic} webhook for ${session.shop}:`,
                    result?.errors ? result.errors[0]?.message : JSON.stringify(result?.data)
                  );
                }
              }
            }
          } catch (webhookError) {
            console.error(
              `⚠️ [OAuth] Webhook registration warning for ${session.shop}:`,
              webhookError.message
            );
          }
        }

        res.locals.shopify = {
          ...res.locals.shopify,
          session,
        };

        if (session.accessToken) {
          // Trigger immediate data sync and audit for new installation / re-auth
          try {
            const shopRecord = await prisma.shop.findUnique({ where: { shopDomain: session.shop } });
            if (shopRecord) {
              console.log(`🚀 Triggering immediate initial sync for ${session.shop}`);
              processDataSync({ shopId: shopRecord.id })
                .then(() => processAuditRun({ shopId: shopRecord.id }))
                .catch(err => console.error(`❌ Immediate sync failed for ${session.shop}:`, err));
            }
          } catch (syncErr) {
            console.error(`❌ Error starting immediate sync:`, syncErr);
          }
        }
      } else {
        console.warn(`⚠️ [OAuth Sync] Session object is missing entirely!`);
      }

      return next();
    } catch (error) {
      console.error('❌ [OAuth] Callback failed with error:', error);
      if (error instanceof InvalidOAuthError) {
        return res.status(400).send(error.message);
      }
      if (error instanceof CookieNotFound) {
        return shopify.auth.begin()(req, res);
      }
      if (error instanceof BotActivityDetected) {
        return res.status(410).send(error.message);
      }
      return res.status(500).send(error.message);
    }
  },
  shopify.redirectToShopifyOrAppRoot()
);
app.post(
  shopify.config.webhooks.path,
  shopify.processWebhooks({ webhookHandlers: PrivacyWebhookHandlers })
);

// If you are adding routes outside of the /api path, remember to
// also add a proxy rule for them in web/frontend/vite.config.js

app.use("/api", shopify.validateAuthenticatedSession());

app.use(express.json());

app.get("/api/products/count", async (_req, res) => {
  const client = new shopify.api.clients.Graphql({
    session: res.locals.shopify.session,
  });

  const countData = await client.request(`
    query shopifyProductCount {
      productsCount {
        count
      }
    }
  `);

  res.status(200).send({ count: countData.data.productsCount.count });
});

app.post("/api/products", async (_req, res) => {
  let status = 200;
  let error = null;

  try {
    await productCreator(res.locals.shopify.session);
  } catch (e) {
    console.log(`Failed to process products/create: ${e.message}`);
    status = 500;
    error = e.message;
  }
  res.status(status).send({ success: status === 200, error });
});

// --- Old Backend Routes Mount ---
app.use('/v1/health', healthRoutes);
app.use('/v1/auth', authRoutes);
app.use('/v1/billing', billingRoutes);
app.use('/v1/webhooks', customWebhookRoutes);
app.use('/v1/api', apiRoutes);
app.use('/v1/jobs', jobRoutes);
app.use('/v1/diagnostics', diagnosticsRoutes);
// Error handlers for custom endpoints
// Error handlers for custom endpoints
app.use('/v1', notFoundHandler);
app.use('/v1', errorHandler);
// --------------------------------

app.use(shopify.cspHeaders());
app.use(serveStatic(STATIC_PATH, { index: false }));

app.use(shopify.ensureInstalledOnShop(), async (_req, res, _next) => {
  return res
    .status(200)
    .set("Content-Type", "text/html")
    .send(
      readFileSync(join(STATIC_PATH, "index.html"))
        .toString()
        .replace("%VITE_SHOPIFY_API_KEY%", process.env.SHOPIFY_API_KEY || "")
    );
});

app.listen(PORT, () => {
  console.log(`> Ready on http://localhost:${PORT}`);
  // Start database-backed cron worker
  try {
    startCronWorker();
    startScheduler();
    seedPricingPlans();
  } catch (error) {
    console.warn('⚠️  Failed to start background jobs:', error.message);
  }
});
