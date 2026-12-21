import { z } from "zod";

/**
 * Body of `GET /v1/instructors/course-match`. The Schedule API decides coverage and matching.
 *
 * Strict on `status`, lenient on shape: unknown extra fields (e.g. a future
 * `matchedInstructors`) are stripped, but an unknown status fails the parse and the
 * rating is stored as `unavailable`. Policy: Polyratings must accept a new status
 * here, and deploy, before the Schedule API starts emitting it.
 */
export const courseMatchResponseParser = z.object({
    status: z.enum(["confirmed", "course_not_taught", "not_applicable"]),
    termCodesChecked: z.string().array(),
    matchedCourseKeys: z.string().array(),
});
export type CourseMatchResponse = z.infer<typeof courseMatchResponseParser>;

export const scheduleMatchStatusParser = z.enum([
    "confirmed",
    "course_not_taught",
    "not_applicable",
    "unavailable",
]);

/** Server-only metadata. Never copy onto public rating payloads. */
export const scheduleMatchParser = z.object({
    status: scheduleMatchStatusParser,
    termCodesChecked: z.string().array(),
    matchedCourseKeys: z.string().array(),
    submittedCourseKey: z.string(),
});
export type ScheduleMatch = z.infer<typeof scheduleMatchParser>;
export type ScheduleMatchStatus = z.infer<typeof scheduleMatchStatusParser>;

/**
 * Body of the Schedule API instructor search. Lenient: only the fields the instructor lookup reads are
 * required, and extra fields (days, time, location, status, ...) are stripped.
 */
export const instructorSearchResponseParser = z.object({
    sections: z
        .object({
            termCode: z.string(),
            courseKey: z.string(),
            instructorRaw: z.string(),
        })
        .array(),
    truncated: z.boolean().optional(),
});
export type InstructorSearchResponse = z.infer<typeof instructorSearchResponseParser>;
