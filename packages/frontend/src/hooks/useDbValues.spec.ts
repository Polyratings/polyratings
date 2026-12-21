import { describe, expect, it } from "vitest";
import { isAdminQueryKey } from "@/hooks/useDbValues";

describe("isAdminQueryKey", () => {
    it("matches the admin bulk queues", () => {
        expect(isAdminQueryKey(["bulk-values-professor-queue"])).toBe(true);
        expect(isAdminQueryKey(["bulk-values-reports"])).toBe(true);
    });

    it("matches trpc.admin queries", () => {
        expect(isAdminQueryKey([["admin", "getProfessors"], { input: {}, type: "query" }])).toBe(
            true,
        );
    });

    it("leaves public queries alone", () => {
        expect(isAdminQueryKey([["professors", "all"], { type: "query" }])).toBe(false);
        expect(isAdminQueryKey(["professor-page"])).toBe(false);
        expect(isAdminQueryKey([])).toBe(false);
    });
});
