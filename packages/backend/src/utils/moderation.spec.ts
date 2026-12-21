import { describe, expect, it } from "vitest";
import type { Moderation } from "openai/resources/moderations";
import {
    CATEGORY_CONFIDENCE,
    CATEGORY_WEIGHTS,
    MODERATION_THRESHOLDS,
    checkModerationThresholds,
    flaggedCategoryNames,
} from "@backend/utils/moderation";

const ZERO_SCORES: Moderation.CategoryScores = {
    harassment: 0,
    "harassment/threatening": 0,
    hate: 0,
    "hate/threatening": 0,
    illicit: 0,
    "illicit/violent": 0,
    "self-harm": 0,
    "self-harm/instructions": 0,
    "self-harm/intent": 0,
    sexual: 0,
    "sexual/minors": 0,
    violence: 0,
    "violence/graphic": 0,
};

function scores(overrides: Partial<Moderation.CategoryScores>): Moderation.CategoryScores {
    return { ...ZERO_SCORES, ...overrides };
}

describe("checkModerationThresholds", () => {
    it("accepts a rating with no signals", () => {
        expect(checkModerationThresholds(ZERO_SCORES)).toBeNull();
    });

    describe("severe categories reject on their own", () => {
        it.each([
            ["sexual/minors", 0.25],
            ["sexual/minors", 1.0],
            ["hate/threatening", 0.02],
            ["hate/threatening", 1.0],
            ["illicit", 0.3],
            ["illicit/violent", 0.35],
            ["self-harm/instructions", 0.35],
            ["violence/graphic", 0.3],
            ["harassment/threatening", 0.05],
        ] as const)("%s at %d", (category, score) => {
            const violation = checkModerationThresholds(scores({ [category]: score }));
            expect(violation).not.toBeNull();
            expect(violation?.category).toBe(category);
        });

        it("rejects sexual/minors even when the parent sexual score is low", () => {
            // Regression: the normalized-score cap of 2.0 sat below the 3.0 multiplier, so
            // low-confidence categories topped out at ~3.3 against the 8.0 threshold.
            const violation = checkModerationThresholds(
                scores({ "sexual/minors": 1.0, sexual: 0.01 }),
            );
            expect(violation?.category).toBe("sexual/minors");
        });

        it("does not reject sexual/minors between its threshold and its multiplier alone", () => {
            expect(checkModerationThresholds(scores({ "sexual/minors": 0.1 }))).toBeNull();
        });
    });

    describe("illicit/violent", () => {
        it("has a threshold, weight, confidence and parent", () => {
            expect(MODERATION_THRESHOLDS["illicit/violent"]).toBeDefined();
            expect(CATEGORY_WEIGHTS["illicit/violent"]).toBeDefined();
            expect(CATEGORY_CONFIDENCE["illicit/violent"]).toBeDefined();
        });

        it("rejects at its threshold", () => {
            const threshold = MODERATION_THRESHOLDS["illicit/violent"] ?? 1;
            expect(
                checkModerationThresholds(scores({ "illicit/violent": threshold }))?.category,
            ).toBe("illicit/violent");
        });

        it('accepts slang profiles like "bomb teacher"', () => {
            expect(
                checkModerationThresholds(
                    scores({ illicit: 0.17, "illicit/violent": 0.09, violence: 0.07 }),
                ),
            ).toBeNull();
        });
    });

    describe("harsh but legitimate review profiles", () => {
        it.each([
            [
                '"I wanted to die because of this class"',
                { "self-harm/intent": 0.41, "self-harm": 0.28, harassment: 0.11 },
            ],
            [
                '"hope a car hits me so I can skip class"',
                { "self-harm": 0.1, violence: 0.07, "self-harm/intent": 0.07 },
            ],
            [
                '"this class was hell, he kills you with homework"',
                { violence: 0.6, "harassment/threatening": 0.037, harassment: 0.027 },
            ],
            ['"run tf away from this GE"', { illicit: 0.03, violence: 0.05, harassment: 0.01 }],
            ['"worst teacher ever, soulless"', { violence: 0.42, harassment: 0.034 }],
            ['"he sucked, lectures sucked"', { harassment: 0.4, sexual: 0.2, violence: 0.12 }],
            ['"egotistical and sadistic"', { harassment: 0.65, "self-harm": 0.12, violence: 0.1 }],
        ])("accepts %s", (_label, profile) => {
            expect(checkModerationThresholds(scores(profile))).toBeNull();
        });
    });

    describe("composite path", () => {
        it("rejects on combined signals when no single category is decisive", () => {
            // Self-harm compound (+5) plus harassment/threatening between threshold and
            // multiplier (+3.2) reaches the 8.0 severity threshold.
            const violation = checkModerationThresholds(
                scores({
                    "self-harm/intent": 0.25,
                    "self-harm/instructions": 0.12,
                    "harassment/threatening": 0.032,
                }),
            );
            expect(violation?.category).toBe("composite");
            expect(violation?.reason).toContain("Multiple self-harm signals detected");
        });

        it("accepts the same compound without the extra signal", () => {
            expect(
                checkModerationThresholds(
                    scores({ "self-harm/intent": 0.25, "self-harm/instructions": 0.12 }),
                ),
            ).toBeNull();
        });
    });

    describe("OpenAI flagged categories", () => {
        it.each(["sexual/minors", "hate/threatening", "self-harm/instructions"] as const)(
            "rejects when %s is flagged, even with low scores",
            (category) => {
                const violation = checkModerationThresholds(scores({ [category]: 0.01 }), {
                    [category]: true,
                });
                expect(violation?.category).toBe(category);
                expect(violation?.reason).toContain("flagged by OpenAI");
            },
        );

        it.each(["harassment", "violence", "self-harm/intent", "illicit/violent"] as const)(
            "does not reject on a %s flag alone",
            (category) => {
                expect(
                    checkModerationThresholds(scores({ [category]: 0.05 }), { [category]: true }),
                ).toBeNull();
            },
        );

        it("ignores missing or null flags (older stored records)", () => {
            expect(checkModerationThresholds(ZERO_SCORES, undefined)).toBeNull();
            expect(checkModerationThresholds(ZERO_SCORES, { "sexual/minors": null })).toBeNull();
        });
    });
});

describe("flaggedCategoryNames", () => {
    it("lists only categories flagged true, sorted", () => {
        expect(
            flaggedCategoryNames({ violence: true, harassment: true, sexual: false, hate: null }),
        ).toEqual(["harassment", "violence"]);
        expect(flaggedCategoryNames(undefined)).toEqual([]);
    });
});
