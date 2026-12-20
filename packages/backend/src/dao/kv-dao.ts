import { ALL_PROFESSOR_KEY, BulkKey, BulkKeyMap } from "@backend/utils/const";
import { courseReviewsKey } from "@backend/utils/courseNum";
import { mapInBatches } from "@backend/utils/chunkArray";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
    PendingProfessor,
    pendingProfessorParser,
    PendingRating,
    pendingRatingParser,
    Professor,
    professorParser,
    RatingReport,
    ratingReportParser,
    TruncatedProfessor,
    truncatedProfessorParser,
    User,
    userParser,
} from "@backend/types/schema";
import {
    addRating as addRatingToProfessor,
    professorToTruncatedProfessor,
    removeRating,
    removeRatingsBulk as removeRatingsBulkFromProfessor,
} from "@backend/types/schemaHelpers";
import { KvWrapper } from "./kv-wrapper";

const KV_REQUESTS_PER_TRIGGER = 1000;
const THREE_WEEKS_SECONDS = 60 * 60 * 24 * 7 * 3;

// Window size for bulk KV reads. Awaited before the next window starts.
const BULK_FETCH_CONCURRENCY = 50;

export class KVDAO {
    constructor(
        private polyratingsNamespace: KvWrapper,
        private usersNamespace: KvWrapper,
        private ratingsLog: KvWrapper,
        private professorApprovalQueueNamespace: KvWrapper,
        private reportsNamespace: KvWrapper,
    ) {}

    async getAllProfessors() {
        const professorList = await this.polyratingsNamespace.safeGet(
            truncatedProfessorParser.array(),
            ALL_PROFESSOR_KEY,
        );
        if (!professorList.success) {
            throw new TRPCError({
                code: "INTERNAL_SERVER_ERROR",
                message: "Could not find any professors.",
            });
        }

        return professorList.data;
    }

    private async putAllProfessors(professorList: TruncatedProfessor[]) {
        await this.polyratingsNamespace.put(
            truncatedProfessorParser.array(),
            ALL_PROFESSOR_KEY,
            professorList,
        );
    }

    getProfessor(id: string) {
        return this.polyratingsNamespace.get(professorParser, id);
    }

    getProfessorOptional(id: string) {
        return this.polyratingsNamespace.getOptional(professorParser, id);
    }

    getBulkNamespace(bulkKey: BulkKey): { namespace: KvWrapper; parser: z.ZodType } {
        const namespaceMap: Record<BulkKey, { namespace: KvWrapper; parser: z.ZodType }> = {
            professors: { namespace: this.polyratingsNamespace, parser: professorParser },
            "professor-queue": {
                namespace: this.professorApprovalQueueNamespace,
                parser: pendingProfessorParser,
            },
            users: { namespace: this.usersNamespace, parser: userParser },
            reports: { namespace: this.reportsNamespace, parser: ratingReportParser },
            "rating-log": {
                namespace: this.ratingsLog,
                parser: pendingRatingParser,
            },
        };

        return namespaceMap[bulkKey];
    }

    async getBulkKeys(bulkKey: BulkKey): Promise<string[]> {
        const { namespace } = this.getBulkNamespace(bulkKey);
        const keys: string[] = [];
        let cursor: string | undefined;
        do {
            const options: KVNamespaceListOptions = cursor ? { cursor } : {};

            // eslint-disable-next-line no-await-in-loop
            const result = await namespace.list(options);

            // Push all key names into the keys array
            keys.push(...result.keys.map((key) => key.name));

            // Update cursor based on list_complete value
            cursor = result.list_complete === false ? result.cursor : undefined;
        } while (cursor);

        // The professors namespace also stores the truncated search index under ALL_PROFESSOR_KEY.
        if (bulkKey === "professors") {
            return keys.filter((key) => key !== ALL_PROFESSOR_KEY);
        }

        return keys;
    }

    async getBulkValues<T extends BulkKey>(
        bulkKey: T,
        keys: string[],
    ): Promise<Array<{ key: string; value: BulkKeyMap[T][number] }>> {
        if (keys.length > KV_REQUESTS_PER_TRIGGER) {
            throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Can not process more than ${KV_REQUESTS_PER_TRIGGER} keys per request`,
            });
        }
        const { namespace, parser } = this.getBulkNamespace(bulkKey);
        const requestedKeys =
            bulkKey === "professors" ? keys.filter((key) => key !== ALL_PROFESSOR_KEY) : keys;

        const flatKeyValuePairs = await mapInBatches(
            requestedKeys,
            BULK_FETCH_CONCURRENCY,
            async (key) => {
                const value = await namespace.getUnsafe(key);
                return { key, value };
            },
        );

        const validatedResults: Array<{ key: string; value: BulkKeyMap[T][number] }> = [];
        const parseFailures: string[] = [];
        for (const { key, value } of flatKeyValuePairs) {
            if (value !== null && value !== undefined) {
                const parsed = parser.safeParse(value);
                if (parsed.success) {
                    validatedResults.push({ key, value: parsed.data as BulkKeyMap[T][number] });
                } else {
                    parseFailures.push(key);
                }
            }
        }

        if (parseFailures.length > 0) {
            throw new TRPCError({
                code: "INTERNAL_SERVER_ERROR",
                message: `Failed to parse ${parseFailures.length} bulk value(s). First key: ${parseFailures[0]}`,
            });
        }

        return validatedResults;
    }

    private async assertNoNameCollision(professor: Professor) {
        const existingProfessor = await this.polyratingsNamespace.getOptional(
            professorParser,
            professor.id,
        );
        if (
            existingProfessor &&
            (existingProfessor.firstName !== professor.firstName ||
                existingProfessor.lastName !== professor.lastName)
        ) {
            throw new Error("Possible professor collision detected");
        }
    }

    async putProfessor(
        professor: Professor,
        options?: {
            skipNameCollisionDetection?: boolean;
        },
    ) {
        await this.putProfessors([professor], options);
        return professor;
    }

    /**
     * Writes each professor record, then updates the `all` search index once. Bulk admin
     * actions use this so a batch costs one index write: Workers KV allows only one write
     * per second to the same key, and repeated read-modify-writes of the index can lose updates.
     */
    async putProfessors(
        professors: Professor[],
        options?: {
            skipNameCollisionDetection?: boolean;
        },
    ) {
        if (professors.length === 0) return;
        if (new Set(professors.map((professor) => professor.id)).size !== professors.length) {
            throw new Error("putProfessors received the same professor id more than once");
        }
        if (!(options?.skipNameCollisionDetection ?? false)) {
            // Check every record before writing any, so a collision leaves nothing half-written.
            await Promise.all(professors.map((professor) => this.assertNoNameCollision(professor)));
        }

        // `professorParser` and `professorToTruncatedProfessor` both derive `courses` from
        // `reviews`, so the record and its list entry never store a stale value.
        await Promise.all(
            professors.map((professor) =>
                this.polyratingsNamespace.put(professorParser, professor.id, professor),
            ),
        );

        const profList = await this.getAllProfessors();
        // Right now we have these because of the unfortunate shape of our professor list structure.
        // TODO: Investigate better structure for the professor list
        const indexById = new Map(profList.map((entry, index) => [entry.id, index] as const));
        for (const professor of professors) {
            const truncatedProf = professorToTruncatedProfessor(professor);
            const professorIndex = indexById.get(professor.id);
            if (professorIndex === undefined) {
                indexById.set(professor.id, profList.length);
                profList.push(truncatedProf);
            } else {
                profList[professorIndex] = truncatedProf;
            }
        }

        await this.putAllProfessors(profList);
    }

    async removeProfessor(id: string) {
        await this.polyratingsNamespace.delete(id);

        const profList = await this.getAllProfessors();
        const professorIndex = profList.findIndex((t) => t.id === id);

        if (professorIndex === -1) {
            throw new Error("Professor entity existed for removal but not in all professor list");
        }

        profList.splice(professorIndex, 1);
        await this.putAllProfessors(profList);
    }

    async addRatingLog(rating: PendingRating) {
        return this.ratingsLog.put(pendingRatingParser, rating.id, rating, {
            expirationTtl: THREE_WEEKS_SECONDS,
        });
    }

    async getRatingLog(ratingId: string): Promise<PendingRating | undefined> {
        return this.ratingsLog.getOptional(pendingRatingParser, ratingId);
    }

    async addRating(newRating: PendingRating) {
        if (newRating.status !== "Successful") {
            throw new Error("Cannot add rating to KV that has not been analyzed.");
        }

        const professor = await this.getProfessor(newRating.professor);
        addRatingToProfessor(
            professor,
            newRating,
            courseReviewsKey(newRating.department, newRating.courseNum),
        );

        return this.putProfessor(professor);
    }

    async removeRating(professorId: string, ratingId: string) {
        const professor = await this.getProfessor(professorId);
        return this.removeRatingWithProfessor(professor, ratingId);
    }

    /** Mutates the given professor snapshot and persists it (avoids a redundant KV read). */
    removeRatingWithProfessor(professor: Professor, ratingId: string) {
        removeRating(professor, ratingId);
        return this.putProfessor(professor);
    }

    async removeRatingsBulk(professor: Professor, ratingIds: string[]): Promise<number> {
        const removed = removeRatingsBulkFromProfessor(professor, ratingIds);
        await this.putProfessor(professor);
        return removed;
    }

    async getUser(username: string) {
        try {
            const user = await this.usersNamespace.get(userParser, username);
            return user;
        } catch {
            throw new TRPCError({ code: "UNAUTHORIZED" });
        }
    }

    putUser(user: User) {
        return this.usersNamespace.put(userParser, user.username, user);
    }

    putPendingProfessor(professor: PendingProfessor) {
        return this.professorApprovalQueueNamespace.put(
            pendingProfessorParser,
            professor.id,
            professor,
        );
    }

    async getPendingProfessor(id: string) {
        return this.professorApprovalQueueNamespace.get(pendingProfessorParser, id);
    }

    getPendingProfessorOptional(id: string) {
        return this.professorApprovalQueueNamespace.getOptional(pendingProfessorParser, id);
    }

    async getAllPendingProfessors() {
        return this.professorApprovalQueueNamespace.getAll(pendingProfessorParser);
    }

    removePendingProfessor(id: string) {
        return this.professorApprovalQueueNamespace.delete(id);
    }

    async getReport(ratingId: string) {
        return this.reportsNamespace.get(ratingReportParser, ratingId);
    }

    getReportOptional(ratingId: string) {
        return this.reportsNamespace.getOptional(ratingReportParser, ratingId);
    }

    async putReport(report: RatingReport): Promise<void> {
        const existingReport = await this.reportsNamespace.getOptional(
            ratingReportParser,
            report.ratingId,
        );

        if (existingReport) {
            existingReport.reports = existingReport.reports.concat(report.reports);
            if (report.scheduleMatch) {
                existingReport.scheduleMatch = report.scheduleMatch;
            }
            await this.reportsNamespace.put(ratingReportParser, report.ratingId, existingReport);
        } else {
            await this.reportsNamespace.put(ratingReportParser, report.ratingId, report);
        }
    }

    async removeReport(ratingId: string) {
        await this.reportsNamespace.delete(ratingId);
    }
}
