/**
 * ReactoryRateLimitStore: express-rate-limit counting through Reactory's
 * core.RateLimiterService, so the limit is shared by every server and code
 * scanning still sees express-rate-limit as the route's rate limiter.
 */

import express from 'express';
import request from 'supertest';
import rateLimit from 'express-rate-limit';
import { IReactoryRateLimiter, ReactoryRateLimitStore } from '../utils/reactory-rate-limit-store';

/** Counts like RateLimiterService.checkLimit: allowed until the count passes max. */
const countingService = (): IReactoryRateLimiter & { checkLimit: jest.Mock } => {
  const counts = new Map<string, number>();
  return {
    checkLimit: jest.fn(async (key: string, max: number, windowSeconds: number) => {
      const current = (counts.get(key) || 0) + 1;
      counts.set(key, current);
      return current > max
        ? { allowed: false, remaining: 0, resetIn: windowSeconds }
        : { allowed: true, remaining: Math.max(0, max - current), resetIn: windowSeconds };
    }),
  };
};

const initialised = (store: ReactoryRateLimitStore, limit = 3, windowMs = 90 * 1000) => {
  store.init({ limit, windowMs } as any);
  return store;
};

describe('ReactoryRateLimitStore', () => {
  it('counts through the service with its prefix, limit and window', async () => {
    const service = countingService();
    const store = initialised(new ReactoryRateLimitStore('test:', async () => service));

    const first = await store.increment('203.0.113.7');

    expect(service.checkLimit).toHaveBeenCalledWith('test:203.0.113.7', 3, 90, 'ip', '203.0.113.7');
    expect(first.totalHits).toBe(1);
    expect(first.resetTime!.getTime()).toBeGreaterThan(Date.now() + 80 * 1000);
  });

  it('reports hits so express-rate-limit blocks only past the limit', async () => {
    const service = countingService();
    const store = initialised(new ReactoryRateLimitStore('test:', async () => service));

    const hits = [];
    for (let i = 0; i < 4; i += 1) hits.push((await store.increment('client')).totalHits);

    expect(hits).toEqual([1, 2, 3, 4]);
  });

  it('refuses a limit that is not a number', () => {
    const store = new ReactoryRateLimitStore('test:', async () => countingService());
    expect(() => store.init({ limit: () => 3, windowMs: 1000 } as any)).toThrow('numeric limit');
  });

  it('resolves the service once while it works', async () => {
    const service = countingService();
    const resolve = jest.fn(async () => service);
    const store = initialised(new ReactoryRateLimitStore('test:', resolve));

    await store.increment('a');
    await store.increment('b');

    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('lets requests through when the service is missing, and looks again next time', async () => {
    const resolve = jest.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('no context'));
    const store = initialised(new ReactoryRateLimitStore('test:', resolve));

    expect((await store.increment('a')).totalHits).toBe(1);
    expect((await store.increment('a')).totalHits).toBe(1);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it('lets a request through when the check fails', async () => {
    const service = { checkLimit: jest.fn().mockRejectedValue(new Error('redis and database down')) };
    const store = initialised(new ReactoryRateLimitStore('test:', async () => service));

    expect((await store.increment('a')).totalHits).toBe(1);
  });

  it('works as the store of an express-rate-limit middleware', async () => {
    const service = countingService();
    const app = express();
    app.post(
      '/hook',
      rateLimit({
        windowMs: 60 * 1000,
        limit: 2,
        standardHeaders: true,
        legacyHeaders: false,
        store: new ReactoryRateLimitStore('hook:', async () => service),
      }),
      (_req, res) => {
        res.status(200).send();
      },
    );

    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await request(app).post('/hook')).status);

    expect(statuses).toEqual([200, 200, 429]);
    expect(service.checkLimit.mock.calls[0][0]).toMatch(/^hook:/);
  });
});
