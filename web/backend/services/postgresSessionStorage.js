import { Session } from '@shopify/shopify-api';
import prisma from '../config/database.js';
import { decrypt } from '../utils/encryption.js';
import {
  getValidAccessToken,
  saveShopTokens,
  ReauthorizationRequiredError,
} from './tokenService.js';

/**
 * PostgreSQL-backed SessionStorage for @shopify/shopify-app-express.
 *
 * Replaces SQLiteSessionStorage which lacks refreshToken/refreshTokenExpires
 * columns (causing errors with expiring offline tokens) and is ephemeral
 * on containerized hosts like Railway.
 */
export class PostgresSessionStorage {
  constructor() {
    this.onlineSessions = new Map();
  }

  async storeSession(session) {
    if (!session) return false;

    if (session.isOnline) {
      this.onlineSessions.set(session.id, session);
      return true;
    }

    await saveShopTokens({
      shopDomain: session.shop,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken || null,
      expiresAt: session.expires || null,
      refreshTokenExpiresAt: session.refreshTokenExpires || null,
      scope: session.scope || '',
    });

    return true;
  }

  async loadSession(id) {
    if (!id) return undefined;

    if (!id.startsWith('offline_')) {
      return this.onlineSessions.get(id);
    }

    const shopDomain = id.slice('offline_'.length);
    if (!shopDomain) return undefined;

    const rows = await prisma.$queryRaw`
      SELECT id, "shopDomain", "accessToken", "refreshToken", "expiresAt", "refreshTokenExpiresAt", "scope", "isActive"
      FROM "Shop"
      WHERE "shopDomain" = ${shopDomain}
      LIMIT 1;
    `;
    let shopRecord = rows?.[0] || null;

    if (!shopRecord || !shopRecord.isActive || !shopRecord.accessToken) {
      return undefined;
    }

    let validAccessToken;
    try {
      validAccessToken = await getValidAccessToken(shopRecord);
    } catch (error) {
      if (error instanceof ReauthorizationRequiredError || error?.code === 'REAUTH_REQUIRED') {
        console.warn(`⚠️ [SessionStorage] ${shopDomain} requires re-authorization: ${error.message}`);
        return undefined;
      }
      console.warn(`⚠️ [SessionStorage] Failed to resolve valid token for ${shopDomain}: ${error.message}`);
      return undefined;
    }

    // Reload metadata if token was refreshed or migrated during getValidAccessToken
    const safetyMarginMs = 5 * 60 * 1000;
    const prevExpiry = shopRecord.expiresAt ? new Date(shopRecord.expiresAt).getTime() : null;
    const wasUpdated = !shopRecord.refreshToken || (prevExpiry !== null && prevExpiry - Date.now() <= safetyMarginMs);

    if (wasUpdated) {
      const refreshedRows = await prisma.$queryRaw`
        SELECT id, "shopDomain", "accessToken", "refreshToken", "expiresAt", "refreshTokenExpiresAt", "scope", "isActive"
        FROM "Shop"
        WHERE "shopDomain" = ${shopDomain}
        LIMIT 1;
      `;
      if (refreshedRows?.[0]) {
        shopRecord = refreshedRows[0];
      }
    }

    let decryptedRefreshToken;
    if (shopRecord.refreshToken) {
      try {
        decryptedRefreshToken = decrypt(shopRecord.refreshToken).trim();
      } catch {
        decryptedRefreshToken = undefined;
      }
    }

    return new Session({
      id,
      shop: shopRecord.shopDomain,
      state: '',
      isOnline: false,
      scope: shopRecord.scope || '',
      accessToken: validAccessToken,
      ...(shopRecord.expiresAt ? { expires: new Date(shopRecord.expiresAt) } : {}),
      ...(decryptedRefreshToken ? { refreshToken: decryptedRefreshToken } : {}),
      ...(shopRecord.refreshTokenExpiresAt
        ? { refreshTokenExpires: new Date(shopRecord.refreshTokenExpiresAt) }
        : {}),
    });
  }

  async deleteSession(id) {
    if (!id) return true;

    if (!id.startsWith('offline_')) {
      this.onlineSessions.delete(id);
      return true;
    }

    const shopDomain = id.slice('offline_'.length);
    if (shopDomain) {
      await prisma.$executeRaw`
        UPDATE "Shop"
        SET "isActive" = false,
            "uninstalledAt" = COALESCE("uninstalledAt", NOW()),
            "updatedAt" = NOW()
        WHERE "shopDomain" = ${shopDomain};
      `;
    }
    return true;
  }

  async deleteSessions(ids) {
    if (!Array.isArray(ids)) return true;
    for (const id of ids) {
      await this.deleteSession(id);
    }
    return true;
  }

  async findSessionsByShop(shop) {
    if (!shop) return [];
    const results = [];

    const offlineSession = await this.loadSession(`offline_${shop}`);
    if (offlineSession) {
      results.push(offlineSession);
    }

    for (const session of this.onlineSessions.values()) {
      if (session.shop === shop) {
        results.push(session);
      }
    }

    return results;
  }
}

