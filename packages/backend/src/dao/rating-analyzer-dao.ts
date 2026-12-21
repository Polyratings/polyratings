import { PendingRating } from "@backend/types/schema";
import OpenAI from "openai";
import type { Moderation } from "openai/resources/moderations";

/**
 * Moderation runs inline before a rating is accepted, so bound how long a slow or failing
 * OpenAI call can hold the submission. The SDK default is a 10 minute timeout with 2 retries.
 */
export const MODERATION_TIMEOUT_MS = 5000;
export const MODERATION_MAX_RETRIES = 1;

export type RatingAnalyzer = {
    /**
     * Returns the full moderation result (`flagged`, `categories`, `category_scores`), or
     * undefined when moderation is unavailable. Callers fail open on undefined.
     */
    analyzeRating(rating: PendingRating): Promise<Moderation | undefined>;
};

export class OpenAIDAO implements RatingAnalyzer {
    private openai: OpenAI;

    constructor(apiKey: string, accountId: string, gatewayId: string) {
        this.openai = new OpenAI({
            apiKey,
            baseURL: `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/openai`,
            timeout: MODERATION_TIMEOUT_MS,
            maxRetries: MODERATION_MAX_RETRIES,
        });
    }

    async analyzeRating(rating: PendingRating) {
        try {
            const moderation = await this.openai.moderations.create({
                model: "omni-moderation-latest",
                input: rating.rating,
            });

            const result = moderation.results[0];
            if (!result) {
                // eslint-disable-next-line no-console
                console.error(
                    `OpenAI moderation returned no result for rating ${rating.id}; accepting without moderation (fail-open)`,
                );
            }
            return result;
        } catch (err) {
            // Deliberately fail open so an OpenAI outage does not block submissions. The rating
            // log keeps `analyzedScores: null` for these ratings.
            const kind = err instanceof OpenAI.APIConnectionTimeoutError ? "timeout" : "error";
            // eslint-disable-next-line no-console
            console.error(
                `OpenAI moderation ${kind} for rating ${rating.id}; accepting without moderation (fail-open):`,
                err,
            );
            return undefined;
        }
    }
}
export class PassThroughRatingAnalyzer implements RatingAnalyzer {
    // eslint-disable-next-line class-methods-use-this, @typescript-eslint/no-unused-vars
    async analyzeRating(_: PendingRating) {
        return undefined;
    }
}
