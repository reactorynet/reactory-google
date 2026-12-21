/**
 * Consent return paths, the detailed disconnect mutation and the account form.
 *
 * Covered:
 * - A client can name the page Google returns the user to (`returnTo`). It is
 *   kept in the OAuth state on the server and must be a path on the client
 *   application, so the callback cannot be turned into an open redirect.
 * - The callback sends the user back to that page with google=connected, or
 *   google=error&reason=... (including when the user cancels consent, which
 *   Google reports as error=access_denied with no code).
 * - googleDisconnectAccount reports what was removed; googleDisconnect only
 *   answered true.
 * - The account form's query result was mapped to nothing.
 */

import fs from 'fs';
import path from 'path';
import express from 'express';
import supertest from 'supertest';
import { buildSchema, parse, validate } from 'graphql';
import { GoogleAuthService } from '../services/GoogleAuthService';
import { GoogleToken } from '../models/GoogleToken';
import AuthResolver from '../graphql/resolvers/AuthResolver';
import authRouter, { CALLBACK_LIMIT } from '../routes/auth';
import forms from '../forms';
import { buildReturnUrl, normaliseReturnPath } from '../utils/return-path';

jest.mock('../models/GoogleToken');
jest.mock('../models/GoogleSyncState');
jest.mock('../models/GoogleWebhookChannel');
// The callback's rate limiter reaches core.RateLimiterService through a server context.
const mockCheckLimit = jest.fn();
jest.mock('@reactory/server-core/context/ReactoryContextProvider', () => ({
  __esModule: true,
  default: jest.fn(async () => ({
    getService: (id: string) => (id === 'core.RateLimiterService@1.0.0' ? { checkLimit: mockCheckLimit } : null),
  })),
}));

const USER_ID = 'user123';
const APP_URL = 'https://app.example.com';

describe('normaliseReturnPath', () => {
  it('accepts a path on the client application, with its query and fragment', () => {
    expect(normaliseReturnPath('/profile')).toBe('/profile');
    expect(normaliseReturnPath('/profile?tab=connections#google')).toBe('/profile?tab=connections#google');
  });

  it('drops the status parameters the callback sets', () => {
    expect(normaliseReturnPath('/profile?google=error&reason=x&tab=a')).toBe('/profile?tab=a');
  });

  it('treats an absent or empty value as no return path', () => {
    expect(normaliseReturnPath(undefined)).toBeUndefined();
    expect(normaliseReturnPath(null)).toBeUndefined();
    expect(normaliseReturnPath('')).toBeUndefined();
  });

  it('refuses anything that could leave the client application', () => {
    const unsafe = [
      'https://evil.example.com/',
      '//evil.example.com/path',
      '/\\evil.example.com',
      '\\\\evil.example.com',
      'javascript:alert(1)',
      'profile',
      '/profile\r\nSet-Cookie: x=y',
      '/pro\u0000file',
      `/${'a'.repeat(600)}`,
      42,
    ];
    for (const value of unsafe) {
      expect(() => normaliseReturnPath(value)).toThrow(
        expect.objectContaining({ code: 'GOOGLE_INVALID_RETURN_PATH' }),
      );
    }
  });
});

describe('buildReturnUrl', () => {
  it('puts the outcome on the client page, before any fragment', () => {
    expect(buildReturnUrl(`${APP_URL}/`, '/profile?tab=a#google', { google: 'connected' })).toBe(
      `${APP_URL}/profile?tab=a&google=connected#google`,
    );
  });

  it('adds the reason for an error and encodes it', () => {
    expect(buildReturnUrl(APP_URL, '/profile', { google: 'error', reason: 'access denied&x=1' })).toBe(
      `${APP_URL}/profile?google=error&reason=access+denied%26x%3D1`,
    );
  });
});

describe('GoogleAuthService return paths', () => {
  const originalEnv = process.env;
  let store: Map<string, string>;
  let redis: any;
  let context: any;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      GOOGLE_CLIENT_ID: 'mock-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'mock-client-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:4000/google/auth/callback',
      GOOGLE_TOKEN_ENCRYPTION_KEY: 'test-master-encryption-key-32-chars-long!',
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
    context = {
      user: { _id: USER_ID },
      getService: jest.fn((id: string) => (id === 'core.RedisService@1.0.0' ? redis : null)),
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  const service = () => new GoogleAuthService({} as any, context);
  const stateOf = (url: string) => new URL(url).searchParams.get('state') as string;

  it('keeps the return path in the OAuth state and reads it back without using the state up', async () => {
    const auth = service();
    const url = await auth.getAuthorizationUrl(USER_ID, ['gmail'], { returnTo: '/profile?google=error' });
    const state = stateOf(url);

    await expect(auth.getAuthStateReturnPath(state)).resolves.toBe('/profile');
    await expect(auth.getAuthStateReturnPath(state)).resolves.toBe('/profile');
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('stores no return path when none is given', async () => {
    const auth = service();
    const url = await auth.getAuthorizationUrl(USER_ID, ['gmail']);
    await expect(auth.getAuthStateReturnPath(stateOf(url))).resolves.toBeUndefined();
  });

  it('refuses an unsafe return path before storing any OAuth state', async () => {
    await expect(
      service().getAuthorizationUrl(USER_ID, ['gmail'], { returnTo: '//evil.example.com' }),
    ).rejects.toMatchObject({ code: 'GOOGLE_INVALID_RETURN_PATH' });
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('requestAdditionalScopes keeps the return path too', async () => {
    (GoogleToken.findOne as jest.Mock).mockResolvedValue({ userId: USER_ID, grantedScopes: [] });
    const auth = service();
    const url = await auth.requestAdditionalScopes(USER_ID, ['drive'], { returnTo: '/profile' });
    await expect(auth.getAuthStateReturnPath(stateOf(url))).resolves.toBe('/profile');
  });

  it('answers undefined for an unknown state or a stored path that is no longer acceptable', async () => {
    const auth = service();
    await expect(auth.getAuthStateReturnPath('missing')).resolves.toBeUndefined();
    store.set('google:oauth:state:tampered', JSON.stringify({ userId: USER_ID, returnTo: '//evil.example.com' }));
    await expect(auth.getAuthStateReturnPath('tampered')).resolves.toBeUndefined();
    store.set('google:oauth:state:garbled', '{not json');
    await expect(auth.getAuthStateReturnPath('garbled')).resolves.toBeUndefined();
  });
});

describe('auth routes', () => {
  const originalEnv = process.env;
  let authService: any;

  const handlerFor = (method: string, routePath: string) => {
    const layer = (authRouter as any).stack.find(
      (l: any) => l.route?.path === routePath && l.route.methods[method],
    );
    // The route's own handler comes last, after any middleware such as the limiter.
    const handlers = layer.route.stack;
    return handlers[handlers.length - 1].handle as (req: any, res: any) => Promise<unknown>;
  };

  const response = () => {
    const res: any = {};
    res.redirect = jest.fn(() => res);
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  };

  const request = (query: Record<string, string>) => ({
    query,
    context: {
      user: { _id: USER_ID },
      getService: (id: string) => (id === 'google.GoogleAuthService@1.0.0' ? authService : null),
    },
  });

  beforeEach(() => {
    process.env = { ...originalEnv, REACTORY_APPLICATION_URL: `${APP_URL}/` };
    delete process.env.GOOGLE_AUTH_SUCCESS_REDIRECT;
    delete process.env.GOOGLE_AUTH_FAILURE_REDIRECT;
    authService = {
      getAuthStateReturnPath: jest.fn().mockResolvedValue('/profile?tab=connections'),
      handleAuthCallback: jest.fn().mockResolvedValue({}),
      getAuthorizationUrl: jest.fn().mockResolvedValue('https://accounts.google.com/o/oauth2/v2/auth?x=1'),
    };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it('rate-limits the public callback per address through core.RateLimiterService', async () => {
    mockCheckLimit.mockReset().mockResolvedValue({ allowed: false, remaining: 0, resetIn: 600 });
    const app = express();
    app.use((req, _res, next) => {
      (req as any).context = request({}).context;
      next();
    });
    app.use('/google/auth', authRouter);

    const res = await supertest(app).get('/google/auth/callback?code=c&state=s');

    expect(res.status).toBe(429);
    expect(authService.handleAuthCallback).not.toHaveBeenCalled();
    const [key, max, windowSeconds, identifierType] = mockCheckLimit.mock.calls[0];
    expect(key).toMatch(/^google:auth:callback:/);
    expect([max, windowSeconds, identifierType]).toEqual([
      CALLBACK_LIMIT.limit,
      CALLBACK_LIMIT.windowMs / 1000,
      'ip',
    ]);
  });

  it('returns the user to the stored page after a successful consent', async () => {
    const res = response();
    await handlerFor('get', '/callback')(request({ code: 'c', state: 's' }), res);
    expect(authService.getAuthStateReturnPath).toHaveBeenCalledWith('s');
    expect(authService.handleAuthCallback).toHaveBeenCalledWith('c', 's');
    expect(res.redirect).toHaveBeenCalledWith(`${APP_URL}/profile?tab=connections&google=connected`);
  });

  it('returns the user to the stored page when they cancel consent', async () => {
    const res = response();
    await handlerFor('get', '/callback')(request({ error: 'access_denied', state: 's' }), res);
    expect(authService.handleAuthCallback).not.toHaveBeenCalled();
    expect(res.redirect).toHaveBeenCalledWith(
      `${APP_URL}/profile?tab=connections&google=error&reason=access_denied`,
    );
  });

  it('returns the user to the stored page with the reason when the exchange fails', async () => {
    authService.handleAuthCallback.mockRejectedValue(new Error('Google OAuth did not return required tokens'));
    const res = response();
    await handlerFor('get', '/callback')(request({ code: 'c', state: 's' }), res);
    expect(res.redirect).toHaveBeenCalledWith(
      `${APP_URL}/profile?tab=connections&google=error&reason=Google+OAuth+did+not+return+required+tokens`,
    );
  });

  it('keeps the old landing page when the consent named no return page', async () => {
    authService.getAuthStateReturnPath.mockResolvedValue(undefined);
    const res = response();
    await handlerFor('get', '/callback')(request({ code: 'c', state: 's' }), res);
    expect(res.redirect).toHaveBeenCalledWith(`${APP_URL}/?google=connected`);

    const missing = response();
    await handlerFor('get', '/callback')(request({ state: 's' }), missing);
    expect(missing.redirect).toHaveBeenCalledWith(`${APP_URL}/?google=error&reason=missing_params`);
  });

  it('passes returnTo through /url and answers 400 for an unsafe one', async () => {
    const ok = response();
    await handlerFor('get', '/url')(request({ scopes: 'gmail,drive', returnTo: '/profile' }), ok);
    expect(authService.getAuthorizationUrl).toHaveBeenCalledWith(USER_ID, ['gmail', 'drive'], {
      returnTo: '/profile',
    });

    authService.getAuthorizationUrl.mockRejectedValue(
      Object.assign(new Error('Invalid return path'), { code: 'GOOGLE_INVALID_RETURN_PATH' }),
    );
    const bad = response();
    await handlerFor('get', '/url')(request({ returnTo: '//evil.example.com' }), bad);
    expect(bad.status).toHaveBeenCalledWith(400);
    expect(bad.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'GOOGLE_INVALID_RETURN_PATH' }));
  });
});

describe('AuthResolver return paths and disconnect result', () => {
  const resolverMap: any = (AuthResolver as any).prototype.resolver ?? (AuthResolver as any).resolver;
  const authService: any = {
    getAuthorizationUrl: jest.fn().mockResolvedValue('https://accounts.google.com/a'),
    requestAdditionalScopes: jest.fn().mockResolvedValue('https://accounts.google.com/b'),
    revokeAccess: jest.fn(),
  };
  const context: any = {
    user: { _id: USER_ID },
    hasRole: () => true,
    getService: () => authService,
  };

  // The methods carry the @roles check, which asks the context for the role.
  const call = (name: string, params: Record<string, unknown>) =>
    (AuthResolver as any).prototype[name].call({}, {}, params, context);

  it('passes returnTo to the consent URL methods', async () => {
    await call('getAuthUrl', { scopes: ['gmail'], returnTo: '/profile' });
    expect(authService.getAuthorizationUrl).toHaveBeenCalledWith(USER_ID, ['gmail'], { returnTo: '/profile' });
    await call('requestScopes', { scopes: ['drive'], returnTo: '/profile' });
    expect(authService.requestAdditionalScopes).toHaveBeenCalledWith(USER_ID, ['drive'], { returnTo: '/profile' });
  });

  it('registers googleDisconnectAccount and reports what was removed', async () => {
    expect(resolverMap.Mutation.googleDisconnectAccount).toBeDefined();
    authService.revokeAccess.mockResolvedValue({
      userId: USER_ID,
      removed: true,
      revokedAtGoogle: false,
      googleEmail: 'user@example.com',
    });
    await expect(call('disconnectAccount', {})).resolves.toEqual({
      removed: true,
      revokedAtGoogle: false,
      googleEmail: 'user@example.com',
    });
  });
});

describe('GraphQL documents', () => {
  const sdl = fs.readFileSync(path.join(__dirname, '../graphql/types/Auth.graphql'), 'utf8');
  const schema = buildSchema(
    `scalar DateTime\ntype Query { _empty: Boolean }\ntype Mutation { _empty: Boolean }\n${sdl}`,
  );

  it('declares returnTo, the disconnect result and the deprecation', () => {
    const query = schema.getQueryType()!.getFields();
    const mutation = schema.getMutationType()!.getFields();
    expect(query.googleAuthUrl.args.map((a) => a.name)).toEqual(['scopes', 'returnTo']);
    expect(mutation.googleRequestScopes.args.map((a) => a.name)).toEqual(['scopes', 'returnTo']);
    expect(String(mutation.googleDisconnectAccount.type)).toBe('GoogleDisconnectResult!');
    expect(mutation.googleDisconnect.deprecationReason).toContain('googleDisconnectAccount');
  });

  it('the account form query is valid and maps every field it selects', () => {
    const form = forms.find((f) => f.id === 'google.GoogleAccountConnectionForm@1.0.0')!;
    const graphql: any = form.graphql;
    expect(validate(schema, parse(graphql.query.text))).toEqual([]);

    const connectionFields = Object.keys((schema.getType('GoogleConnection') as any).getFields());
    const resultMap = graphql.query.resultMap as Record<string, string>;
    expect(Object.keys(resultMap).length).toBeGreaterThan(0);
    for (const [source, target] of Object.entries(resultMap)) {
      expect(connectionFields).toContain(source);
      expect(Object.keys((form.schema as any).properties)).toContain(target);
    }
  });
});
