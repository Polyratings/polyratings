/// <reference types="@cloudflare/workers-types" />
import "./zod-config";
import { CloudflareEnv, Env, getCloudflareEnv } from "@backend/env";
import { Toucan } from "toucan-js";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Context } from "toucan-js/dist/types";
import { t } from "./trpc";
import { professorRouter } from "./routers/professor";
import { ratingsRouter } from "./routers/rating";
import { adminRouter } from "./routers/admin";
import { authRouter } from "./routers/auth";
import { professorParser } from "./types/schema";
import { professorToTruncatedProfessor } from "./types/schemaHelpers";
import { ALL_PROFESSOR_KEY } from "./utils/const";
import { buildSitemapXml } from "./utils/sitemap";
import { mapInBatches } from "./utils/chunkArray";
import { AnonymousIdDao } from "./dao/anonymous-id-dao";
import { SKIP_NOTIFICATIONS_HEADER } from "./dao/discord-notification-dao";
import { rateLimitAddress } from "./utils/clientIp";

export const appRouter = t.router({
    professors: professorRouter,
    ratings: ratingsRouter,
    admin: adminRouter,
    auth: authRouter,
});
export type AppRouter = typeof appRouter;

const CORS_HEADERS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "*",
    "Access-Control-Allow-Headers": "*",
};

export default {
    async fetch(request: Request, rawEnv: Record<string, unknown>, cloudflareCtx: Context) {
        if (request.method === "OPTIONS") {
            return new Response(null, { headers: CORS_HEADERS });
        }
        // In actually deployed instances (including `wrangler dev`) Cloudflare includes the CF-Ray header
        // this does not get populated in Miniflare during actual local instances.
        const isDeployed = request.headers.get("CF-Ray") != null;

        const clientIp = request.headers.get("CF-Connecting-IP") ?? "";
        const HASHED_IP = await AnonymousIdDao.hashIp(clientIp);
        // Rate limits key IPv6 clients on their /64 so rotating addresses inside it does not help.
        const RATE_LIMIT_KEY = await AnonymousIdDao.hashIp(rateLimitAddress(clientIp));

        const cloudflareEnv = getCloudflareEnv({
            HASHED_IP,
            RATE_LIMIT_KEY,
            IS_DEPLOYED: isDeployed,
            ...rawEnv,
        });
        const skipNotifications = request.headers.get(SKIP_NOTIFICATIONS_HEADER) === "1";
        const executionCtx = cloudflareCtx as unknown as ExecutionContext;
        const polyratingsEnv = new Env(cloudflareEnv, {
            skipNotifications,
            waitUntil: (promise) => executionCtx.waitUntil(promise),
        });

        if (!cloudflareEnv.IS_DEPLOYED) {
            await ensureLocalDb(cloudflareEnv, polyratingsEnv);
        }

        const sentry = new Toucan({
            dsn: "https://a7c07e573f624b40b98f061b54877d9d@o1195960.ingest.sentry.io/6319110",
            context: cloudflareCtx,
            requestDataOptions: {
                allowedHeaders: ["user-agent"],
                allowedSearchParams: /(.*)/,
            },
        });

        const requestPath = new URL(request.url).pathname;
        if (
            request.method === "GET" &&
            (requestPath === "/sitemap.xml" || requestPath === "/sitemap.xml/")
        ) {
            try {
                const professors = await polyratingsEnv.kvDao.getAllProfessors();
                return new Response(buildSitemapXml(professors), {
                    headers: {
                        "Content-Type": "application/xml; charset=utf-8",
                        "Cache-Control": "public, max-age=3600",
                        ...CORS_HEADERS,
                    },
                });
            } catch (error) {
                sentry.captureException(error);
                return new Response("Sitemap unavailable", {
                    status: 503,
                    headers: CORS_HEADERS,
                });
            }
        }

        return fetchRequestHandler({
            endpoint: "",
            req: request,
            router: appRouter,
            batching: {
                enabled: false,
            },
            createContext: async ({ req }) => {
                const authHeader = req.headers.get("Authorization");
                const user = await polyratingsEnv.authStrategy.verify(authHeader);
                return { env: polyratingsEnv, user };
            },
            responseMeta: () => ({
                headers: {
                    "Access-Control-Max-Age": "1728000",
                    "Content-Encoding": "gzip",
                    Vary: "Accept-Encoding",
                    ...CORS_HEADERS,
                },
            }),
            onError: (errorState) => {
                if (errorState.error.code === "INTERNAL_SERVER_ERROR") {
                    sentry.captureException(errorState.error);
                }
            },
        });
    },
};

// Allows for singleton execution of ensureLocalDb
let initPromise: Promise<void> | undefined;
async function ensureLocalDb(cloudflareEnv: CloudflareEnv, polyratingsEnv: Env) {
    if (initPromise !== undefined) {
        return initPromise;
    }
    let initPromiseResolver;
    initPromise = new Promise((resolve) => {
        initPromiseResolver = resolve;
    });

    // Check to find the all professor key
    const allProfessorKey = await cloudflareEnv.POLYRATINGS_TEACHERS.get(ALL_PROFESSOR_KEY);
    if (allProfessorKey) {
        // It will be defined. Typescript does not understand promise escaping
        // oxlint-disable-next-line @typescript-eslint/no-non-null-assertion
        initPromiseResolver!();
        return initPromise;
    }

    const reqUrl =
        "https://raw.githubusercontent.com/Polyratings/polyratings-data/data/professor-dump.json";
    // oxlint-disable-next-line no-console
    console.log(`Retrieving professor data from ${reqUrl}`);
    const githubReq = await fetch(reqUrl);
    const githubJson = await githubReq.json();
    // Verify that professors are formed correctly
    const parsedProfessors = professorParser.array().parse(githubJson);
    const truncatedProfessors = parsedProfessors.map(professorToTruncatedProfessor);
    await cloudflareEnv.POLYRATINGS_TEACHERS.put(
        ALL_PROFESSOR_KEY,
        JSON.stringify(truncatedProfessors),
    );

    const PROFESSOR_BATCH_SIZE = 75;
    await mapInBatches(parsedProfessors, PROFESSOR_BATCH_SIZE, (professor) =>
        cloudflareEnv.POLYRATINGS_TEACHERS.put(professor.id, JSON.stringify(professor)),
    );

    const password = await polyratingsEnv.authStrategy.hashPassword("password");
    await polyratingsEnv.kvDao.putUser({
        username: "local",
        password,
    });

    // It will be defined. Typescript does not understand promise escaping
    // oxlint-disable-next-line @typescript-eslint/no-non-null-assertion
    initPromiseResolver!();
    return initPromise;
}
