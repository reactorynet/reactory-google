/**
 * Connection status, rejected refreshes and scope requests.
 *
 * Regressions covered:
 * - getConnectionStatus reported TOKEN_EXPIRED whenever the one-hour access
 *   token had lapsed, though the next call refreshes it, and never noticed a
 *   refresh Google rejected (invalid_grant), which is the case that needs the
 *   user to reconnect.
 * - requestAdditionalScopes passed scope URLs to getAuthorizationUrl, which
 *   reads service names, so the consent screen asked for the profile only.
 * - Unknown service names were ignored silently, with the same result.
 * - getConnectionStatus with `verify` only refreshed an access token that was
 *   due, so a grant removed at Google read CONNECTED for up to an hour, and a
 *   refresh token Google stopped honouring while the access token still worked
 *   was not noticed at all.
 */

import { OAuth2Client } from 'google-auth-library';
import { GRANT_CHECK_INTERVAL_MS, GoogleAuthService } from '../services/GoogleAuthService';
import { GoogleToken } from '../models/GoogleToken';
import { GoogleConnectionStatus } from '../types/google.types';
import { encryptToken, generateEncryptionSalt } from '../utils/token-encryption';
import {
  GOOGLE_SCOPES,
  getServiceAccess,
  resolveRequestedScopes,
} from '../utils/scope-helpers';
import { isGrantRejected } from '../utils/error-mapper';

jest.mock('../models/GoogleToken');
jest.mock('../models/GoogleSyncState');
jest.mock('../models/GoogleWebhookChannel');

const KEY = 'test-master-encryption-key-32-chars-long!';
const USER_ID = 'user123';
const TOKEN_CACHE_KEY = `google:token:${USER_ID}`;
const SCOPE = (name: string) => `https://www.googleapis.com/auth/${name}`;
const PROFILE_SCOPES = [SCOPE('userinfo.profile'), SCOPE('userinfo.email')];

const storedConnection = (overrides: Record<string, unknown> = {}) => {
  const salt = generateEncryptionSalt();
  return {
    userId: USER_ID,
    googleEmail: 'user@example.com',
    accessTokenEncrypted: encryptToken('access-token-1', KEY, salt),
    refreshTokenEncrypted: encryptToken('refresh-token-1', KEY, salt),
    encryptionSalt: salt,
    // Lapsed an hour ago: the usual state of an idle connection.
    accessTokenExpiry: new Date(Date.now() - 60 * 60 * 1000),
    grantedScopes: ['openid', ...PROFILE_SCOPES, SCOPE('drive'), SCOPE('documents')],
    connectedAt: new Date(),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
};

const invalidGrant = () =>
  Object.assign(new Error('invalid_grant'), {
    response: { data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } },
  });

const scopesOf = (url: string) => (new URL(url).searchParams.get('scope') || '').split(' ');

describe('scope helpers', () => {
  it('resolves service names, ignoring case and surrounding space, and adds the profile', () => {
    expect(resolveRequestedScopes([' Drive ', 'DOCS'])).toEqual(
      expect.arrayContaining([...PROFILE_SCOPES, SCOPE('drive'), SCOPE('documents')]),
    );
  });

  it('accepts the scope URLs the services contain', () => {
    expect(resolveRequestedScopes([SCOPE('spreadsheets'), 'openid'])).toEqual(
      expect.arrayContaining([SCOPE('spreadsheets'), 'openid']),
    );
  });

  it('rejects unknown entries, naming them', () => {
    for (const entry of ['photos', 'constructor', '__proto__', 'https://example.com/scope']) {
      expect(() => resolveRequestedScopes(['gmail', entry])).toThrow(
        expect.objectContaining({ code: 'GOOGLE_UNKNOWN_SCOPE', message: expect.stringContaining(entry) }),
      );
    }
  });

  it('can leave the profile scopes out', () => {
    expect(resolveRequestedScopes(['tasks'], { includeProfile: false })).toEqual([SCOPE('tasks')]);
  });

  it('reports per-service coverage of the granted scopes', () => {
    const access = getServiceAccess([SCOPE('documents'), SCOPE('gmail.send')]);
    expect(access.map((a) => a.service)).toEqual([
      'gmail', 'calendar', 'drive', 'docs', 'sheets', 'slides', 'contacts', 'tasks',
    ]);
    expect(access.find((a) => a.service === 'docs')).toEqual({ service: 'docs', granted: true, missingScopes: [] });
    const gmail = access.find((a) => a.service === 'gmail')!;
    expect(gmail.granted).toBe(false);
    expect(gmail.missingScopes).toEqual(GOOGLE_SCOPES.gmail.filter((s) => s !== SCOPE('gmail.send')));
  });

  it('recognises a rejected grant and nothing else', () => {
    expect(isGrantRejected(invalidGrant())).toBe(true);
    expect(isGrantRejected({ response: { data: { error: 'invalid_grant' } } })).toBe(true);
    expect(isGrantRejected(new Error('invalid_grant'))).toBe(true);
    expect(isGrantRejected({ response: { data: { error: 'invalid_client' } } })).toBe(false);
    expect(isGrantRejected(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))).toBe(false);
    expect(isGrantRejected(undefined)).toBe(false);
  });
});

describe('GoogleAuthService status and scopes', () => {
  const originalEnv = process.env;
  let store: Map<string, string>;
  let redis: any;
  let audit: any;
  let context: any;
  let refreshSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      GOOGLE_CLIENT_ID: 'mock-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'mock-client-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:4000/google/auth/callback',
      GOOGLE_TOKEN_ENCRYPTION_KEY: KEY,
    };
    store = new Map<string, string>();
    redis = {
      get: jest.fn(async (key: string) => store.get(key) || null),
      set: jest.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      del: jest.fn(async (key: string) => {
        store.delete(key);
      }),
    };
    audit = { logAuthEvent: jest.fn().mockResolvedValue(undefined) };
    context = {
      user: { _id: USER_ID },
      getService: jest.fn((id: string) => {
        if (id === 'core.RedisService@1.0.0') return redis;
        if (id === 'google.GoogleAuditService@1.0.0') return audit;
        return null;
      }),
    };
    // Overloaded method (callback and promise forms): its spy is used untyped.
    refreshSpy = (jest.spyOn(OAuth2Client.prototype, 'refreshAccessToken') as jest.SpyInstance).mockResolvedValue({
      credentials: { access_token: 'fresh', expiry_date: Date.now() + 3600e3 },
    });
    (GoogleToken.updateOne as jest.Mock).mockResolvedValue({ modifiedCount: 1 });
  });

  afterEach(() => {
    process.env = originalEnv;
    refreshSpy.mockRestore();
  });

  const service = () => new GoogleAuthService({} as any, context);

  describe('consent URLs', () => {
    it('asks for the scopes of the requested services', async () => {
      const url = await service().getAuthorizationUrl(USER_ID, ['sheets', 'tasks_readonly']);
      expect(scopesOf(url)).toEqual(
        expect.arrayContaining([...PROFILE_SCOPES, SCOPE('spreadsheets'), SCOPE('tasks.readonly')]),
      );
    });

    it('refuses an unknown service before storing any OAuth state', async () => {
      await expect(service().getAuthorizationUrl(USER_ID, ['photos'])).rejects.toMatchObject({
        code: 'GOOGLE_UNKNOWN_SCOPE',
      });
      expect(redis.set).not.toHaveBeenCalled();
    });

    it('requestAdditionalScopes asks for the new scopes as well as those granted', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());

      const url = await service().requestAdditionalScopes(USER_ID, ['gmail']);

      expect(scopesOf(url)).toEqual(
        expect.arrayContaining([...GOOGLE_SCOPES.gmail, SCOPE('drive'), SCOPE('documents'), ...PROFILE_SCOPES]),
      );
    });

    it('requestAdditionalScopes refuses an unknown service', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());
      await expect(service().requestAdditionalScopes(USER_ID, ['gmial'])).rejects.toMatchObject({
        code: 'GOOGLE_UNKNOWN_SCOPE',
      });
    });
  });

  describe('a refresh Google rejects', () => {
    it('is recorded on the record, clears the cached token and asks for a reconnect', async () => {
      const record = storedConnection();
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(record);
      refreshSpy.mockRejectedValue(invalidGrant());
      store.set(TOKEN_CACHE_KEY, JSON.stringify({ accessToken: 'stale', expiresAt: new Date(0) }));

      await expect(service().getToken(USER_ID)).rejects.toMatchObject({
        code: 'GOOGLE_RECONNECT_REQUIRED',
        reason: 'invalid_grant',
      });

      expect(GoogleToken.updateOne).toHaveBeenCalledWith(
        // Only the record still holding the rejected refresh token is marked.
        { userId: USER_ID, refreshTokenEncrypted: record.refreshTokenEncrypted },
        { $set: { refreshFailedAt: expect.any(Date), refreshFailureReason: 'invalid_grant' } },
      );
      expect(store.has(TOKEN_CACHE_KEY)).toBe(false);
      expect(audit.logAuthEvent).toHaveBeenCalledWith(USER_ID, 'refresh_rejected', { reason: 'invalid_grant' });
    });

    it('is not confused with a network failure, which marks nothing', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());
      const networkError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      refreshSpy.mockRejectedValue(networkError);

      await expect(service().getToken(USER_ID)).rejects.toBe(networkError);
      expect(GoogleToken.updateOne).not.toHaveBeenCalled();
    });

    it('stops later calls before they reach Google', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(
        storedConnection({ refreshFailedAt: new Date(), refreshFailureReason: 'invalid_grant' }),
      );

      await expect(service().getToken(USER_ID)).rejects.toMatchObject({ code: 'GOOGLE_RECONNECT_REQUIRED' });
      await expect(service().refreshAccessToken(USER_ID)).rejects.toMatchObject({
        code: 'GOOGLE_RECONNECT_REQUIRED',
      });
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(await service().hasValidToken(USER_ID)).toBe(false);
    });
  });

  describe('getConnectionStatus', () => {
    it('reports an idle connection with a lapsed access token as CONNECTED', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());

      const status = await service().getConnectionStatus(USER_ID);

      expect(status.status).toBe(GoogleConnectionStatus.CONNECTED);
      expect(status.needsReconnect).toBe(false);
      expect(status.missingScopes).toEqual([]);
      expect(refreshSpy).not.toHaveBeenCalled();
    });

    it('reports TOKEN_EXPIRED and needsReconnect once Google rejected the refresh token', async () => {
      const failedAt = new Date();
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(
        storedConnection({ refreshFailedAt: failedAt, refreshFailureReason: 'invalid_grant' }),
      );

      const status = await service().getConnectionStatus(USER_ID);

      expect(status).toEqual(
        expect.objectContaining({
          status: GoogleConnectionStatus.TOKEN_EXPIRED,
          needsReconnect: true,
          reconnectReason: 'invalid_grant',
          refreshFailedAt: failedAt,
        }),
      );
    });

    it('reports a revoked record as needing a reconnect', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection({ revokedAt: new Date() }));

      const status = await service().getConnectionStatus(USER_ID);

      expect(status).toEqual(
        expect.objectContaining({ status: GoogleConnectionStatus.REVOKED, needsReconnect: true, reconnectReason: 'revoked' }),
      );
    });

    it('reports PARTIAL_ACCESS with the missing scopes when requested services are not covered', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());

      const partial = await service().getConnectionStatus(USER_ID, { services: ['docs', 'sheets'] });
      expect(partial.status).toBe(GoogleConnectionStatus.PARTIAL_ACCESS);
      expect(partial.missingScopes).toEqual([SCOPE('spreadsheets')]);
      expect(partial.needsReconnect).toBe(false);

      const covered = await service().getConnectionStatus(USER_ID, { services: ['docs', 'drive'] });
      expect(covered.status).toBe(GoogleConnectionStatus.CONNECTED);
    });

    it('lists per-service coverage', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());

      const { services } = await service().getConnectionStatus(USER_ID);

      const granted = services!.filter((s) => s.granted).map((s) => s.service);
      expect(granted).toEqual(['drive', 'docs']);
    });

    it('rejects an unknown service name', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());
      await expect(service().getConnectionStatus(USER_ID, { services: ['photos'] })).rejects.toMatchObject({
        code: 'GOOGLE_UNKNOWN_SCOPE',
      });
    });

    it('with verify, tries the due refresh and reports a rejection as TOKEN_EXPIRED', async () => {
      const record = storedConnection();
      (GoogleToken.findOne as jest.Mock)
        .mockResolvedValueOnce(record) // getToken
        .mockResolvedValueOnce(record) // refreshAccessToken
        .mockResolvedValueOnce({ ...record, refreshFailedAt: new Date(), refreshFailureReason: 'invalid_grant' });
      refreshSpy.mockRejectedValue(invalidGrant());

      const status = await service().getConnectionStatus(USER_ID, { verify: true });

      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(GoogleToken.updateOne).toHaveBeenCalled();
      expect(status.status).toBe(GoogleConnectionStatus.TOKEN_EXPIRED);
      expect(status.needsReconnect).toBe(true);
    });

    it('with verify, reports CONNECTED after a successful refresh', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());

      const status = await service().getConnectionStatus(USER_ID, { verify: true });

      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(status.status).toBe(GoogleConnectionStatus.CONNECTED);
    });

    describe('with verify, when the access token is still good', () => {
      const MINUTE = 60 * 1000;
      // A token with 40 minutes left whose grant was last confirmed 20 minutes
      // ago: before, verify trusted it and never asked Google.
      const goodToken = (overrides: Record<string, unknown> = {}) =>
        storedConnection({
          accessTokenExpiry: new Date(Date.now() + 40 * MINUTE),
          lastRefreshedAt: new Date(Date.now() - 20 * MINUTE),
          connectedAt: new Date(Date.now() - 2 * 24 * 60 * MINUTE),
          ...overrides,
        });

      it('still asks Google, and reports a grant it no longer honours as TOKEN_EXPIRED', async () => {
        const record = goodToken();
        (GoogleToken.findOne as jest.Mock)
          .mockResolvedValueOnce(record) // confirmGrant
          .mockResolvedValueOnce(record) // refreshAccessToken
          .mockResolvedValueOnce({ ...record, refreshFailedAt: new Date(), refreshFailureReason: 'invalid_grant' });
        refreshSpy.mockRejectedValue(invalidGrant());

        const status = await service().getConnectionStatus(USER_ID, { verify: true });

        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(GoogleToken.updateOne).toHaveBeenCalledWith(
          { userId: USER_ID, refreshTokenEncrypted: record.refreshTokenEncrypted },
          { $set: expect.objectContaining({ refreshFailureReason: 'invalid_grant' }) },
        );
        expect(status.status).toBe(GoogleConnectionStatus.TOKEN_EXPIRED);
        expect(status.needsReconnect).toBe(true);
      });

      it('stores the new token when Google still honours the grant', async () => {
        const record = goodToken();
        (GoogleToken.findOne as jest.Mock).mockResolvedValue(record);

        const status = await service().getConnectionStatus(USER_ID, { verify: true });

        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(record.save).toHaveBeenCalled();
        expect(status.status).toBe(GoogleConnectionStatus.CONNECTED);
      });

      it.each([
        ['refreshed', { lastRefreshedAt: new Date(Date.now() - 2 * MINUTE) }],
        ['connected', { lastRefreshedAt: undefined, connectedAt: new Date(Date.now() - 2 * MINUTE) }],
      ])('does not ask Google again within five minutes of being %s', async (_label, overrides) => {
        (GoogleToken.findOne as jest.Mock).mockResolvedValue(goodToken(overrides));

        const status = await service().getConnectionStatus(USER_ID, { verify: true });

        expect(GRANT_CHECK_INTERVAL_MS).toBe(5 * MINUTE);
        expect(refreshSpy).not.toHaveBeenCalled();
        expect(status.status).toBe(GoogleConnectionStatus.CONNECTED);
      });

      it('leaves the status as stored when Google cannot be reached', async () => {
        (GoogleToken.findOne as jest.Mock).mockResolvedValue(goodToken());
        refreshSpy.mockRejectedValue(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));

        const status = await service().getConnectionStatus(USER_ID, { verify: true });

        expect(refreshSpy).toHaveBeenCalledTimes(1);
        expect(GoogleToken.updateOne).not.toHaveBeenCalled();
        expect(status.status).toBe(GoogleConnectionStatus.CONNECTED);
      });

      it('asks nothing of Google for a grant already known to be rejected', async () => {
        (GoogleToken.findOne as jest.Mock).mockResolvedValue(
          goodToken({ refreshFailedAt: new Date(), refreshFailureReason: 'invalid_grant' }),
        );

        const status = await service().getConnectionStatus(USER_ID, { verify: true });

        expect(refreshSpy).not.toHaveBeenCalled();
        expect(status.status).toBe(GoogleConnectionStatus.TOKEN_EXPIRED);
      });
    });

    it('with verify and nothing stored, reports DISCONNECTED', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(null);

      const status = await service().getConnectionStatus(USER_ID, { verify: true, services: ['gmail'] });

      expect(status.status).toBe(GoogleConnectionStatus.DISCONNECTED);
      expect(status.needsReconnect).toBe(false);
      expect(status.missingScopes).toEqual(GOOGLE_SCOPES.gmail);
    });
  });

  it('declares the refresh-failure fields on the schema, so updates keep them', () => {
    const { GoogleToken: RealGoogleToken } = jest.requireActual('../models/GoogleToken');
    expect(RealGoogleToken.schema.path('refreshFailedAt')).toBeDefined();
    expect(RealGoogleToken.schema.path('refreshFailureReason')).toBeDefined();
  });
});
