import { t } from "@backend/trpc";
import { rateLimitedPublicProcedure } from "@backend/middleware/rate-limiter";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
    PendingRating,
    publicProfessorParser,
    Rating,
    ratingInputParser,
    RatingReport,
    reportInputParser,
} from "@backend/types/schema";
import { DEPARTMENT_LIST } from "@backend/utils/const";
import { courseNumParser } from "@backend/utils/courseNum";
import { Env } from "@backend/env";
import { checkModerationThresholds, flaggedCategoryNames } from "@backend/utils/moderation";
import {
    analyzeScheduleMatch,
    notApplicableMatch,
    parseSubmittedCourseKey,
    reusableScheduleMatch,
} from "@backend/schedule/analyzeScheduleMatch";
import {
    autoDeletedRatingNotification,
    findRatingCourse,
    ratingReportNotification,
} from "@backend/utils/discordNotifications";

const addRatingParser = ratingInputParser.extend({
    professor: z.uuid(),
    department: z.enum(DEPARTMENT_LIST),
    courseNum: courseNumParser,
});

/**
 * Abuse protection: rejects text that was already submitted for the same professor.
 *
 * @throws TRPCError PRECONDITION_FAILED on a duplicate.
 */
export function assertNotDuplicateRating(reviews: Record<string, Rating[]>, ratingText: string) {
    const existingRating = Object.values(reviews)
        .flat()
        .find((rating) => rating.rating.trim() === ratingText);

    if (existingRating) {
        throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
                "This review has already been submitted, please contact dev@polyratings.org for assistance",
        });
    }
}

/**
 * Runs the rating analyzer and stores its scores on `pendingRating`. A rating over a moderation
 * threshold is written to the rating log as Failed and rejected.
 *
 * @throws TRPCError PRECONDITION_FAILED when moderation rejects the rating.
 */
export async function moderatePendingRating(pendingRating: PendingRating, ctx: { env: Env }) {
    const analysis = await ctx.env.ratingAnalyzer.analyzeRating(pendingRating);
    if (!analysis) {
        return;
    }

    pendingRating.analyzedScores = analysis.category_scores;
    // Flagged-but-accepted ratings stay published; the flags are recorded for review.
    pendingRating.moderationFlagged = analysis.flagged;
    pendingRating.flaggedCategories = flaggedCategoryNames(analysis.categories);

    // Check all configured moderation thresholds
    const violation = checkModerationThresholds(analysis.category_scores, analysis.categories);

    if (violation) {
        // Store detailed violation reason for admin/debugging (not shown to user)
        pendingRating.status = "Failed";
        pendingRating.error = violation.reason;
        await ctx.env.kvDao.addRatingLog(pendingRating);

        throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
                "Sorry, we couldn't accept this review as written. Please keep ratings constructive and respectful.",
        });
    }
}

export async function addRating(input: z.infer<typeof addRatingParser>, ctx: { env: Env }) {
    // Input is a string subset of PendingRating
    const pendingRating: PendingRating = {
        id: crypto.randomUUID(),
        ...input,
        postDate: new Date().toISOString(),
        status: "Failed",
        error: null,
        analyzedScores: null,
        anonymousIdentifier: await ctx.env.anonymousIdDao.getIdentifier(),
    };

    // Abuse protection: Check if the same rating text has already been submitted for the same professor
    const professor = await ctx.env.kvDao.getProfessor(input.professor);

    if (professor.locked) {
        throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "This professor is locked and not accepting new ratings.",
        });
    }

    assertNotDuplicateRating(professor.reviews, pendingRating.rating);

    // Never reject or alter the rating based on this result.
    pendingRating.scheduleMatch = await analyzeScheduleMatch({
        client: ctx.env.scheduleClient,
        firstName: professor.firstName,
        lastName: professor.lastName,
        department: pendingRating.department,
        courseNum: pendingRating.courseNum,
        postDate: pendingRating.postDate,
    });

    await moderatePendingRating(pendingRating, ctx);

    // Update rating in processing queue
    pendingRating.status = "Successful";

    const updatedProfessor = await ctx.env.kvDao.addRating(pendingRating);

    await ctx.env.kvDao.addRatingLog(pendingRating);

    return updatedProfessor;
}

export const ratingsRouter = t.router({
    add: rateLimitedPublicProcedure
        .input(addRatingParser)
        .output(publicProfessorParser)
        .mutation(async ({ ctx, input }) => addRating(input, ctx)),
    report: rateLimitedPublicProcedure
        .input(reportInputParser.extend({ ratingId: z.uuid(), professorId: z.uuid() }))
        .mutation(async ({ ctx, input }) => {
            let professor;
            try {
                professor = await ctx.env.kvDao.getProfessor(input.professorId);
            } catch (error) {
                // If the professor no longer exists, treat stale report submissions as no-op.
                if (error instanceof TRPCError && error.code === "NOT_FOUND") {
                    return;
                }
                throw error;
            }

            // Guard against stale client caches: if the rating no longer exists, ignore the report.
            const rating = Object.values(professor.reviews)
                .flat()
                .find((r) => r.id === input.ratingId);

            if (!rating) {
                // If the rating no longer exists, ignore the report.
                return;
            }
            const course = findRatingCourse(professor.reviews, input.ratingId) ?? "Unknown course";
            const anonymousIdentifier = await ctx.env.anonymousIdDao.getIdentifier();
            const existingLog = await ctx.env.kvDao.getRatingLog(input.ratingId);
            const parsedCourse = parseSubmittedCourseKey(course);
            const scheduleMatch =
                reusableScheduleMatch(existingLog?.scheduleMatch) ??
                (parsedCourse
                    ? await analyzeScheduleMatch({
                          client: ctx.env.scheduleClient,
                          firstName: professor.firstName,
                          lastName: professor.lastName,
                          department: parsedCourse.department,
                          courseNum: parsedCourse.courseNum,
                          postDate: rating.postDate,
                      })
                    : notApplicableMatch(course));

            const ratingReport: RatingReport = {
                ratingId: input.ratingId,
                professorId: input.professorId,
                reports: [
                    {
                        email: input.email,
                        reason: input.reason,
                        anonymousIdentifier,
                    },
                ],
                scheduleMatch,
            };

            await ctx.env.kvDao.putReport(ratingReport);

            // Run unprocessed ratings through moderation; auto-delete if model rejects.
            // Skip moderation when analysis exists in rating log—it was vetted at submission.
            if (!existingLog?.analyzedScores) {
                const pendingForAnalysis: PendingRating = {
                    ...rating,
                    status: "Failed",
                    error: null,
                    analyzedScores: null,
                    courseNum: 100,
                    department: DEPARTMENT_LIST[0],
                };
                const result = await ctx.env.ratingAnalyzer.analyzeRating(pendingForAnalysis);
                if (result?.category_scores) {
                    const violation = checkModerationThresholds(
                        result.category_scores,
                        result.categories,
                    );
                    if (violation) {
                        await ctx.env.kvDao.removeRating(
                            ratingReport.professorId,
                            ratingReport.ratingId,
                        );
                        await ctx.env.kvDao.removeReport(ratingReport.ratingId);
                        await ctx.env.notificationDAO.notify(
                            autoDeletedRatingNotification(
                                professor,
                                course,
                                rating,
                                violation.reason,
                                ratingReport.reports[0].reason,
                                ratingReport.reports[0].anonymousIdentifier ?? "Unknown",
                            ),
                        );
                        return;
                    }
                }
            }

            await ctx.env.notificationDAO.notify(
                ratingReportNotification(
                    professor,
                    course,
                    rating,
                    ratingReport.reports[0].reason,
                    ratingReport.reports[0].anonymousIdentifier ?? "Unknown",
                    scheduleMatch.status,
                ),
            );
        }),
});
