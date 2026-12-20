import { publicProcedure, t } from "@backend/trpc";
import { TRPCError } from "@trpc/server";
import type { Env } from "@backend/env";

const RATE_LIMIT_MESSAGE = "Too many requests. Please wait a moment and try again.";

/**
 * Takes one slot from `env.rateLimiter` for each key. Every key is checked (no short circuit) so
 * each one counts the attempt.
 *
 * @throws TRPCError with code 'TOO_MANY_REQUESTS' if any key is over its limit.
 */
export async function enforceRateLimit(env: Env, keys: string[]): Promise<void> {
    const results = await Promise.all(keys.map((key) => env.rateLimiter.limit({ key })));
    if (results.some(({ success }) => !success)) {
        throw new TRPCError({ message: RATE_LIMIT_MESSAGE, code: "TOO_MANY_REQUESTS" });
    }
}

/**
 * Enforces `env.rateLimiter` with key `${tRPC path}_${rateLimitKey}` (per procedure, per client
 * IPv4 address or IPv6 /64). Skips when `ctx.user` is set (admin JWT).
 *
 * @throws TRPCError with code 'TOO_MANY_REQUESTS' if the rate limit is exceeded.
 */
export const rateLimitMiddleware = t.middleware(async (opts) => {
    const { ctx, path } = opts;

    if (ctx.user) {
        return opts.next();
    }

    await enforceRateLimit(ctx.env, [`${path}_${ctx.env.rateLimitKey}`]);

    return opts.next();
});

/** Public procedure with anonymous rate limiting applied (see `rateLimitMiddleware`). */
export const rateLimitedPublicProcedure = publicProcedure.use(rateLimitMiddleware);
