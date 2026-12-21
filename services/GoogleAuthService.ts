import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import logger from '@reactory/server-core/logging';
import { OAuth2Client } from 'google-auth-library';
import crypto from 'crypto';
import { GoogleToken } from '../models/GoogleToken';
import { GoogleWebhookChannel } from '../models/GoogleWebhookChannel';
import { GoogleSyncState } from '../models/GoogleSyncState';
import {
  GoogleConnectionStatus,
  IGoogleConnection,
  IGoogleAuthUrlOptions,
  IGoogleConnectionStatusOptions,
  IGoogleDisconnectResult,
} from '../types/google.types';
import {
  encryptToken,
  decryptToken,
  generateEncryptionSalt,
} from '../utils/token-encryption';
import {
  getMissingScopes,
  getServiceAccess,
  resolveRequestedScopes,
} from '../utils/scope-helpers';
import { isGrantRejected } from '../utils/error-mapper';
import { normaliseReturnPath } from '../utils/return-path';
import { IUserAccessToken, UserOAuth2Client } from '../utils/user-oauth-client';

const AUTH_CACHE_TTL_SECONDS = 300; // 5 minutes
const STATE_CACHE_TTL_SECONDS = 600; // 10 minutes

/**
 * A connection check (`getConnectionStatus` with `verify`) asks Google again
 * only when the grant was last confirmed longer ago than this.
 */
export const GRANT_CHECK_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Google OAuth 2.0 Authentication and Token Management Service
 */
@service({
  id: 'google.GoogleAuthService@1.0.0',
  name: 'GoogleAuthService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google OAuth 2.0 authentication and token management',
  serviceType: 'authentication',
  lifeCycle: 'singleton',
  dependencies: [
    { id: 'core.UserService@1.0.0', alias: 'userService' },
    { id: 'core.RedisService@1.0.0', alias: 'redisService' },
  ],
})
class GoogleAuthService implements Reactory.Service.IReactoryService {
  name: string = 'GoogleAuthService';
  nameSpace: string = 'google';
  version: string = '1.0.0';
  context: Reactory.Server.IReactoryContext;

  private oauth2Client: OAuth2Client;

  constructor(
    _props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext
  ) {
    this.context = context;
    this.oauth2Client = new OAuth2Client({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      redirectUri: process.env.GOOGLE_REDIRECT_URI,
    });
  }

  private _redisService: any;
  private _userService: any;

  private get redisService(): any {
    return this._redisService || this.context.getService('core.RedisService@1.0.0');
  }

  // Bound by the Reactory service container from the `redisService` dependency alias.
  setRedisService(service: any): void {
    this._redisService = service;
  }

  private get userService(): any {
    return this._userService || this.context.getService('core.UserService@1.0.0');
  }

  // Bound by the Reactory service container from the `userService` dependency alias.
  setUserService(service: any): void {
    this._userService = service;
  }

  private get auditService(): any {
    return this.context.getService('google.GoogleAuditService@1.0.0');
  }

  private get encryptionKey(): string {
    const key = process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;
    if (!key) {
      throw new Error('GOOGLE_TOKEN_ENCRYPTION_KEY environment variable is not set');
    }
    return key;
  }

  private stateCacheKey(state: string): string {
    return `google:oauth:state:${state}`;
  }

  private tokenCacheKey(userId: string): string {
    return `google:token:${userId}`;
  }

  /**
   * Generate a Google OAuth authorization URL for the given user.
   *
   * `services` are service keys (gmail, calendar, drive, docs, sheets,
   * contacts, tasks and their `_readonly` variants) or the scope URLs they
   * contain; see resolveRequestedScopes. An unknown entry throws
   * GOOGLE_UNKNOWN_SCOPE. An empty list asks for the profile scopes only.
   *
   * `options.returnTo` is the client page the callback sends the user back to,
   * with `google=connected|error` added (see utils/return-path). It must be a
   * path on the client application; anything else throws
   * GOOGLE_INVALID_RETURN_PATH.
   */
  async getAuthorizationUrl(
    userId: string,
    services: string[] = [],
    options: IGoogleAuthUrlOptions = {},
  ): Promise<string> {
    const scopes = resolveRequestedScopes(services);
    return this.buildAuthorizationUrl(userId, scopes, normaliseReturnPath(options.returnTo));
  }

  /** Mint the consent URL for scope URLs that have already been resolved. */
  private async buildAuthorizationUrl(
    userId: string,
    scopes: string[],
    returnTo?: string,
  ): Promise<string> {
    const nonce = crypto.randomBytes(16).toString('hex');
    const stateData = JSON.stringify({ userId, scopes, nonce, ...(returnTo ? { returnTo } : {}) });
    const stateKey = crypto.createHash('sha256').update(stateData).digest('hex').substring(0, 32);

    await this.redisService.set(
      this.stateCacheKey(stateKey),
      stateData,
      STATE_CACHE_TTL_SECONDS
    );

    const url = this.oauth2Client.generateAuthUrl({
      access_type: 'offline',
      scope: scopes,
      state: stateKey,
      prompt: 'consent',
      include_granted_scopes: true,
    });

    return url;
  }

  /**
   * The client page a pending consent should return to, read from its OAuth
   * state without using the state up. Undefined when the state is unknown or
   * expired, names no page, or names one that is no longer acceptable. Never
   * throws: the callback still has to redirect somewhere.
   */
  async getAuthStateReturnPath(state: string): Promise<string | undefined> {
    if (!state) return undefined;
    try {
      const stateRaw = await this.redisService.get(this.stateCacheKey(state));
      if (!stateRaw) return undefined;
      const { returnTo } = JSON.parse(stateRaw);
      return normaliseReturnPath(returnTo);
    } catch (err) {
      logger.debug('Could not read the return path from a Google OAuth state', err);
      return undefined;
    }
  }

  /**
   * Handle the OAuth callback, exchange code for tokens, encrypt and store them.
   */
  async handleAuthCallback(code: string, state: string): Promise<any> {
    const stateRaw = await this.redisService.get(this.stateCacheKey(state));
    if (!stateRaw) {
      throw new Error('Invalid or expired OAuth state parameter');
    }

    const stateData = JSON.parse(stateRaw);
    const { userId } = stateData;

    const { tokens } = await this.oauth2Client.getToken(code);

    if (!tokens.access_token || !tokens.refresh_token) {
      throw new Error('Google OAuth did not return required tokens');
    }

    const salt = generateEncryptionSalt();
    const key = this.encryptionKey;

    const accessTokenEncrypted = encryptToken(tokens.access_token, key, salt);
    const refreshTokenEncrypted = encryptToken(tokens.refresh_token, key, salt);
    const expiry = tokens.expiry_date
      ? new Date(tokens.expiry_date)
      : new Date(Date.now() + 3600 * 1000);

    // Get user info to store Google email
    this.oauth2Client.setCredentials(tokens);
    let googleEmail = '';
    let googleUserId = '';
    try {
      const { google } = await import('googleapis');
      const oauth2 = google.oauth2({ version: 'v2', auth: this.oauth2Client });
      const userInfo = await oauth2.userinfo.get();
      googleEmail = userInfo.data.email || '';
      googleUserId = userInfo.data.id || '';
    } catch (err) {
      logger.warn('Could not fetch Google user info during auth callback:', err);
    }

    const tokenRecord = await GoogleToken.findOneAndUpdate(
      { userId },
      {
        $set: {
          userId,
          accessTokenEncrypted,
          refreshTokenEncrypted,
          accessTokenExpiry: expiry,
          grantedScopes: tokens.scope ? tokens.scope.split(' ') : stateData.scopes,
          googleEmail,
          googleUserId,
          encryptionSalt: salt,
          connectedAt: new Date(),
          lastRefreshedAt: new Date(),
        },
        // Clear a revocation left by an older disconnect, which kept the record,
        // and a refresh Google rejected: this consent replaces both. It has to
        // be an explicit $unset: Mongoose drops `field: undefined` from an
        // update, so the record kept its old state after reconnecting.
        $unset: { revokedAt: 1, refreshFailedAt: 1, refreshFailureReason: 1 },
      },
      { upsert: true, new: true }
    );

    // Delete state from cache
    await this.redisService.del(this.stateCacheKey(state)).catch(() => {});
    // Drop the access token cached for the old grant: getToken would keep
    // serving it until it expired, and Google may already reject it.
    await this.redisService.del(this.tokenCacheKey(String(userId))).catch(() => {});

    await this.auditService?.logAuthEvent(userId, 'connect', { googleEmail });

    return tokenRecord;
  }

  /**
   * Refresh the access token for a user.
   *
   * When Google rejects the refresh token (`invalid_grant`), the record is
   * marked with `refreshFailedAt` and GOOGLE_RECONNECT_REQUIRED is thrown; from
   * then on the record is not used until the user reconnects, so tool calls
   * fail fast instead of asking Google again. Other failures are thrown as they
   * are and mark nothing.
   */
  async refreshAccessToken(userId: string): Promise<any> {
    const tokenRecord = await GoogleToken.findOne({ userId });
    if (!tokenRecord) {
      throw new Error(`No Google token found for user ${userId}`);
    }
    if (tokenRecord.revokedAt) {
      throw this.revokedError(userId);
    }
    if (tokenRecord.refreshFailedAt) {
      throw this.reconnectError(userId, tokenRecord.refreshFailureReason);
    }

    const key = this.encryptionKey;
    const refreshToken = decryptToken(
      tokenRecord.refreshTokenEncrypted,
      key,
      tokenRecord.encryptionSalt
    );

    const client = new OAuth2Client({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      redirectUri: process.env.GOOGLE_REDIRECT_URI,
    });
    client.setCredentials({ refresh_token: refreshToken });

    let credentials: any;
    try {
      ({ credentials } = await client.refreshAccessToken());
    } catch (err) {
      if (!isGrantRejected(err)) throw err;
      await this.recordRejectedRefresh(userId, tokenRecord, 'invalid_grant');
      throw this.reconnectError(userId, 'invalid_grant');
    }

    if (!credentials.access_token) {
      throw new Error('Token refresh did not return a new access token');
    }

    const newEncrypted = encryptToken(credentials.access_token, key, tokenRecord.encryptionSalt);
    const newExpiry = credentials.expiry_date
      ? new Date(credentials.expiry_date)
      : new Date(Date.now() + 3600 * 1000);

    tokenRecord.accessTokenEncrypted = newEncrypted;
    tokenRecord.accessTokenExpiry = newExpiry;
    tokenRecord.lastRefreshedAt = new Date();
    await tokenRecord.save();

    // Update Redis cache
    const cacheKey = this.tokenCacheKey(String(userId));
    const ttlMs = newExpiry.getTime() - Date.now() - 60000; // 1 min buffer
    if (ttlMs > 0) {
      await this.redisService
        .set(cacheKey, JSON.stringify({ accessToken: credentials.access_token, expiresAt: newExpiry }), Math.floor(ttlMs / 1000))
        .catch(() => {});
    }

    await this.auditService?.logAuthEvent(String(userId), 'refresh', {});

    return tokenRecord;
  }

  /**
   * Get a valid (and decrypted) access token for a user.
   * Checks Redis cache first, then DB, and refreshes if expired.
   */
  async getToken(userId: string): Promise<{ accessToken: string; expiresAt: Date }> {
    const cacheKey = this.tokenCacheKey(userId);

    try {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed.accessToken && new Date(parsed.expiresAt) > new Date()) {
          return { accessToken: parsed.accessToken, expiresAt: new Date(parsed.expiresAt) };
        }
      }
    } catch {
      // Cache miss or parse error — fall through to DB
    }

    const tokenRecord = await GoogleToken.findOne({ userId });
    if (!tokenRecord) {
      throw Object.assign(new Error(`Google account not connected for user ${userId}`), {
        code: 'GOOGLE_NOT_CONNECTED',
      });
    }
    // A record with revokedAt was left by an older disconnect that kept the
    // encrypted tokens. Never use them: the refresh token may still be live at
    // Google if that disconnect could not revoke it.
    if (tokenRecord.revokedAt) {
      throw this.revokedError(userId);
    }
    if (tokenRecord.refreshFailedAt) {
      throw this.reconnectError(userId, tokenRecord.refreshFailureReason);
    }

    const key = this.encryptionKey;
    const now = new Date();
    const bufferMs = 60 * 1000;

    let accessToken: string;
    let expiresAt: Date;

    if (tokenRecord.accessTokenExpiry <= new Date(now.getTime() + bufferMs)) {
      // Token expired or about to expire — refresh
      const updated = await this.refreshAccessToken(userId);
      const freshToken = decryptToken(updated.accessTokenEncrypted, key, updated.encryptionSalt);
      accessToken = freshToken;
      expiresAt = updated.accessTokenExpiry;
    } else {
      accessToken = decryptToken(
        tokenRecord.accessTokenEncrypted,
        key,
        tokenRecord.encryptionSalt
      );
      expiresAt = tokenRecord.accessTokenExpiry;
    }

    // Cache with TTL
    const ttlMs = expiresAt.getTime() - Date.now() - 60000;
    if (ttlMs > 0) {
      await this.redisService
        .set(cacheKey, JSON.stringify({ accessToken, expiresAt }), Math.floor(ttlMs / 1000))
        .catch(() => {});
    }

    return { accessToken, expiresAt };
  }

  /**
   * Check if a user has a usable Google token: stored, not revoked, and not
   * rejected by Google on refresh. Does not call Google.
   */
  async hasValidToken(userId: string): Promise<boolean> {
    try {
      const tokenRecord = await GoogleToken.findOne({ userId });
      if (!tokenRecord || tokenRecord.revokedAt || tokenRecord.refreshFailedAt) return false;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get the list of scopes granted by the user's token.
   */
  async getGrantedScopes(userId: string): Promise<string[]> {
    const tokenRecord = await GoogleToken.findOne({ userId });
    return tokenRecord?.grantedScopes || [];
  }

  /**
   * Get the current connection status for a user.
   *
   * - DISCONNECTED: nothing stored.
   * - CONNECTED: stored and usable. An access token past its hour is still
   *   CONNECTED: the next call refreshes it.
   * - TOKEN_EXPIRED: Google rejected the refresh token; the user must
   *   reconnect (`needsReconnect`, `reconnectReason`).
   * - REVOKED: a record left by an older disconnect; the user must reconnect.
   * - PARTIAL_ACCESS: usable, but missing scopes that `options.services` needs
   *   (`missingScopes`).
   *
   * Without `verify` this reads only the database, so a connection whose grant
   * was removed at Google reads CONNECTED until a refresh is tried. With
   * `verify`, the grant is checked at Google first (see `confirmGrant`), so a
   * grant Google no longer honours reads TOKEN_EXPIRED.
   */
  async getConnectionStatus(
    userId: string,
    options: IGoogleConnectionStatusOptions = {},
  ): Promise<IGoogleConnection> {
    // Resolve first: an unknown service name is the caller's error, not a status.
    const requiredScopes = options.services?.length
      ? resolveRequestedScopes(options.services, { includeProfile: false })
      : [];

    if (options.verify) {
      await this.confirmGrant(userId);
    }

    const tokenRecord = await GoogleToken.findOne({ userId });

    if (!tokenRecord) {
      return {
        userId,
        status: GoogleConnectionStatus.DISCONNECTED,
        grantedScopes: [],
        needsReconnect: false,
        missingScopes: requiredScopes,
        services: getServiceAccess([]),
      };
    }

    const grantedScopes: string[] = tokenRecord.grantedScopes || [];
    const base = {
      userId,
      googleEmail: tokenRecord.googleEmail,
      grantedScopes,
      connectedAt: tokenRecord.connectedAt,
      lastRefreshedAt: tokenRecord.lastRefreshedAt,
      expiresAt: tokenRecord.accessTokenExpiry,
      missingScopes: getMissingScopes(grantedScopes, requiredScopes),
      services: getServiceAccess(grantedScopes),
    };

    if (tokenRecord.revokedAt) {
      return {
        ...base,
        status: GoogleConnectionStatus.REVOKED,
        needsReconnect: true,
        reconnectReason: 'revoked',
      };
    }

    if (tokenRecord.refreshFailedAt) {
      return {
        ...base,
        status: GoogleConnectionStatus.TOKEN_EXPIRED,
        needsReconnect: true,
        reconnectReason: tokenRecord.refreshFailureReason || 'invalid_grant',
        refreshFailedAt: tokenRecord.refreshFailedAt,
      };
    }

    return {
      ...base,
      status: base.missingScopes.length > 0
        ? GoogleConnectionStatus.PARTIAL_ACCESS
        : GoogleConnectionStatus.CONNECTED,
      needsReconnect: false,
    };
  }

  /**
   * Check the stored grant at Google by refreshing the access token. A grant
   * the user removed at Google, and a refresh token Google stopped honouring
   * while the access token still works (after a password change on a grant
   * with Gmail scopes, or seven days after consent for an app in testing),
   * both fail the refresh, which `refreshAccessToken` records. The access
   * token alone cannot show the second case.
   *
   * Skipped when the grant was confirmed (connected or refreshed) in the last
   * `GRANT_CHECK_INTERVAL_MS` and the access token is not due, so repeated
   * checks do not each ask Google. Never throws: a missing record, a network
   * error or anything but a rejected grant leaves the status as stored.
   */
  private async confirmGrant(userId: string): Promise<void> {
    try {
      const tokenRecord: any = await GoogleToken.findOne({ userId });
      if (!tokenRecord || tokenRecord.revokedAt || tokenRecord.refreshFailedAt) return;

      const now = Date.now();
      const timeOf = (value: any) => (value ? new Date(value).getTime() || 0 : 0);
      const confirmedAt = Math.max(timeOf(tokenRecord.lastRefreshedAt), timeOf(tokenRecord.connectedAt));
      const due = timeOf(tokenRecord.accessTokenExpiry) <= now + 60 * 1000;
      if (!due && now - confirmedAt < GRANT_CHECK_INTERVAL_MS) return;

      await this.refreshAccessToken(userId);
    } catch (err) {
      // A rejected grant is recorded on the record by refreshAccessToken and
      // read by the caller; anything else leaves the status as stored.
      logger.debug(`Google connection check for ${userId} failed:`, err);
    }
  }

  /**
   * Mark the stored grant as rejected by Google. Only marks the record if it
   * still holds the refresh token that was rejected, so a reconnect that lands
   * meanwhile is not marked. Never throws: the caller is already failing.
   */
  private async recordRejectedRefresh(userId: string, tokenRecord: any, reason: string): Promise<void> {
    try {
      await GoogleToken.updateOne(
        { userId, refreshTokenEncrypted: tokenRecord.refreshTokenEncrypted },
        { $set: { refreshFailedAt: new Date(), refreshFailureReason: reason } },
      );
    } catch (err) {
      logger.warn(`Could not record the rejected Google refresh for ${userId}:`, err);
    }
    await this.redisService?.del(this.tokenCacheKey(userId)).catch(() => {});
    try {
      await this.auditService?.logAuthEvent(userId, 'refresh_rejected', { reason });
    } catch (err) {
      logger.warn(`Could not audit the rejected Google refresh for ${userId}:`, err);
    }
  }

  private reconnectError(userId: string, reason?: string): Error {
    return Object.assign(
      new Error(
        `Google rejected the stored credentials for user ${userId} (${reason || 'invalid_grant'}); ` +
          'the user must reconnect their Google account',
      ),
      { code: 'GOOGLE_RECONNECT_REQUIRED', reason: reason || 'invalid_grant' },
    );
  }

  private revokedError(userId: string): Error {
    return Object.assign(
      new Error(`Google access was revoked for user ${userId}; reconnect the Google account to continue`),
      { code: 'GOOGLE_NOT_CONNECTED' },
    );
  }

  /**
   * Stop the user's active, unexpired push channels at Google: the Gmail
   * mailbox watch (one users.stop ends it) and each Calendar channel
   * (channels.stop). Called before the grant is revoked, because stopping
   * needs working credentials; without it Google keeps sending notifications
   * until each channel expires. A channel Google no longer knows (404) counts
   * as stopped. Never throws; returns how many were stopped and how many were
   * not.
   */
  private async stopPushChannelsAtGoogle(userId: string): Promise<{ stopped: number; notStopped: number }> {
    const result = { stopped: 0, notStopped: 0 };

    let channels: any[];
    try {
      const found: any = await GoogleWebhookChannel.find({ userId, active: true });
      const now = Date.now();
      channels = (Array.isArray(found) ? found : []).filter(
        (channel: any) => !(channel?.expiration && new Date(channel.expiration).getTime() <= now),
      );
    } catch (err) {
      logger.warn(`Google disconnect for ${userId}: could not read push channels`, err);
      return result;
    }
    if (channels.length === 0) return result;

    let gmail: any;
    let calendar: any;
    try {
      const auth = await this.getAuthorizedClient(userId);
      const { google } = await import('googleapis');
      gmail = google.gmail({ version: 'v1', auth });
      calendar = google.calendar({ version: 'v3', auth });
    } catch (err) {
      logger.warn(`Google disconnect for ${userId}: cannot stop push channels without usable credentials`, err);
      result.notStopped = channels.length;
      return result;
    }

    const stop = async (count: number, what: string, work: () => Promise<unknown>) => {
      try {
        await work();
        result.stopped += count;
      } catch (err: any) {
        if (Number(err?.response?.status ?? err?.code) === 404) {
          result.stopped += count;
        } else {
          result.notStopped += count;
          logger.warn(`Google disconnect for ${userId}: could not stop ${what}`, err);
        }
      }
    };

    const gmailChannels = channels.filter((channel) => channel.service === 'gmail');
    if (gmailChannels.length > 0) {
      await stop(gmailChannels.length, 'the Gmail mailbox watch', () => gmail.users.stop({ userId: 'me' }));
    }
    for (const channel of channels.filter((c) => c.service === 'calendar')) {
      await stop(1, `Calendar channel ${channel.channelId}`, () =>
        calendar.channels.stop({ requestBody: { id: channel.channelId, resourceId: channel.resourceId } }),
      );
    }
    return result;
  }

  /**
   * Revoke the user's grant at Google. Tries the refresh token first: it
   * outlives the access token, and revoking it ends the whole grant. Falls back
   * to the access token, which only works while that token is unexpired.
   * Returns whether Google accepted either revocation; never throws.
   */
  private async revokeGrantAtGoogle(tokenRecord: any): Promise<boolean> {
    let key: string;
    try {
      key = this.encryptionKey;
    } catch (err) {
      logger.warn('Cannot revoke Google grant: token encryption key is not set', err);
      return false;
    }

    const candidates: Array<[string, string]> = [
      ['refresh', tokenRecord.refreshTokenEncrypted],
      ['access', tokenRecord.accessTokenEncrypted],
    ];

    for (const [kind, encrypted] of candidates) {
      if (!encrypted) continue;
      try {
        const token = decryptToken(encrypted, key, tokenRecord.encryptionSalt);
        await new OAuth2Client().revokeToken(token);
        return true;
      } catch (err) {
        logger.warn(`Google rejected revoking the ${kind} token:`, err);
      }
    }
    return false;
  }

  /**
   * Disconnect the user's Google account.
   *
   * Stops the user's push channels at Google first, while the credentials
   * still work, then revokes the grant at Google and deletes the stored
   * credentials whether or not Google accepted the revocation, so this server
   * can no longer act for the user. Also clears the cached access token, the
   * sync cursors (they belong to the Google account being disconnected) and
   * deactivates the channel records. Audit logs are kept. Safe to call when
   * nothing is connected.
   */
  async revokeAccess(userId: string): Promise<IGoogleDisconnectResult> {
    const tokenRecord = await GoogleToken.findOne({ userId });
    const googleEmail = tokenRecord?.googleEmail || undefined;

    const pushChannels = tokenRecord
      ? await this.stopPushChannelsAtGoogle(userId)
      : { stopped: 0, notStopped: 0 };

    const revokedAtGoogle = tokenRecord
      ? await this.revokeGrantAtGoogle(tokenRecord)
      : false;

    const deleted: any = await GoogleToken.deleteMany({ userId });
    const removed = Boolean(tokenRecord) || (deleted?.deletedCount ?? 0) > 0;

    // Cleared after the delete, so a request that read the record just before
    // it went cannot leave a token behind for longer than this call.
    await this.redisService.del(this.tokenCacheKey(userId)).catch(() => {});

    // The credentials are gone at this point; a failure below must not make
    // the caller think the disconnect failed.
    const bestEffort = async (what: string, work: () => Promise<unknown>) => {
      try {
        await work();
      } catch (err) {
        logger.warn(`Google disconnect for ${userId}: could not ${what}`, err);
      }
    };
    await bestEffort('delete sync state', () => GoogleSyncState.deleteMany({ userId }) as any);
    await bestEffort('deactivate push channels', () =>
      GoogleWebhookChannel.updateMany({ userId }, { active: false }) as any,
    );
    await bestEffort('write the audit entry', () =>
      this.auditService?.logAuthEvent(userId, 'revoke', { googleEmail, removed, revokedAtGoogle, pushChannels }),
    );

    return { userId, removed, revokedAtGoogle, googleEmail };
  }

  /**
   * Generate a URL that asks for the scopes of `services` on top of what the
   * user already granted. Takes the same entries as getAuthorizationUrl.
   *
   * This used to pass the combined scope URLs back into getAuthorizationUrl,
   * which reads its argument as service names: none matched, so the consent
   * screen asked for the profile only. The URL is now built from scope URLs
   * directly.
   */
  async requestAdditionalScopes(
    userId: string,
    services: string[],
    options: IGoogleAuthUrlOptions = {},
  ): Promise<string> {
    const requestedScopes = resolveRequestedScopes(services);
    const returnTo = normaliseReturnPath(options.returnTo);
    const existingScopes = await this.getGrantedScopes(userId);
    const combinedScopes = Array.from(new Set([...existingScopes, ...requestedScopes]));
    return this.buildAuthorizationUrl(userId, combinedScopes, returnTo);
  }

  /**
   * Google answered 401 to a request made with an access token that had not
   * expired (access removed at Google, token revoked). Drop the token from the
   * cache and the record, then refresh at once: a grant Google rejects is
   * recorded by `refreshAccessToken` and thrown as GOOGLE_RECONNECT_REQUIRED.
   * When another request has already replaced the token, that one is returned
   * and Google is not asked again.
   */
  private async recoverRejectedAccessToken(userId: string, rejectedAccessToken: string): Promise<IUserAccessToken> {
    await this.redisService?.del(this.tokenCacheKey(userId)).catch(() => {});

    const tokenRecord = await GoogleToken.findOne({ userId });
    if (!tokenRecord) {
      throw Object.assign(new Error(`Google account not connected for user ${userId}`), {
        code: 'GOOGLE_NOT_CONNECTED',
      });
    }
    if (tokenRecord.revokedAt) throw this.revokedError(userId);
    if (tokenRecord.refreshFailedAt) throw this.reconnectError(userId, tokenRecord.refreshFailureReason);

    const key = this.encryptionKey;
    const stored = decryptToken(tokenRecord.accessTokenEncrypted, key, tokenRecord.encryptionSalt);
    if (stored !== rejectedAccessToken && tokenRecord.accessTokenExpiry > new Date(Date.now() + 60 * 1000)) {
      return { accessToken: stored, expiresAt: tokenRecord.accessTokenExpiry };
    }

    // Mark the stored token as spent, so the next call refreshes even if the
    // refresh below fails for another reason (a network error, say). Only the
    // record still holding the rejected token is changed.
    try {
      await GoogleToken.updateOne(
        { userId, accessTokenEncrypted: tokenRecord.accessTokenEncrypted },
        { $set: { accessTokenExpiry: new Date() } },
      );
    } catch (err) {
      logger.warn(`Could not mark the rejected Google access token for ${userId}:`, err);
    }
    try {
      await this.auditService?.logAuthEvent(userId, 'access_token_rejected', {});
    } catch (err) {
      logger.warn(`Could not audit the rejected Google access token for ${userId}:`, err);
    }

    try {
      const updated = await this.refreshAccessToken(userId);
      return {
        accessToken: decryptToken(updated.accessTokenEncrypted, key, updated.encryptionSalt),
        expiresAt: updated.accessTokenExpiry,
      };
    } catch (err: any) {
      if (err?.code !== 'GOOGLE_RECONNECT_REQUIRED' && err?.code !== 'GOOGLE_NOT_CONNECTED') {
        logger.warn(`Google rejected the access token for ${userId} and it could not be refreshed:`, err);
      }
      throw err;
    }
  }

  /**
   * Return an authenticated OAuth2Client for a user, ready to use with googleapis.
   * It renews its token through this service and handles Google rejecting a
   * token before its expiry: see `UserOAuth2Client`.
   */
  async getAuthorizedClient(userId: string): Promise<OAuth2Client> {
    const { accessToken, expiresAt } = await this.getToken(userId);
    const client = new UserOAuth2Client(
      {
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
        redirectUri: process.env.GOOGLE_REDIRECT_URI,
      },
      {
        current: () => this.getToken(userId),
        rejected: (rejectedAccessToken) => this.recoverRejectedAccessToken(userId, rejectedAccessToken),
      },
    );
    client.setCredentials({ access_token: accessToken, expiry_date: expiresAt.getTime() });
    return client;
  }
}

export const GoogleAuthServiceDefinition: Reactory.Service.IReactoryServiceDefinition<GoogleAuthService> = {
  service: (props: any, context: any) => new GoogleAuthService(props, context),
  id: 'google.GoogleAuthService@1.0.0',
  name: 'GoogleAuthService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google OAuth 2.0 authentication and token management',
  serviceType: 'authentication',
  dependencies: [
    { id: 'core.UserService@1.0.0', alias: 'userService' },
    { id: 'core.RedisService@1.0.0', alias: 'redisService' },
  ],
};

export { GoogleAuthService };
