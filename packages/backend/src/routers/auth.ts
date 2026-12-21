import { TRPCError } from "@trpc/server";
import { t, protectedProcedure, publicProcedure } from "@backend/trpc";
import { enforceRateLimit } from "@backend/middleware/rate-limiter";
import { z } from "zod";

const MAX_USERNAME_LENGTH = 100;
const MAX_PASSWORD_LENGTH = 1024;

const credentialsParser = z.object({
    username: z.string().max(MAX_USERNAME_LENGTH),
    password: z.string().max(MAX_PASSWORD_LENGTH),
});

// Checked when the username does not exist, so a miss takes about as long as a wrong password.
// The all-zero digest is never a real PBKDF2 output, and `user` is undefined anyway.
const DUMMY_PASSWORD_HASH =
    "pbkdf2$100000$00000000000000000000000000000000$" +
    "0000000000000000000000000000000000000000000000000000000000000000";

export const authRouter = t.router({
    login: publicProcedure
        .input(credentialsParser)
        .mutation(async ({ input: { username, password }, ctx }) => {
            // Count every attempt, good or bad, per client address and per username, before
            // touching the user record. Either limit alone trips TOO_MANY_REQUESTS. Login has its
            // own binding so its budget is not shared with (or as tight as) rating submissions.
            await enforceRateLimit(ctx.env.loginRateLimiter, [
                `auth.login_ip_${ctx.env.rateLimitKey}`,
                `auth.login_user_${username.trim().toLowerCase()}`,
            ]);

            const user = await ctx.env.kvDao.getUser(username).catch(() => undefined);
            const check = await ctx.env.authStrategy.checkPassword(
                user?.password ?? DUMMY_PASSWORD_HASH,
                password,
            );
            if (!user || !check.valid) {
                throw new TRPCError({ code: "UNAUTHORIZED" });
            }

            if (check.needsRehash) {
                // Move legacy SHA-256 hashes to PBKDF2 the first time the password is seen.
                try {
                    const hash = await ctx.env.authStrategy.hashPassword(password);
                    await ctx.env.kvDao.putUser({ ...user, password: hash });
                } catch (error) {
                    const summary = error instanceof Error ? error.message : typeof error;
                    // eslint-disable-next-line no-console
                    console.error(`Could not upgrade password hash: ${summary}`);
                }
            }

            return ctx.env.authStrategy.createToken(user);
        }),
    register: protectedProcedure
        .input(credentialsParser)
        .mutation(async ({ input: { username, password }, ctx }) => {
            const hash = await ctx.env.authStrategy.hashPassword(password);

            await ctx.env.kvDao.putUser({ username, password: hash });
        }),
});
