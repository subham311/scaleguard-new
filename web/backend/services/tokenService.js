import prisma from '../config/database.js';
import { encrypt, decrypt } from '../utils/encryption.js';

// In-memory concurrency locks per shop to prevent race conditions during token rotation
const activeRefreshLocks = new Map();

/**
 * Custom error thrown when a refresh token is expired or revoked by Shopify
 */
export class ReauthorizationRequiredError extends Error {
  constructor(shopDomain, details) {
    super(`Shop ${shopDomain} requires re-authorization: ${details}`);
    this.name = 'ReauthorizationRequiredError';
    this.shopDomain = shopDomain;
    this.code = 'REAUTH_REQUIRED';
  }
}

/**
 * Retrieves a valid, decrypted Admin API access token for a shop.
 * Automatically checks token expiration (with 5-minute safety threshold)
 * and refreshes the token pair if necessary.
 * 
 * @param {string|object} shopOrDomain - Shop domain, shop ID, or shop database object
 * @returns {Promise<string>} Valid, decrypted access token
 */
export async function getValidAccessToken(shopOrDomain) {
  const shopDomain = typeof shopOrDomain === 'string'
    ? (shopOrDomain.includes('.myshopify.com') ? shopOrDomain : null)
    : shopOrDomain?.shopDomain;

  // 1. Load the latest shop record from DB (including token lifecycle fields)
  let shopRecord = null;
  if (shopDomain) {
    const rows = await prisma.$queryRaw`
      SELECT id, "shopDomain", "accessToken", "refreshToken", "expiresAt", "refreshTokenExpiresAt", "isActive"
      FROM "Shop"
      WHERE "shopDomain" = ${shopDomain}
      LIMIT 1;
    `;
    shopRecord = rows?.[0] || null;
  } else if (typeof shopOrDomain === 'string') {
    const rows = await prisma.$queryRaw`
      SELECT id, "shopDomain", "accessToken", "refreshToken", "expiresAt", "refreshTokenExpiresAt", "isActive"
      FROM "Shop"
      WHERE id = ${shopOrDomain} OR "shopDomain" = ${shopOrDomain}
      LIMIT 1;
    `;
    shopRecord = rows?.[0] || null;
  } else if (shopOrDomain?.accessToken) {
    shopRecord = shopOrDomain;
  }

  if (!shopRecord || !shopRecord.accessToken) {
    throw new Error(`Shop record or access token not found for: ${JSON.stringify(shopOrDomain)}`);
  }

  const targetDomain = shopRecord.shopDomain;

  // 2. Check if an active refresh lock is currently running for this shop
  if (activeRefreshLocks.has(targetDomain)) {
    console.log(`⏳ [TokenService] Token refresh already in progress for ${targetDomain}, awaiting active promise...`);
    return await activeRefreshLocks.get(targetDomain);
  }

  // 3. Evaluate token expiration
  // If the shop only has a legacy non-expiring offline token (no refreshToken stored),
  // attempt to auto-migrate it via Shopify's Token Exchange (migrateToExpiringToken).
  if (!shopRecord.refreshToken) {
    console.log(`🔄 [TokenService] Shop ${targetDomain} has legacy non-expiring token. Attempting automatic migration to expiring token...`);
    try {
      const { default: shopify } = await import('../config/shopify.js');
      const decryptedToken = decrypt(shopRecord.accessToken).trim();
      
      const migrationResult = await shopify.auth.migrateToExpiringToken({
        shop: targetDomain,
        nonExpiringOfflineAccessToken: decryptedToken,
      });

      if (migrationResult?.session?.accessToken) {
        console.log(`✅ [TokenService] Successfully auto-migrated ${targetDomain} to expiring token.`);
        await saveShopTokens({
          shopDomain: targetDomain,
          accessToken: migrationResult.session.accessToken,
          refreshToken: migrationResult.session.refreshToken || null,
          expiresAt: migrationResult.session.expires || null,
          refreshTokenExpiresAt: migrationResult.session.refreshTokenExpires || null,
          scope: migrationResult.session.scope || shopRecord.scope || '',
        });
        return migrationResult.session.accessToken;
      }
    } catch (migrationErr) {
      console.warn(`⚠️ [TokenService] Automatic token exchange failed for ${targetDomain}:`, migrationErr.message);
      const statusCode = migrationErr?.response?.code || migrationErr?.statusCode;
      const errBody = JSON.stringify(migrationErr?.response?.body || '');
      if (statusCode === 400 || statusCode === 401 || statusCode === 403 || errBody.includes('invalid_subject_token')) {
        await prisma.$executeRaw`
          UPDATE "Shop"
          SET "isActive" = false,
              "updatedAt" = NOW()
          WHERE "shopDomain" = ${targetDomain};
        `.catch(() => {});
      }
      // Non-expiring tokens are no longer accepted on the Admin API by Shopify.
      // If Shopify rejected the exchange (invalid_subject_token), the store must re-authorize via OAuth.
      throw new ReauthorizationRequiredError(
        targetDomain,
        'Non-expiring access tokens are no longer accepted by Shopify. Please re-authorize the app in Shopify Admin.'
      );
    }
  }

  // A token is considered expiring if expiresAt is set and within 5 minutes of expiration
  const safetyMarginMs = 5 * 60 * 1000; // 5 minutes
  const now = Date.now();
  const expiresAt = shopRecord.expiresAt ? new Date(shopRecord.expiresAt).getTime() : null;
  const isExpiringSoon = expiresAt !== null && (expiresAt - now) <= safetyMarginMs;

  if (!isExpiringSoon) {
    // Token is an active expiring token and still comfortably valid
    return decrypt(shopRecord.accessToken).trim();
  }

  // 4. Token is expiring or expired - must refresh
  console.log(`🔄 [TokenService] Access token for ${targetDomain} is expired or expiring soon (expiresAt: ${shopRecord.expiresAt}). Initiating refresh...`);

  // 5. Execute refresh with concurrency guard
  const refreshPromise = (async () => {
    try {
      const decryptedRefreshToken = decrypt(shopRecord.refreshToken).trim();
      
      // Check refresh token expiration (90 days)
      if (shopRecord.refreshTokenExpiresAt) {
        const refreshExpiry = new Date(shopRecord.refreshTokenExpiresAt).getTime();
        if (now >= refreshExpiry) {
          throw new ReauthorizationRequiredError(
            targetDomain,
            'Refresh token has expired (past 90-day window). Merchant must re-install or re-open the app.'
          );
        }
      }

      const apiKey = process.env.SHOPIFY_API_KEY?.trim();
      const apiSecret = process.env.SHOPIFY_API_SECRET?.trim();

      if (!apiKey || !apiSecret) {
        throw new Error('SHOPIFY_API_KEY or SHOPIFY_API_SECRET missing in environment');
      }

      // Call Shopify's OAuth access_token endpoint with grant_type: refresh_token
      const tokenEndpoint = `https://${targetDomain}/admin/oauth/access_token`;
      const response = await fetch(tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
        },
        body: JSON.stringify({
          client_id: apiKey,
          client_secret: apiSecret,
          refresh_token: decryptedRefreshToken,
          grant_type: 'refresh_token',
        }),
      });

      const responseBody = await response.json().catch(() => ({}));

      if (!response.ok) {
        console.error(`❌ [TokenService] Failed to refresh token for ${targetDomain}:`, responseBody);
        
        // Check for invalid_grant (revoked or expired refresh token)
        if (response.status === 400 || responseBody.error === 'invalid_grant') {
          await prisma.$executeRaw`
            UPDATE "Shop"
            SET "isActive" = false
            WHERE "shopDomain" = ${targetDomain};
          `;
          throw new ReauthorizationRequiredError(
            targetDomain,
            responseBody.error_description || 'Invalid refresh token (app may have been uninstalled or revoked).'
          );
        }

        throw new Error(`Shopify token refresh failed with HTTP ${response.status}: ${JSON.stringify(responseBody)}`);
      }

      const {
        access_token: newAccessToken,
        refresh_token: newRefreshToken,
        expires_in: expiresIn,
        refresh_token_expires_in: refreshTokenExpiresIn,
        scope: newScope,
      } = responseBody;

      if (!newAccessToken) {
        throw new Error(`Shopify token refresh response did not contain access_token: ${JSON.stringify(responseBody)}`);
      }

      // Calculate new expiry dates
      const newExpiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;
      const newRefreshTokenExpiresAt = refreshTokenExpiresIn
        ? new Date(Date.now() + refreshTokenExpiresIn * 1000)
        : null;

      // Encrypt new credentials
      const encryptedAccessToken = encrypt(newAccessToken);
      const encryptedRefreshToken = newRefreshToken ? encrypt(newRefreshToken) : shopRecord.refreshToken;

      // Atomically persist rotated credentials into PostgreSQL
      await prisma.$executeRaw`
        UPDATE "Shop"
        SET "accessToken" = ${encryptedAccessToken},
            "refreshToken" = ${encryptedRefreshToken},
            "expiresAt" = ${newExpiresAt},
            "refreshTokenExpiresAt" = ${newRefreshTokenExpiresAt},
            "isActive" = true
        WHERE "shopDomain" = ${targetDomain};
      `;

      console.log(`✅ [TokenService] Successfully rotated tokens for ${targetDomain}. New expiresAt: ${newExpiresAt?.toISOString()}`);
      return newAccessToken;
    } finally {
      activeRefreshLocks.delete(targetDomain);
    }
  })();

  activeRefreshLocks.set(targetDomain, refreshPromise);
  return await refreshPromise;
}

/**
 * Manually update/store tokens for a shop (e.g. from OAuth callback or reinstall).
 * 
 * @param {object} params
 * @param {string} params.shopDomain
 * @param {string} params.accessToken - Plaintext access token
 * @param {string} [params.refreshToken] - Plaintext refresh token (if expiring tokens active)
 * @param {Date|number} [params.expiresAt] - Access token expiry date or timestamp
 * @param {Date|number} [params.refreshTokenExpiresAt] - Refresh token expiry date or timestamp
 * @param {string} [params.scope]
 */
export async function saveShopTokens({
  shopDomain,
  accessToken,
  refreshToken,
  expiresAt,
  refreshTokenExpiresAt,
  scope = '',
}) {
  if (!shopDomain || !accessToken) {
    throw new Error('shopDomain and accessToken are required to saveShopTokens');
  }

  const encryptedAccessToken = encrypt(accessToken.trim());
  const encryptedRefreshToken = refreshToken ? encrypt(refreshToken.trim()) : null;

  const expDate = expiresAt ? new Date(expiresAt) : null;
  const refreshExpDate = refreshTokenExpiresAt ? new Date(refreshTokenExpiresAt) : null;

  // Use PostgreSQL UPSERT query
  await prisma.$executeRaw`
    INSERT INTO "Shop" ("id", "shopDomain", "accessToken", "refreshToken", "expiresAt", "refreshTokenExpiresAt", "scope", "isActive", "installedAt", "createdAt", "updatedAt")
    VALUES (
      gen_random_uuid(),
      ${shopDomain},
      ${encryptedAccessToken},
      ${encryptedRefreshToken},
      ${expDate},
      ${refreshExpDate},
      ${scope},
      true,
      NOW(),
      NOW(),
      NOW()
    )
    ON CONFLICT ("shopDomain") DO UPDATE SET
      "accessToken" = ${encryptedAccessToken},
      "refreshToken" = COALESCE(${encryptedRefreshToken}, "Shop"."refreshToken"),
      "expiresAt" = ${expDate},
      "refreshTokenExpiresAt" = COALESCE(${refreshExpDate}, "Shop"."refreshTokenExpiresAt"),
      "scope" = ${scope},
      "isActive" = true,
      "uninstalledAt" = NULL,
      "updatedAt" = NOW();
  `;

  console.log(`✅ [TokenService] Persisted tokens for ${shopDomain} (hasRefreshToken: ${Boolean(refreshToken)}, expiresAt: ${expDate?.toISOString() || 'none'})`);
}

