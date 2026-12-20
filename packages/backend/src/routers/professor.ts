import { t, publicProcedure } from "@backend/trpc";
import { rateLimitedPublicProcedure } from "@backend/middleware/rate-limiter";
import { z } from "zod";
import {
    PendingProfessor,
    PendingRating,
    Professor,
    publicProfessorParser,
    ratingInputParser,
    truncatedProfessorParser,
} from "@backend/types/schema";
import { DEPARTMENT_LIST, MAX_PROFESSOR_NAME_LENGTH } from "@backend/utils/const";
import { courseNumParser, courseReviewsKey } from "@backend/utils/courseNum";
import { addRating as addRatingToProfessor, emptyProfessor } from "@backend/types/schemaHelpers";
import { pendingProfessorNotification } from "@backend/utils/discordNotifications";
import { analyzePendingProfessorScheduleMatch } from "@backend/schedule/analyzeScheduleMatch";
import { addRating, assertNotDuplicateRating, moderatePendingRating } from "./rating";

export const professorRouter = t.router({
    all: publicProcedure
        .output(truncatedProfessorParser.array())
        .query(({ ctx }) => ctx.env.kvDao.getAllProfessors()),
    get: publicProcedure
        .input(z.object({ id: z.uuid() }))
        .output(publicProfessorParser)
        .query(({ input, ctx }) => ctx.env.kvDao.getProfessor(input.id)),
    getMany: publicProcedure
        .input(z.object({ ids: z.uuid().array() }))
        .output(
            z.object({
                professors: publicProfessorParser.array(),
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
    add: rateLimitedPublicProcedure
        .input(
            z.object({
                department: z.enum(DEPARTMENT_LIST),
                firstName: z.string().trim().min(1).max(MAX_PROFESSOR_NAME_LENGTH),
                lastName: z.string().trim().min(1).max(MAX_PROFESSOR_NAME_LENGTH),
                rating: ratingInputParser.extend({
                    department: z.enum(DEPARTMENT_LIST),
                    courseNum: courseNumParser,
                }),
            }),
        )
        .mutation(async ({ ctx, input }) => {
            const allProfessors = await ctx.env.kvDao.getAllProfessors();
            const existingProfessor = allProfessors.find(
                ({ firstName, lastName, department }) =>
                    firstName === input.firstName &&
                    lastName === input.lastName &&
                    department === input.department,
            );

            if (existingProfessor) {
                await addRating({ ...input.rating, professor: existingProfessor.id }, ctx);
                return {
                    professorId: existingProfessor.id,
                    message:
                        "Your request for adding a new professor was automatically added to " +
                        `${existingProfessor.lastName}, ${existingProfessor.firstName}. ` +
                        "Please reach out to dev@polyratings.dev if this is incorrect",
                };
            }

            const professorId = crypto.randomUUID();
            const courseName = courseReviewsKey(input.rating.department, input.rating.courseNum);
            // Same checks as `ratings.add`: the server sets the anonymous id, then duplicate
            // text, moderation and a rating log entry. A rejected rating rejects the submission.
            const pendingRating: PendingRating = {
                ...input.rating,
                id: crypto.randomUUID(),
                professor: professorId,
                postDate: new Date().toISOString(),
                status: "Failed",
                error: null,
                analyzedScores: null,
                anonymousIdentifier: await ctx.env.anonymousIdDao.getIdentifier(),
            };

            const existingPendingProfessors = await ctx.env.kvDao.getAllPendingProfessors();
            const duplicatePendingProfessor = existingPendingProfessors.find(
                (prof) => prof.firstName === input.firstName && prof.lastName === input.lastName,
            );
            if (duplicatePendingProfessor) {
                pendingRating.professor = duplicatePendingProfessor.id;
                assertNotDuplicateRating(duplicatePendingProfessor.reviews, pendingRating.rating);
            }

            await moderatePendingRating(pendingRating, ctx);
            pendingRating.status = "Successful";

            if (duplicatePendingProfessor) {
                addRatingToProfessor(duplicatePendingProfessor, pendingRating, courseName);
                duplicatePendingProfessor.scheduleMatch =
                    await analyzePendingProfessorScheduleMatch(
                        ctx.env.scheduleClient,
                        duplicatePendingProfessor,
                    );
                await ctx.env.kvDao.putPendingProfessor(duplicatePendingProfessor);
                await ctx.env.kvDao.addRatingLog(pendingRating);
            } else {
                // Start empty and add the rating through the shared helper, so `courses`, stats
                // and tags all come from `reviews` (a hand-built record once stored
                // `courses: ["BUS"]`).
                const professor: PendingProfessor = emptyProfessor({
                    id: professorId,
                    firstName: input.firstName,
                    lastName: input.lastName,
                    department: input.department,
                });
                addRatingToProfessor(professor, pendingRating, courseName);
                professor.scheduleMatch = await analyzePendingProfessorScheduleMatch(
                    ctx.env.scheduleClient,
                    professor,
                );
                await ctx.env.kvDao.putPendingProfessor(professor);
                await ctx.env.kvDao.addRatingLog(pendingRating);

                const allPending = await ctx.env.kvDao.getAllPendingProfessors();
                await ctx.env.notificationDAO.notify(
                    pendingProfessorNotification(
                        professor.firstName,
                        professor.lastName,
                        professor.id,
                        professor.department,
                        courseName,
                        allPending.length,
                    ),
                );
            }

            return {
                professorId: null,
                message:
                    "Thank you for adding a professor. It will be reviewed manually and will be available soon",
            };
        }),
});
