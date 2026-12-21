import { afterEach, describe, expect, it, vi } from "vitest";
import { ScheduleApiClient, SCHEDULE_SEARCH_TIMEOUT_MS } from "@backend/schedule/client";
import {
    groupScheduleInstructors,
    hasLongSearchWord,
    lookupScheduleInstructors,
    nameMatchesQuery,
    parseScheduleName,
    splitInstructors,
    type InstructorSearchClient,
} from "@backend/schedule/instructorSearch";

function section(termCode: string, courseKey: string, instructorRaw: string) {
    return { termCode, courseKey, instructorRaw };
}

describe("splitInstructors", () => {
    it("splits co-teachers on slashes and newlines", () => {
        expect(splitInstructors("Smith, John / Doe, Jane")).toEqual(["Smith, John", "Doe, Jane"]);
        expect(splitInstructors("Smith, John,\nDoe, Jane")).toEqual(["Smith, John", "Doe, Jane"]);
    });

    it.each(["Staff", "TBA", "tbd", "To be announced", "  "])("drops placeholder %j", (raw) => {
        expect(splitInstructors(raw)).toEqual([]);
    });

    it("drops placeholders among co-teachers", () => {
        expect(splitInstructors("Smith, John / Staff")).toEqual(["Smith, John"]);
    });
});

describe("nameMatchesQuery", () => {
    it("needs every query word to prefix a word of the name", () => {
        expect(nameMatchesQuery("Smith, John", ["smi", "jo"])).toBe(true);
        expect(nameMatchesQuery("Smith, John", ["smi", "ja"])).toBe(false);
        expect(nameMatchesQuery("Smith, John", ["mith"])).toBe(false);
    });

    it("ignores accents, case and punctuation", () => {
        expect(nameMatchesQuery("Núñez, Ana", ["nunez"])).toBe(true);
        expect(nameMatchesQuery("O'Brien, Pat", ["obrien"])).toBe(true);
        expect(nameMatchesQuery("O'Brien, Pat", ["brien"])).toBe(true);
    });

    it("never matches an empty query", () => {
        expect(nameMatchesQuery("Smith, John", [])).toBe(false);
    });
});

describe("hasLongSearchWord", () => {
    it("requires a word of 3+ letters or digits", () => {
        expect(hasLongSearchWord("Li")).toBe(false);
        expect(hasLongSearchWord("a b")).toBe(false);
        expect(hasLongSearchWord("Li Wei")).toBe(true);
        expect(hasLongSearchWord("Núñ")).toBe(true);
    });
});

describe("parseScheduleName", () => {
    it("parses Last, First", () => {
        expect(parseScheduleName("Medeiros De Paula, Ana Maria")).toEqual({
            firstName: "Ana Maria",
            lastName: "Medeiros De Paula",
        });
    });

    it("falls back to the last word without a comma", () => {
        expect(parseScheduleName("John Smith")).toEqual({ firstName: "John", lastName: "Smith" });
        expect(parseScheduleName("Smith")).toEqual({ firstName: "", lastName: "Smith" });
    });
});

describe("groupScheduleInstructors", () => {
    it("groups sections per instructor and keeps only the instructors the query names", () => {
        const instructors = groupScheduleInstructors("smith", {
            sections: [
                section("2258", "CSC 357", "Smith, John"),
                section("2262", "csc  1357", "Smith, John / Doe, Jane"),
                section("2262", "CPE 1315", "Smith, John"),
                section("2252", "MATH 141", "Smith, Mary"),
                section("2262", "GEOG 101", "Staff"),
            ],
        });

        expect(instructors).toEqual([
            {
                scheduleName: "Smith, John",
                otherScheduleNames: [],
                firstName: "John",
                lastName: "Smith",
                subjects: ["CPE", "CSC"],
                departmentHints: ["CPE", "CSC"],
                courseKeys: ["CPE 1315", "CSC 1357", "CSC 357"],
                termCodes: ["2262", "2258"],
                latestTerm: "2262",
                sectionCount: 3,
            },
            {
                scheduleName: "Smith, Mary",
                otherScheduleNames: [],
                firstName: "Mary",
                lastName: "Smith",
                subjects: ["MATH"],
                departmentHints: ["MATH"],
                courseKeys: ["MATH 141"],
                termCodes: ["2252"],
                latestTerm: "2252",
                sectionCount: 1,
            },
        ]);
    });

    it("merges spellings that differ only in accents and keeps the most common one", () => {
        const [instructor, ...rest] = groupScheduleInstructors("nunez", {
            sections: [
                section("2262", "SPAN 101", "Núñez, Ana"),
                section("2258", "SPAN 102", "Núñez, Ana"),
                section("2252", "SPAN 101", "Nunez, Ana"),
            ],
        });
        expect(rest).toEqual([]);
        expect(instructor.scheduleName).toBe("Núñez, Ana");
        expect(instructor.sectionCount).toBe(3);
    });

    it("merges one person across the old and new schedule name formats", () => {
        const [instructor, ...rest] = groupScheduleInstructors("kantor", {
            sections: [
                section("2244", "CHEM 216", "Kantorowski, Eric J"),
                section("2242", "CHEM 217", "Kantorowski, Eric J"),
                section("2268", "CHEM 2242", "Eric Kantorowski"),
            ],
        });
        expect(rest).toEqual([]);
        expect(instructor).toMatchObject({
            scheduleName: "Eric Kantorowski",
            otherScheduleNames: ["Kantorowski, Eric J"],
            firstName: "Eric",
            lastName: "Kantorowski",
            courseKeys: ["CHEM 216", "CHEM 217", "CHEM 2242"],
            termCodes: ["2268", "2244", "2242"],
            sectionCount: 3,
        });
    });

    it("merges a spelling that drops a middle name", () => {
        const [instructor, ...rest] = groupScheduleInstructors("valencia", {
            sections: [
                section("2244", "PSY 201", "Valencia-Laver, Debra Lynn"),
                section("2268", "PSY 2201", "Debra Valencia-Laver"),
            ],
        });
        expect(rest).toEqual([]);
        expect(instructor.scheduleName).toBe("Debra Valencia-Laver");
        expect(instructor.lastName).toBe("Valencia-Laver");
    });

    it("takes a multi-word last name from the Last, First spelling", () => {
        const [instructor, ...rest] = groupScheduleInstructors("olave", {
            sections: [
                section("2244", "ARCH 219", "Cristobal Olave, Diana"),
                section("2268", "ARCH 1121", "Diana Cristobal Olave"),
            ],
        });
        expect(rest).toEqual([]);
        expect(instructor).toMatchObject({
            scheduleName: "Diana Cristobal Olave",
            firstName: "Diana",
            lastName: "Cristobal Olave",
        });
    });

    it("keeps different people with a shared last name apart", () => {
        const instructors = groupScheduleInstructors("kim", {
            sections: [
                section("2268", "BUS 3348", "Minjoo Kim"),
                section("2268", "BUS 3431", "Min Kim"),
                section("2244", "BUS 431", "Kim, Min"),
            ],
        });
        expect(instructors.map((instructor) => instructor.scheduleName).sort()).toEqual([
            "Min Kim",
            "Minjoo Kim",
        ]);
    });

    it("leaves non-department subjects out of departmentHints", () => {
        const [instructor] = groupScheduleInstructors("smith", {
            sections: [section("2262", "ZZZZ 100", "Smith, John")],
        });
        expect(instructor.subjects).toEqual(["ZZZZ"]);
        expect(instructor.departmentHints).toEqual([]);
    });
});

describe("lookupScheduleInstructors", () => {
    const searchMock = (truncated?: boolean) =>
        vi.fn<InstructorSearchClient["searchInstructors"]>(async () => ({
            status: "ok",
            data: { sections: [section("2262", "CSC 357", "Smith, John")], truncated },
        }));
    const okClient = (truncated?: boolean): InstructorSearchClient => ({
        isConfigured: true,
        searchInstructors: searchMock(truncated),
    });

    it("returns grouped instructors and the truncated flag", async () => {
        const result = await lookupScheduleInstructors(okClient(true), "smith");
        expect(result).toMatchObject({
            query: "smith",
            truncated: true,
            instructors: [{ scheduleName: "Smith, John" }],
        });
    });

    it("is unavailable when the client is not configured", async () => {
        const search = searchMock();
        const client = { isConfigured: false, searchInstructors: search };
        expect(await lookupScheduleInstructors(client, "smith")).toEqual({ unavailable: true });
        expect(search).not.toHaveBeenCalled();
    });

    it("is unavailable when the search fails", async () => {
        const client: InstructorSearchClient = {
            isConfigured: true,
            searchInstructors: async () => ({ status: "error" }),
        };
        expect(await lookupScheduleInstructors(client, "smith")).toEqual({ unavailable: true });
    });
});

describe("ScheduleApiClient.searchInstructors", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("calls the instructor search with q, termCode and the read key", async () => {
        const fetchMock = vi.fn<typeof fetch>(
            async () =>
                new Response(
                    JSON.stringify({
                        query: "smith",
                        sections: [{ ...section("2262", "CSC 357", "Smith, John"), extra: 1 }],
                    }),
                    { status: 200 },
                ),
        );
        vi.stubGlobal("fetch", fetchMock);
        const timeout = vi.spyOn(AbortSignal, "timeout");

        const client = new ScheduleApiClient("https://schedule.example/", "read-key");
        const result = await client.searchInstructors("smith", " 2262 ");

        expect(result).toEqual({
            status: "ok",
            data: { sections: [section("2262", "CSC 357", "Smith, John")] },
        });
        const [url, init] = fetchMock.mock.calls[0] ?? [];
        expect(url).toBe("https://schedule.example/v1/instructors?q=smith&termCode=2262");
        expect(init?.headers).toEqual({ Authorization: "Bearer read-key" });
        expect(timeout).toHaveBeenCalledWith(SCHEDULE_SEARCH_TIMEOUT_MS);
    });

    it("reports an error on a non-200 response", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.stubGlobal(
            "fetch",
            vi.fn<typeof fetch>(async () => new Response("{}", { status: 429 })),
        );
        vi.spyOn(console, "error").mockImplementation(() => {});

        const client = new ScheduleApiClient("https://schedule.example", "read-key");
        expect(await client.searchInstructors("smith")).toEqual({ status: "error" });
    });
});
