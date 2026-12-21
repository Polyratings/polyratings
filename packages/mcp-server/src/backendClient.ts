import { z } from "zod";
import { createTRPCProxyClient, httpLink, TRPCClientError } from "@trpc/client";
import type { AppRouter } from "@backend/index";
// Resolve at runtime through the workspace link (not the "@backend/..." tsconfig alias,
// which tsx only erases for type-only imports).
import {
    COURSE_TYPES,
    DEPARTMENT_LIST,
    GRADE_LEVELS,
    GRADES,
    type Department,
} from "@polyratings/backend/src/utils/const";

export { COURSE_TYPES, DEPARTMENT_LIST, GRADE_LEVELS, GRADES };
export type { Department };

export const BULK_KEYS = ["professor-queue", "professors", "rating-log", "reports"] as const;
export type BulkKey = (typeof BULK_KEYS)[number];
export const MAX_BULK_VALUE_KEYS = 100;

const envSchema = z.object({
    POLYRATINGS_BACKEND_URL: z.string().url(),
});

let cachedEnv: z.infer<typeof envSchema> | null = null;
function getEnv() {
    if (!cachedEnv) {
        cachedEnv = envSchema.parse({
            POLYRATINGS_BACKEND_URL: process.env.POLYRATINGS_BACKEND_URL,
        });
    }
    return cachedEnv;
}

export interface Page<T> {
    total: number;
    offset: number;
    limit: number;
    hasMore: boolean;
    items: T[];
}

function emptyPage<T>(offset: number, limit: number, total = 0): Page<T> {
    return { total, offset, limit, hasMore: false, items: [] };
}

export type PolyratingsClient = ReturnType<typeof createTRPCProxyClient<AppRouter>>;

let publicClient: PolyratingsClient | null = null;
export function getPublicClient(): PolyratingsClient {
    if (!publicClient) {
        const { POLYRATINGS_BACKEND_URL } = getEnv();
        publicClient = createTRPCProxyClient<AppRouter>({
            links: [httpLink({ url: POLYRATINGS_BACKEND_URL })],
        });
    }
    return publicClient;
}

const adminClientCache = new Map<string, PolyratingsClient>();
export function getAdminClient(authToken: string): PolyratingsClient {
    const cached = adminClientCache.get(authToken);
    if (cached) return cached;
    const { POLYRATINGS_BACKEND_URL } = getEnv();
    const client = createTRPCProxyClient<AppRouter>({
        links: [
            httpLink({
                url: POLYRATINGS_BACKEND_URL,
                headers: { authorization: `Bearer ${authToken}` },
            }),
        ],
    });
    adminClientCache.set(authToken, client);
    return client;
}

// ---------------------------------------------------------------------------
// Public-client helpers
// ---------------------------------------------------------------------------

export interface ListProfessorsInput {
    search?: string;
    department?: string;
    limit?: number;
    offset?: number;
}

export async function listProfessors(input: ListProfessorsInput = {}) {
    const client = getPublicClient();
    const all = await client.professors.all.query();

    let result = all;

    if (input.search) {
        // Every word must match the first or last name, so "John Smith" and
        // "Smith, John" both find the same professor.
        const terms = input.search
            .toLowerCase()
            .split(/[\s,]+/)
            .filter(Boolean);
        result = result.filter((prof) => {
            const names = [prof.firstName, prof.lastName].map((name) => name.toLowerCase());
            return terms.every((term) => names.some((name) => name.includes(term)));
        });
    }

    if (input.department) {
        result = result.filter((prof) => prof.department === input.department);
    }

    const offset = input.offset ?? 0;
    const limit = input.limit ?? 50;
    const items = result.slice(offset, offset + limit).map((prof) => ({
        id: prof.id,
        name: `${prof.lastName}, ${prof.firstName}`,
        department: prof.department,
        overallRating: typeof prof.overallRating === "number" ? prof.overallRating : null,
    }));
    return {
        total: result.length,
        offset,
        limit,
        hasMore: offset + items.length < result.length,
        items,
    } satisfies Page<(typeof items)[number]>;
}

/**
 * Drops `termCodesChecked` (every term searched, about 50 codes) from a schedule match result.
 * Moderators only need the status and which course keys matched.
 */
export function compactScheduleMatch(match: unknown) {
    if (!match || typeof match !== "object") return match ?? null;
    const { termCodesChecked: _termCodesChecked, ...rest } = match as Record<string, unknown>;
    return rest;
}

/** Lowercase, strip accents and non-letters, so "Núñez" and "nunez" compare equal. */
export function foldName(name: string): string {
    return name
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z]/g, "");
}

/** Problems the moderation playbook asks to fix before approving a name. */
export function nameFlags(firstName: string, lastName: string): string[] {
    const flags: string[] = [];
    const full = `${firstName} ${lastName}`;
    // oxlint-disable-next-line no-control-regex
    if (/[^\x00-\x7f]/.test(full)) flags.push("non-ascii");
    if (!firstName.trim() || !lastName.trim()) flags.push("missing-part");
    if ([firstName, lastName].some((part) => part && part === part.toLowerCase()))
        flags.push("all-lowercase");
    if ([firstName, lastName].some((part) => part.length > 1 && part === part.toUpperCase()))
        flags.push("all-uppercase");
    if (full !== full.trim() || /\s{2,}/.test(full)) flags.push("extra-whitespace");
    return flags;
}

export const PENDING_SUMMARY_MAX_LIMIT = 100;
export const PENDING_FULL_MAX_LIMIT = 15;

type PendingProfessor = Awaited<
    ReturnType<PolyratingsClient["admin"]["getPendingProfessors"]["query"]>
>[number];

type LiveProfessor = Awaited<ReturnType<PolyratingsClient["professors"]["all"]["query"]>>[number];

interface DuplicateHints {
    liveByLastName: Map<string, LiveProfessor[]>;
    pendingByLastName: Map<string, PendingProfessor[]>;
}

function groupByFoldedLastName<T extends { lastName: string }>(rows: T[]): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
        const key = foldName(row.lastName);
        if (!key) continue;
        const group = groups.get(key);
        if (group) group.push(row);
        else groups.set(key, [row]);
    }
    return groups;
}

/** Candidates for the playbook's duplicate check: same last name once accents and case are folded. */
function duplicateHints(prof: PendingProfessor, hints: DuplicateHints) {
    const key = foldName(prof.lastName);
    const initial = foldName(prof.firstName).charAt(0);
    // Same department, or another department with the same first initial (a wrong-department
    // submission). Common last names otherwise pull in many unrelated professors.
    const live = (hints.liveByLastName.get(key) ?? []).filter(
        (p) => p.department === prof.department || foldName(p.firstName).charAt(0) === initial,
    );
    const pending = (hints.pendingByLastName.get(key) ?? []).filter((p) => p.id !== prof.id);
    return {
        nameFlags: nameFlags(prof.firstName, prof.lastName),
        liveSameLastName: live.map((p) => ({
            id: p.id,
            name: `${p.lastName}, ${p.firstName}`,
            department: p.department,
            numEvals: p.numEvals,
            sameDepartment: p.department === prof.department,
        })),
        pendingSameLastName: pending.map((p) => ({
            id: p.id,
            name: `${p.lastName}, ${p.firstName}`,
            department: p.department,
        })),
    };
}

function pendingSummary(prof: PendingProfessor, hints: DuplicateHints) {
    const reviews = Object.values(prof.reviews ?? {}).flat();
    return {
        id: prof.id,
        name: `${prof.lastName}, ${prof.firstName}`,
        department: prof.department,
        numReviews: reviews.length,
        courses: prof.courses,
        scheduleMatch: compactScheduleMatch(prof.scheduleMatch),
        ...duplicateHints(prof, hints),
    };
}

function pendingFull(prof: PendingProfessor, hints: DuplicateHints) {
    return {
        ...pendingSummary(prof, hints),
        firstName: prof.firstName,
        lastName: prof.lastName,
        // Grouped by course; `professor` on each review repeats the pending id, so it is dropped.
        reviews: Object.fromEntries(
            Object.entries(prof.reviews ?? {}).map(([course, list]) => [
                course,
                list.map(({ professor: _professor, ...review }) => review),
            ]),
        ),
    };
}

/**
 * Pending professors, sorted by last name, first name, then id so pages are stable while the
 * queue is unchanged. Approving or rejecting shifts later offsets; pass `ids` to re-read rows.
 */
export async function listPendingProfessors(
    token: string,
    input: { offset?: number; limit?: number; includeReviews?: boolean; ids?: string[] },
) {
    const includeReviews = input.includeReviews ?? false;
    const maxLimit = includeReviews ? PENDING_FULL_MAX_LIMIT : PENDING_SUMMARY_MAX_LIMIT;
    const limit = Math.min(input.limit ?? (includeReviews ? 5 : 50), maxLimit);
    const offset = input.offset ?? 0;

    const [all, live] = await Promise.all([
        getAdminClient(token).admin.getPendingProfessors.query(),
        getPublicClient().professors.all.query(),
    ]);
    const hints: DuplicateHints = {
        liveByLastName: groupByFoldedLastName(live),
        pendingByLastName: groupByFoldedLastName(all),
    };
    let rows = [...all].sort(
        (a, b) =>
            a.lastName.localeCompare(b.lastName) ||
            a.firstName.localeCompare(b.firstName) ||
            a.id.localeCompare(b.id),
    );
    let missingIds: string[] = [];
    if (input.ids) {
        const wanted = new Set(input.ids);
        rows = rows.filter((prof) => wanted.has(prof.id));
        const found = new Set(rows.map((prof) => prof.id));
        missingIds = input.ids.filter((id) => !found.has(id));
    }

    const page = rows.slice(offset, offset + limit);
    return {
        total: rows.length,
        offset,
        limit,
        hasMore: offset + page.length < rows.length,
        includeReviews,
        ...(missingIds.length > 0 ? { missingIds } : {}),
        items: page.map((prof) =>
            includeReviews ? pendingFull(prof, hints) : pendingSummary(prof, hints),
        ),
    };
}

export async function getProfessor(id: string) {
    return getPublicClient().professors.get.query({ id });
}

export async function getProfessors(ids: string[]) {
    const { professors } = await getPublicClient().professors.getMany.query({ ids });
    return professors;
}

// ---------------------------------------------------------------------------
// Reported-ratings enrichment
// ---------------------------------------------------------------------------

export interface ListReportedRatingsInput {
    limit?: number;
    offset?: number;
}

const reportEntrySchema = z.object({
    professorId: z.string(),
    ratingId: z.string(),
    reports: z.array(z.unknown()),
    scheduleMatch: z.unknown().optional(),
});

const ratingEntrySchema = z
    .object({
        id: z.string(),
        rating: z.string().optional(),
        anonymousIdentifier: z.string().optional(),
        overallRating: z.number().optional(),
        presentsMaterialClearly: z.number().optional(),
        recognizesStudentDifficulties: z.number().optional(),
    })
    .passthrough();

function unwrapBulkEntry(entry: unknown): unknown {
    if (entry && typeof entry === "object" && "value" in entry) {
        return (entry as { value: unknown }).value;
    }
    return entry;
}

function findRatingInProfessor(
    professor: { reviews?: Record<string, unknown[]> | null } | null | undefined,
    ratingId: string,
): { course: string; rating: z.infer<typeof ratingEntrySchema> } | null {
    const reviews = professor?.reviews ?? {};
    for (const [course, ratings] of Object.entries(reviews)) {
        if (!Array.isArray(ratings)) continue;
        for (const raw of ratings) {
            const parsed = ratingEntrySchema.safeParse(raw);
            if (parsed.success && parsed.data.id === ratingId) {
                return { course, rating: parsed.data };
            }
        }
    }
    return null;
}

export async function listReportedRatings(
    authToken: string,
    input: ListReportedRatingsInput = {},
): Promise<Page<unknown>> {
    const client = getAdminClient(authToken);
    const reportKeys = await client.admin.getBulkKeys.query("reports");

    const offset = input.offset ?? 0;
    const limit = Math.min(input.limit ?? 50, MAX_BULK_VALUE_KEYS);
    const total = reportKeys.length;
    const pagedKeys = reportKeys.slice(offset, offset + limit);
    if (pagedKeys.length === 0) return emptyPage(offset, limit, total);
    const page = (items: unknown[]): Page<unknown> => ({
        total,
        offset,
        limit,
        hasMore: offset + pagedKeys.length < total,
        items,
    });

    const reportValues = await client.admin.getBulkValues.mutate({
        bulkKey: "reports",
        keys: pagedKeys,
    });
    const reports = reportValues
        .map((entry) => reportEntrySchema.safeParse(unwrapBulkEntry(entry)))
        .flatMap((parsed) => (parsed.success ? [parsed.data] : []));

    if (reports.length === 0) return page([]);

    const uniqueProfessorIds = [...new Set(reports.map((r) => r.professorId))];
    const { professors } = await client.admin.getProfessors.query({ ids: uniqueProfessorIds });
    const professorById = new Map(
        professors
            .filter((p): p is typeof p & { id: string } => typeof p?.id === "string")
            .map((p) => [p.id, p] as const),
    );

    const foundByRatingId = new Map(
        reports.map((report) => {
            const professor = professorById.get(report.professorId);
            return [
                report.ratingId,
                professor ? findRatingInProfessor(professor, report.ratingId) : null,
            ] as const;
        }),
    );

    // The rating log is only a fallback for ratings whose live copy lacks an author id.
    // It is optional context, so a legacy entry that fails to parse must not sink the list.
    const missingAnonIds = reports
        .map((r) => r.ratingId)
        .filter((ratingId) => !foundByRatingId.get(ratingId)?.rating.anonymousIdentifier);
    const anonByRatingId = new Map<string, string>();
    if (missingAnonIds.length > 0) {
        try {
            const ratingLogEntries = await client.admin.getBulkValues.mutate({
                bulkKey: "rating-log",
                keys: missingAnonIds,
            });
            for (const entry of ratingLogEntries) {
                const parsed = ratingEntrySchema.safeParse(unwrapBulkEntry(entry));
                if (parsed.success && parsed.data.anonymousIdentifier) {
                    anonByRatingId.set(parsed.data.id, parsed.data.anonymousIdentifier);
                }
            }
        } catch {
            // Leave ratingBy null for these rather than failing the whole queue.
        }
    }

    return page(
        reports.map((report) => {
            const professor = professorById.get(report.professorId) ?? null;
            const found = foundByRatingId.get(report.ratingId) ?? null;
            return {
                ratingId: report.ratingId,
                professorId: report.professorId,
                professorName: professor
                    ? `${String(professor.lastName ?? "")}, ${String(professor.firstName ?? "")}`
                    : null,
                professorDepartment: professor ? (professor.department ?? null) : null,
                rating: found?.rating.rating ?? null,
                ratingCourse: found?.course ?? null,
                ratingBy:
                    found?.rating.anonymousIdentifier ??
                    anonByRatingId.get(report.ratingId) ??
                    null,
                ratingOverall: found?.rating.overallRating ?? null,
                ratingPresentsMaterialClearly: found?.rating.presentsMaterialClearly ?? null,
                ratingRecognizesStudentDifficulties:
                    found?.rating.recognizesStudentDifficulties ?? null,
                scheduleMatch: compactScheduleMatch(report.scheduleMatch),
                reports: report.reports,
            };
        }),
    );
}

// ---------------------------------------------------------------------------
// Submit-pending-under-existing (same endpoint as the admin UI)
// ---------------------------------------------------------------------------

export interface SubmitPendingUnderExistingResult {
    pendingProfessorId: string;
    destProfessorId: string;
    destProfessorName: string;
    submitted: number;
    message: string;
}

// Calls admin.submitPendingUnderProfessor, which copies every pending review onto the
// live professor in one write (keeping ids, post dates and anonymousIdentifiers) and
// then removes the pending row. It skips ratings already copied, so a retry is safe.
export async function submitPendingUnderExisting(
    authToken: string,
    input: { pendingProfessorId: string; destProfessorId: string },
): Promise<SubmitPendingUnderExistingResult> {
    const client = getAdminClient(authToken);

    const pendingList = await client.admin.getPendingProfessors.query();
    const pending = pendingList.find((p) => p.id === input.pendingProfessorId);
    if (!pending) {
        throw new Error(
            `Pending professor ${input.pendingProfessorId} not found in the pending queue.`,
        );
    }

    const notFound = new Error(`Destination professor ${input.destProfessorId} not found.`);
    const dest = await client.professors.get
        .query({ id: input.destProfessorId })
        .catch((err: unknown) => {
            if (err instanceof TRPCClientError && err.data?.code === "NOT_FOUND") throw notFound;
            throw err;
        });
    if (!dest) throw notFound;

    // The backend skips ratings already on the destination (a retry after a partial
    // run), so count only the ones it will actually copy.
    const destRatingIds = new Set(
        Object.values(dest.reviews ?? {})
            .flat()
            .map((rating) => rating.id),
    );

    await client.admin.submitPendingUnderProfessor.mutate({
        destId: input.destProfessorId,
        sourceId: input.pendingProfessorId,
    });

    const submitted = Object.values(pending.reviews)
        .flat()
        .filter((rating) => !destRatingIds.has(rating.id)).length;
    return {
        pendingProfessorId: input.pendingProfessorId,
        destProfessorId: input.destProfessorId,
        destProfessorName: `${dest.lastName}, ${dest.firstName}`,
        submitted,
        message: `${submitted} review(s) moved under the existing professor; pending row removed.`,
    };
}

// ---------------------------------------------------------------------------
// Schedule lookup
// ---------------------------------------------------------------------------

export interface ScheduleInstructorSearchInput {
    query: string;
    termCode?: string;
}

/** Official class-schedule instructors matching `query`, grouped per instructor by the backend. */
export async function searchScheduleInstructors(
    token: string,
    input: ScheduleInstructorSearchInput,
) {
    const result = await getAdminClient(token).admin.scheduleInstructorSearch.query(input);
    if ("unavailable" in result) {
        return {
            unavailable: true,
            note: "Schedule API unavailable (not configured, failed or timed out). Fall back to the Cal Poly directory.",
        };
    }
    return result;
}
