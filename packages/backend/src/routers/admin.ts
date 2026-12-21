import { t, protectedProcedure, type Context } from "@backend/trpc";
import { z } from "zod";
import {
    addRating,
    patchRating,
    removeRatingsBulk as removeRatingsFromProfessor,
} from "@backend/types/schemaHelpers";
import {
    bulkKeys,
    COURSE_TYPES,
    DEPARTMENT_LIST,
    GRADES,
    GRADE_LEVELS,
} from "@backend/utils/const";
import { TRPCError } from "@trpc/server";
import { analyzePendingProfessorScheduleMatch } from "@backend/schedule/analyzeScheduleMatch";
import { hasLongSearchWord, lookupScheduleInstructors } from "@backend/schedule/instructorSearch";
import { PendingProfessor, Professor, professorParser, RatingReport } from "@backend/types/schema";
import { courseKeyParser } from "@backend/utils/courseNum";
import {
    bulkRatingDeletionNotification,
    adminRatingDeletionNotification,
    adminRatingPatchNotification,
    findRating,
    findRatingCourse,
} from "@backend/utils/discordNotifications";

const changeDepartmentParser = z.object({
    professorId: z.uuid(),
    department: z.enum(DEPARTMENT_LIST),
});

const changeNameParser = z.object({
    professorId: z.uuid(),
    firstName: z.string().trim(),
    lastName: z.string().trim(),
});

const scheduleInstructorSearchParser = z.object({
    query: z
        .string()
        .trim()
        .max(100)
        .refine(hasLongSearchWord, "query needs a word of at least 3 letters or digits"),
    termCode: z
        .string()
        .trim()
        .regex(/^\d{4}$/, "termCode is a 4-digit Cal Poly term code")
        .optional(),
});

const lockProfessorParser = z.object({
    professorId: z.uuid(),
    locked: z.boolean(),
    lockedMessage: z.string().optional(),
});

const MAX_REASON_LENGTH = 600;
/** Upper bound for bulk admin batches; keeps one request well inside Worker subrequest limits. */
const MAX_BULK_ADMIN_IDS = 50;
const bulkIdsParser = z.array(z.uuid()).min(1).max(MAX_BULK_ADMIN_IDS);

function getProfessorRatingIds(professor: Professor): Set<string> {
    return new Set(
        Object.values(professor.reviews).flatMap((ratings) => ratings.map((rating) => rating.id)),
    );
}

async function requireProfessor(ctx: Context, professorId: string): Promise<Professor> {
    const professor = await ctx.env.kvDao.getProfessorOptional(professorId);
    if (!professor) {
        throw new TRPCError({
            code: "NOT_FOUND",
            message: `Professor with id ${professorId} does not exist.`,
        });
    }
    return professor;
}

async function requirePendingProfessor(
    ctx: Context,
    professorId: string,
): Promise<PendingProfessor> {
    const professor = await ctx.env.kvDao.getPendingProfessorOptional(professorId);
    if (!professor) {
        throw new TRPCError({
            code: "NOT_FOUND",
            message: `Pending professor with id ${professorId} does not exist.`,
        });
    }
    return professor;
}

async function requireReport(ctx: Context, reportId: string): Promise<RatingReport> {
    const report = await ctx.env.kvDao.getReportOptional(reportId);
    if (!report) {
        throw new TRPCError({
            code: "NOT_FOUND",
            message: `Report for rating id ${reportId} does not exist.`,
        });
    }
    return report;
}

async function removeReportBestEffort(
    kvDao: { removeReport(ratingId: string): Promise<void> },
    ratingId: string,
): Promise<void> {
    try {
        await kvDao.removeReport(ratingId);
    } catch (error) {
        // Do not fail the primary deletion path if report cleanup fails; the
        // report can be retried by future moderation actions. Log so the
        // failure is visible in Workers tails / Sentry.
        // eslint-disable-next-line no-console
        console.error(
            `Best-effort removeReport failed for ratingId=${ratingId}:`,
            error instanceof Error ? (error.stack ?? error.message) : error,
        );
    }
}

function getRatingsByAnonymousIdentifier(
    professor: { reviews: Record<string, { anonymousIdentifier?: string }[]> },
    anonymousIdentifier: string,
) {
    return Object.entries(professor.reviews).flatMap(([course, ratings]) =>
        ratings
            .filter((rating) => rating.anonymousIdentifier === anonymousIdentifier)
            .map((rating) => ({ course, ...rating })),
    );
}

export const adminRouter = t.router({
    removeRating: protectedProcedure
        .input(z.object({ professorId: z.uuid(), ratingId: z.uuid() }))
        .mutation(async ({ ctx, input: { professorId, ratingId } }) => {
            const professor = await requireProfessor(ctx, professorId);
            if (!getProfessorRatingIds(professor).has(ratingId)) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: `Rating with id ${ratingId} does not exist on professor ${professorId}.`,
                });
            }
            const rating = findRating(professor.reviews, ratingId);
            const course = findRatingCourse(professor.reviews, ratingId) ?? "Unknown course";
            await ctx.env.kvDao.removeRatingWithProfessor(professor, ratingId);
            await removeReportBestEffort(ctx.env.kvDao, ratingId);
            if (rating) {
                await ctx.env.notificationDAO.notify(
                    adminRatingDeletionNotification(ctx.user!.username, professor, course, rating),
                );
            }
        }),
    removeRatingsBulk: protectedProcedure
        .input(
            z.object({
                professorId: z.uuid(),
                ratingIds: z.array(z.uuid()).min(1).max(50),
                reason: z
                    .string()
                    .trim()
                    .min(1, "Reason is required")
                    .max(
                        MAX_REASON_LENGTH,
                        `Reason must be at most ${MAX_REASON_LENGTH} characters`,
                    ),
            }),
        )
        .mutation(async ({ ctx, input: { professorId, ratingIds, reason } }) => {
            const professor = await requireProfessor(ctx, professorId);
            const existingRatingIds = getProfessorRatingIds(professor);
            const removedRatingIds = [
                ...new Set(ratingIds.filter((ratingId) => existingRatingIds.has(ratingId))),
            ];
            if (removedRatingIds.length === 0) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message:
                        "None of the requested ratings exist on this professor. They may have already been deleted.",
                });
            }
            const removed = await ctx.env.kvDao.removeRatingsBulk(professor, ratingIds);
            await Promise.all(
                removedRatingIds.map((ratingId) => removeReportBestEffort(ctx.env.kvDao, ratingId)),
            );
            await ctx.env.notificationDAO.notify(
                bulkRatingDeletionNotification(
                    ctx.user!.username,
                    removed,
                    professor,
                    removedRatingIds,
                    reason,
                ),
            );
            return { removed };
        }),
    getPendingProfessors: protectedProcedure.query(({ ctx }) =>
        ctx.env.kvDao.getAllPendingProfessors(),
    ),
    approvePendingProfessor: protectedProcedure.input(z.uuid()).mutation(async ({ ctx, input }) => {
        const pendingProfessor = await requirePendingProfessor(ctx, input);

        // scheduleMatch is queue-only and must not be stored on the published professor.
        await ctx.env.kvDao.putProfessor(professorParser.parse(pendingProfessor));
        await ctx.env.kvDao.removePendingProfessor(input);
    }),
    /**
     * Approve several pending professors with one write to the `all` index.
     * Ids with no pending row are returned in `notFound` instead of failing the batch.
     */
    approvePendingProfessorsBulk: protectedProcedure
        .input(bulkIdsParser)
        .mutation(async ({ ctx, input }) => {
            const ids = [...new Set(input)];
            const pending = await Promise.all(
                ids.map((id) => ctx.env.kvDao.getPendingProfessorOptional(id)),
            );
            const found = pending.filter((row): row is PendingProfessor => row !== undefined);
            const foundIds = new Set(found.map((row) => row.id));

            // scheduleMatch is queue-only and must not be stored on the published professor.
            await ctx.env.kvDao.putProfessors(found.map((row) => professorParser.parse(row)));
            await Promise.all(found.map((row) => ctx.env.kvDao.removePendingProfessor(row.id)));

            return {
                approved: found.map((row) => row.id),
                notFound: ids.filter((id) => !foundIds.has(id)),
            };
        }),
    /** Returns whether a pending row existed, so callers can tell a wrong id from a rejection. */
    rejectPendingProfessor: protectedProcedure.input(z.uuid()).mutation(async ({ input, ctx }) => {
        const existed = (await ctx.env.kvDao.getPendingProfessorOptional(input)) !== undefined;
        if (existed) {
            await ctx.env.kvDao.removePendingProfessor(input);
        }
        return { rejected: existed };
    }),
    /**
     * Copy every rating from a pending professor onto an existing professor in a
     * single KV read-modify-write, then remove the pending record.
     * Idempotent on rating id so a retry after a failed pending-delete is safe.
     */
    submitPendingUnderProfessor: protectedProcedure
        .input(z.object({ destId: z.uuid(), sourceId: z.uuid() }))
        .mutation(async ({ ctx, input: { destId, sourceId } }) => {
            const [destProfessor, sourceProfessor] = await Promise.all([
                requireProfessor(ctx, destId),
                requirePendingProfessor(ctx, sourceId),
            ]);

            if (destProfessor.locked) {
                throw new TRPCError({
                    code: "PRECONDITION_FAILED",
                    message: "This professor is locked and not accepting new ratings.",
                });
            }

            const sourceRatings = Object.values(sourceProfessor.reviews).flat();
            if (sourceRatings.length === 0) {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Pending professor has no ratings to submit.",
                });
            }

            const existingIds = getProfessorRatingIds(destProfessor);
            let copied = 0;
            Object.entries(sourceProfessor.reviews).forEach(([course, ratings]) => {
                ratings.forEach((rating) => {
                    if (!existingIds.has(rating.id)) {
                        addRating(destProfessor, rating, course);
                        copied += 1;
                    }
                });
            });

            if (copied > 0) {
                await ctx.env.kvDao.putProfessor(destProfessor);
            }
            await ctx.env.kvDao.removePendingProfessor(sourceId);
        }),
    removeProfessor: protectedProcedure.input(z.uuid()).mutation(async ({ input, ctx }) => {
        await ctx.env.kvDao.removeProfessor(input);
    }),

    // Takes reviews of target professor and applies them to dest and then removes the target professor
    mergeProfessor: protectedProcedure
        .input(z.object({ destId: z.uuid(), sourceId: z.uuid() }))
        .mutation(async ({ ctx, input: { destId, sourceId } }) => {
            const [destProfessor, sourceProfessor] = await Promise.all([
                requireProfessor(ctx, destId),
                requireProfessor(ctx, sourceId),
            ]);

            Object.entries(sourceProfessor.reviews).forEach(([course, ratings]) => {
                ratings.forEach((rating) => addRating(destProfessor, rating, course));
            });

            await ctx.env.kvDao.putProfessor(destProfessor);
            await ctx.env.kvDao.removeProfessor(sourceProfessor.id);
        }),
    changeProfessorDepartment: protectedProcedure
        .input(changeDepartmentParser)
        .mutation(async ({ ctx, input: { professorId, department } }) => {
            const professor = await requireProfessor(ctx, professorId);
            professor.department = department;
            await ctx.env.kvDao.putProfessor(professor);
        }),
    changePendingProfessorDepartment: protectedProcedure
        .input(changeDepartmentParser)
        .mutation(async ({ ctx, input: { professorId, department } }) => {
            const professor = await requirePendingProfessor(ctx, professorId);
            professor.department = department;
            await ctx.env.kvDao.putPendingProfessor(professor);
        }),
    changeProfessorName: protectedProcedure
        .input(changeNameParser)
        .mutation(async ({ ctx, input: { professorId, firstName, lastName } }) => {
            const professor = await requireProfessor(ctx, professorId);
            professor.firstName = firstName;
            professor.lastName = lastName;
            await ctx.env.kvDao.putProfessor(professor, { skipNameCollisionDetection: true });
        }),
    changePendingProfessorName: protectedProcedure
        .input(changeNameParser)
        .mutation(async ({ ctx, input: { professorId, firstName, lastName } }) => {
            const professor = await requirePendingProfessor(ctx, professorId);
            professor.firstName = firstName;
            professor.lastName = lastName;
            professor.scheduleMatch = await analyzePendingProfessorScheduleMatch(
                ctx.env.scheduleClient,
                professor,
            );
            await ctx.env.kvDao.putPendingProfessor(professor);
        }),
    /**
     * Searches the official class schedule (Schedule API) for instructors by name: schedule
     * spelling, subjects, courses and terms taught. Read-only; `unavailable` when the Schedule
     * API is not configured or the call fails.
     */
    scheduleInstructorSearch: protectedProcedure
        .input(scheduleInstructorSearchParser)
        .query(({ ctx, input: { query, termCode } }) =>
            lookupScheduleInstructors(ctx.env.scheduleClient, query, termCode),
        ),
    lockProfessor: protectedProcedure
        .input(lockProfessorParser)
        .mutation(async ({ ctx, input: { professorId, locked, lockedMessage } }) => {
            const professor = await requireProfessor(ctx, professorId);
            professor.locked = locked;
            professor.lockedMessage = locked ? lockedMessage : undefined;
            await ctx.env.kvDao.putProfessor(professor);
        }),
    getBulkKeys: protectedProcedure
        .input(z.enum(bulkKeys))
        .query(({ input, ctx }) => ctx.env.kvDao.getBulkKeys(input)),
    // Mark as mutation to not have url issues
    getBulkValues: protectedProcedure
        .input(z.object({ bulkKey: z.enum(bulkKeys), keys: z.string().array() }))
        .mutation(({ ctx, input: { bulkKey, keys } }) =>
            ctx.env.kvDao.getBulkValues(bulkKey, keys),
        ),
    getProfessors: protectedProcedure
        .input(z.object({ ids: z.uuid().array() }))
        .output(
            z.object({
                professors: professorParser.array(),
                missingIds: z.uuid().array(),
            }),
        )
        .query(async ({ input, ctx }) => {
            const results = await Promise.all(
                input.ids.map((id) => ctx.env.kvDao.getProfessorOptional(id)),
            );
            return {
                professors: results.filter((p): p is Professor => p !== undefined),
                missingIds: input.ids.filter((_, index) => !results[index]),
            };
        }),
    getRatingsByAnonymousIdentifier: protectedProcedure
        .input(
            z.object({
                professorId: z.uuid(),
                anonymousIdentifier: z.string().trim().min(1).max(256),
            }),
        )
        .query(async ({ ctx, input: { professorId, anonymousIdentifier } }) => {
            const professor = await requireProfessor(ctx, professorId);
            return getRatingsByAnonymousIdentifier(professor, anonymousIdentifier);
        }),
    /**
     * Correct a rating's metadata (course, grade, grade level, course type) at the
     * author's request. Text, stars and tags are the author's opinion and cannot be
     * edited here. `reason` records how the author asked for the change.
     */
    patchRating: protectedProcedure
        .input(
            z
                .object({
                    professorId: z.uuid(),
                    ratingId: z.uuid(),
                    course: courseKeyParser.optional(),
                    grade: z.enum(GRADES).optional(),
                    gradeLevel: z.enum(GRADE_LEVELS).optional(),
                    courseType: z.enum(COURSE_TYPES).optional(),
                    reason: z
                        .string()
                        .trim()
                        .min(1, "Reason is required")
                        .max(
                            MAX_REASON_LENGTH,
                            `Reason must be at most ${MAX_REASON_LENGTH} characters`,
                        ),
                })
                .strict()
                .refine(
                    (input) =>
                        input.course !== undefined ||
                        input.grade !== undefined ||
                        input.gradeLevel !== undefined ||
                        input.courseType !== undefined,
                    { message: "At least one field to patch must be provided." },
                ),
        )
        .mutation(async ({ ctx, input: { professorId, ratingId, reason, ...patch } }) => {
            const professor = await requireProfessor(ctx, professorId);
            if (!getProfessorRatingIds(professor).has(ratingId)) {
                throw new TRPCError({
                    code: "NOT_FOUND",
                    message: `Rating with id ${ratingId} does not exist on professor ${professorId}.`,
                });
            }
            const oldCourse = findRatingCourse(professor.reviews, ratingId) ?? "Unknown course";
            const before = { ...findRating(professor.reviews, ratingId)! };
            const unchanged =
                (patch.course === undefined || patch.course === oldCourse) &&
                (patch.grade === undefined || patch.grade === before.grade) &&
                (patch.gradeLevel === undefined || patch.gradeLevel === before.gradeLevel) &&
                (patch.courseType === undefined || patch.courseType === before.courseType);
            if (unchanged) {
                throw new TRPCError({
                    code: "PRECONDITION_FAILED",
                    message: `Rating ${ratingId} already has these values.`,
                });
            }
            const updated = patchRating(professor, ratingId, patch);
            await ctx.env.kvDao.putProfessor(professor);
            const newCourse = findRatingCourse(professor.reviews, ratingId) ?? oldCourse;
            await ctx.env.notificationDAO.notify(
                adminRatingPatchNotification(
                    ctx.user!.username,
                    professor,
                    { course: oldCourse, rating: before },
                    { course: newCourse, rating: updated },
                    reason,
                ),
            );
            return {
                success: true,
                ratingId,
                course: newCourse,
                grade: updated.grade,
                gradeLevel: updated.gradeLevel,
                courseType: updated.courseType,
            };
        }),
    /** Returns whether a report existed, so callers can tell a wrong id from a kept rating. */
    removeReport: protectedProcedure.input(z.uuid()).mutation(async ({ ctx, input }) => {
        const existed = (await ctx.env.kvDao.getReportOptional(input)) !== undefined;
        if (existed) {
            await ctx.env.kvDao.removeReport(input);
        }
        return { removed: existed };
    }),
    actOnReport: protectedProcedure.input(z.uuid()).mutation(async ({ ctx, input }) => {
        const report = await requireReport(ctx, input);
        const professor = await ctx.env.kvDao.getProfessorOptional(report.professorId);
        if (!professor) {
            await removeReportBestEffort(ctx.env.kvDao, input);
            return;
        }
        if (!getProfessorRatingIds(professor).has(report.ratingId)) {
            await removeReportBestEffort(ctx.env.kvDao, input);
            return;
        }
        await ctx.env.kvDao.removeRatingWithProfessor(professor, report.ratingId);
        await removeReportBestEffort(ctx.env.kvDao, input);
    }),
    /**
     * Bulk version of actOnReport: removes every reported rating, writing each affected
     * professor once and the `all` index once, then clears the reports. Reports whose
     * professor or rating is already gone are cleared and listed in `alreadyGone`.
     */
    actOnReportsBulk: protectedProcedure.input(bulkIdsParser).mutation(async ({ ctx, input }) => {
        const ids = [...new Set(input)];
        const reports = await Promise.all(ids.map((id) => ctx.env.kvDao.getReportOptional(id)));
        const found = reports.filter((report): report is RatingReport => report !== undefined);
        const foundIds = new Set(found.map((report) => report.ratingId));

        const ratingIdsByProfessor = new Map<string, string[]>();
        for (const report of found) {
            const list = ratingIdsByProfessor.get(report.professorId) ?? [];
            list.push(report.ratingId);
            ratingIdsByProfessor.set(report.professorId, list);
        }

        const removed: string[] = [];
        const changedProfessors: Professor[] = [];
        await Promise.all(
            [...ratingIdsByProfessor].map(async ([professorId, ratingIds]) => {
                const professor = await ctx.env.kvDao.getProfessorOptional(professorId);
                if (!professor) return;
                const existing = getProfessorRatingIds(professor);
                const present = ratingIds.filter((ratingId) => existing.has(ratingId));
                if (present.length === 0) return;
                removeRatingsFromProfessor(professor, present);
                changedProfessors.push(professor);
                removed.push(...present);
            }),
        );

        await ctx.env.kvDao.putProfessors(changedProfessors);
        await Promise.all(
            found.map((report) => removeReportBestEffort(ctx.env.kvDao, report.ratingId)),
        );

        const removedSet = new Set(removed);
        return {
            removed,
            alreadyGone: found
                .map((report) => report.ratingId)
                .filter((ratingId) => !removedSet.has(ratingId)),
            notFound: ids.filter((id) => !foundIds.has(id)),
        };
    }),
});
