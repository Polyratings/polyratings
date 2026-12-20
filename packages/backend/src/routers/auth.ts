import { TRPCError } from "@trpc/server";
import { t, protectedProcedure, publicProcedure } from "@backend/trpc";
import { z } from "zod";

export const authRouter = t.router({
    login: publicProcedure
        .input(z.object({ username: z.string(), password: z.string() }))
        .mutation(async ({ input: { username, password }, ctx }) => {
            const user = await ctx.env.kvDao.getUser(username);

            const isAuthenticated = await ctx.env.authStrategy.verifyHash(user.password, password);
            if (!isAuthenticated) {
                throw new TRPCError({ code: "UNAUTHORIZED" });
            }

            return ctx.env.authStrategy.createToken(user);
        }),
    register: protectedProcedure
        .input(z.object({ username: z.string(), password: z.string() }))
        .mutation(async ({ input: { username, password }, ctx }) => {
            const hash = await ctx.env.authStrategy.hashPassword(password);

            await ctx.env.kvDao.putUser({ username, password: hash });
        }),
});
