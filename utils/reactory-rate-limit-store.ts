import type { IncrementResponse, Options, Store } from 'express-rate-limit';
import logger from '@reactory/server-core/logging';

export const RATE_LIMITER_SERVICE_ID = 'core.RateLimiterService@1.0.0';

/** What this store needs from `core.RateLimiterService@1.0.0`. */
export interface IReactoryRateLimiter {
  checkLimit(
    key: string,
    max: number,
    windowSeconds: number,
    identifierType?: string,
    identifier?: string,
  ): Promise<{ allowed: boolean; remaining: number; resetIn: number }>;
}

/**
 * The service is a singleton, so any context resolves the same instance. A
 * store has no request to take a context from, so it makes a server context.
 */
async function resolveRateLimiterService(): Promise<IReactoryRateLimiter | null> {
  const { default: ReactoryContextProvider } = await import('@reactory/server-core/context/ReactoryContextProvider');
  const context: any = await ReactoryContextProvider(null as any, null as any);
  return (context?.getService?.(RATE_LIMITER_SERVICE_ID) as IReactoryRateLimiter) || null;
}

/**
 * An `express-rate-limit` store that counts through Reactory's rate limiter,
 * `core.RateLimiterService@1.0.0` (Redis, with a database fallback), so every
 * server shares the count. `express-rate-limit` stays the middleware, which is
 * also what code scanning recognises as rate limiting.
 *
 * Like the `@rateLimit` decorator it fails open: when the service cannot be
 * reached or answers with an error, the request is let through and a warning
 * is logged. The limiter's `limit` must be a number. The service cannot take a
 * hit back, so `skipSuccessfulRequests` / `skipFailedRequests` have no effect.
 */
export class ReactoryRateLimitStore implements Store {
  readonly prefix: string;
  readonly localKeys = false;
  private windowMs = 60 * 1000;
  private limit = 0;
  private limiter?: Promise<IReactoryRateLimiter | null>;

  constructor(
    prefix: string,
    private readonly resolveLimiter: () => Promise<IReactoryRateLimiter | null> = resolveRateLimiterService,
  ) {
    this.prefix = prefix;
  }

  init(options: Options): void {
    if (typeof options.limit !== 'number') {
      throw new Error('ReactoryRateLimitStore needs a numeric limit');
    }
    this.windowMs = options.windowMs;
    this.limit = options.limit;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const letThrough = (): IncrementResponse => ({ totalHits: 1, resetTime: new Date(Date.now() + this.windowMs) });

    const limiter = await this.getLimiter();
    if (!limiter) return letThrough();

    try {
      const result = await limiter.checkLimit(
        `${this.prefix}${key}`,
        this.limit,
        Math.max(1, Math.ceil(this.windowMs / 1000)),
        'ip',
        key,
      );
      return {
        totalHits: result.allowed ? this.limit - result.remaining : this.limit + 1,
        resetTime: new Date(Date.now() + result.resetIn * 1000),
      };
    } catch (err) {
      logger.warn(`Rate limit check for ${this.prefix} failed; letting the request through`, err);
      return letThrough();
    }
  }

  decrement(_key: string): void {
    // RateLimiterService cannot take a hit back.
  }

  resetKey(_key: string): void {
    // RateLimiterService has no reset; the window expires on its own.
  }

  private async getLimiter(): Promise<IReactoryRateLimiter | null> {
    if (!this.limiter) {
      this.limiter = this.resolveLimiter().catch((err) => {
        logger.warn(`${RATE_LIMITER_SERVICE_ID} is not available; requests are not rate-limited`, err);
        return null;
      });
    }
    const limiter = await this.limiter;
    // Try again on the next request rather than staying unlimited.
    if (!limiter) this.limiter = undefined;
    return limiter;
  }
}
