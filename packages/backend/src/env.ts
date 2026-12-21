import { KVDAO } from "@backend/dao/kv-dao";
import {
    PassThroughRatingAnalyzer,
    OpenAIDAO,
    RatingAnalyzer,
} from "@backend/dao/rating-analyzer-dao";
import { AuthStrategy } from "@backend/dao/auth-strategy";
import {
    DiscordNotificationDAO,
    NoOpNotificationDao,
    NotificationDAO,
} from "@backend/dao/discord-notification-dao";
import { z } from "zod";
import { KvWrapper } from "./dao/kv-wrapper";
import { AnonymousIdDao, type WaitUntil } from "./dao/anonymous-id-dao";
import { cloudflareAccountId } from "./generated/tomlGenerated";
import { ScheduleApiClient } from "./schedule/client";

export function getCloudflareEnv(rawEnv: Record<string, unknown>): CloudflareEnv {
    if (!rawEnv?.IS_DEPLOYED) {
        // Set empty default values that will cause dep injection to replace with no-ops
        return cloudflareEnvParser.parse({
            JWT_SIGNING_KEY: "TEST_SIGNING_SECRET",
            OPENAI_API_KEY: "",
            DISCORD_WEBHOOK_URL: "",
            ENABLE_DISCORD_NOTIFICATIONS: "false",
            ...rawEnv,
        });
    }

    return cloudflareEnvParser.parse(rawEnv);
}

/** True only when the deploy config turns notifications on (production). */
function discordNotificationsForced(env: CloudflareEnv): boolean {
    const flag = env.ENABLE_DISCORD_NOTIFICATIONS;
    return flag === true || flag === "true";
}

function discordNotificationsEnabled(env: CloudflareEnv): boolean {
    if (!env.DISCORD_WEBHOOK_URL) {
        return false;
    }
    const flag = env.ENABLE_DISCORD_NOTIFICATIONS;
    if (flag === true || flag === "true") {
        return true;
    }
    if (flag === false || flag === "false") {
        return false;
    }
    // Local opt-in: webhook set and flag unset.
    return !env.IS_DEPLOYED;
}

export class Env {
    kvDao: KVDAO;

    ratingAnalyzer: RatingAnalyzer;

    authStrategy: AuthStrategy;

    notificationDAO: NotificationDAO;

    anonymousIdDao: AnonymousIdDao;

    /** Anonymous limits use `${tRPC path}_${rateLimitKey}`; one binding is enough. */
    rateLimiter: RateLimit;

    /** Login attempts, keyed per client address and per username. */
    loginRateLimiter: RateLimit;

    /** Hash of the client IPv4 address or IPv6 /64 prefix. Only used for rate limit keys. */
    rateLimitKey: string;

    scheduleClient: ScheduleApiClient;

    constructor(
        env: CloudflareEnv,
        options: { skipNotifications?: boolean; waitUntil?: WaitUntil } = {},
    ) {
        this.kvDao = new KVDAO(
            new KvWrapper(env.POLYRATINGS_TEACHERS),
            new KvWrapper(env.POLYRATINGS_USERS),
            new KvWrapper(env.PROCESSING_QUEUE),
            new KvWrapper(env.POLYRATINGS_TEACHER_APPROVAL_QUEUE),
            new KvWrapper(env.POLYRATINGS_REPORTS),
        );
        if (!env.IS_DEPLOYED && !env.OPENAI_API_KEY) {
            // eslint-disable-next-line no-console
            console.warn("Not using OpenAI Moderation API. Please set OPENAI_API_KEY to enable");
            this.ratingAnalyzer = new PassThroughRatingAnalyzer();
        } else {
            this.ratingAnalyzer = new OpenAIDAO(
                env.OPENAI_API_KEY,
                cloudflareAccountId,
                "moderation",
            );
        }
        // Anyone can send the skip header, so it only counts where notifications are not switched
        // on by config. Production sets ENABLE_DISCORD_NOTIFICATIONS="true" and ignores it.
        const skipNotifications = options.skipNotifications && !discordNotificationsForced(env);
        if (skipNotifications || !discordNotificationsEnabled(env)) {
            if (!env.IS_DEPLOYED && !env.DISCORD_WEBHOOK_URL) {
                // eslint-disable-next-line no-console
                console.warn(
                    "Not using Discord Notifier. Please set DISCORD_WEBHOOK_URL to enable",
                );
            }
            this.notificationDAO = new NoOpNotificationDao();
        } else {
            this.notificationDAO = new DiscordNotificationDAO(env.DISCORD_WEBHOOK_URL);
        }

        this.authStrategy = new AuthStrategy(env.JWT_SIGNING_KEY);

        this.anonymousIdDao = new AnonymousIdDao(
            env.HASHED_IP,
            env.POLYRATINGS_SESSIONS,
            options.waitUntil,
        );

        this.rateLimiter = env.RATE_LIMITER;
        this.loginRateLimiter = env.LOGIN_RATE_LIMITER;
        this.rateLimitKey = env.RATE_LIMIT_KEY;

        this.scheduleClient = new ScheduleApiClient(
            env.SCHEDULE_API_URL,
            env.SCHEDULE_READ_API_KEY,
        );

        if (!env.IS_DEPLOYED && !this.scheduleClient.isConfigured) {
            // eslint-disable-next-line no-console
            console.warn(
                "Schedule API not configured. Set SCHEDULE_READ_API_KEY in .dev.vars to enable schedule match checks.",
            );
        }
    }
}

export type CloudflareEnv = z.infer<typeof cloudflareEnvParser>;

// Can not really verify that the env is actually of type `KVNamespace`
// The least we can do is see if it is a non null object
const kvNamespaceParser = z.custom<KVNamespace>((n) => n && n !== null && typeof n === "object");
// Similar situation with the rateLimiter
const rateLimiterParser = z.custom<RateLimit>((l) => z.object({ limit: z.function() }).parse(l));
const cloudflareEnvParser = z.object({
    POLYRATINGS_TEACHERS: kvNamespaceParser,
    PROCESSING_QUEUE: kvNamespaceParser,
    POLYRATINGS_USERS: kvNamespaceParser,
    POLYRATINGS_TEACHER_APPROVAL_QUEUE: kvNamespaceParser,
    POLYRATINGS_REPORTS: kvNamespaceParser,
    POLYRATINGS_SESSIONS: kvNamespaceParser,
    JWT_SIGNING_KEY: z.string(),
    OPENAI_API_KEY: z.string(),
    DISCORD_WEBHOOK_URL: z.string(),
    ENABLE_DISCORD_NOTIFICATIONS: z.union([z.boolean(), z.string()]).optional(),
    IS_DEPLOYED: z.boolean(),
    HASHED_IP: z.string(),
    RATE_LIMIT_KEY: z.string(),
    RATE_LIMITER: rateLimiterParser,
    LOGIN_RATE_LIMITER: rateLimiterParser,
    SCHEDULE_API_URL: z.string().optional(),
    SCHEDULE_READ_API_KEY: z.string().optional(),
});
