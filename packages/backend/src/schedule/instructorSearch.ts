import { DEPARTMENT_LIST } from "@backend/utils/const";
import type { InstructorSearchResponse } from "@backend/schedule/schema";

/**
 * Groups Schedule API instructor-search sections into one entry per instructor, for the admin
 * schedule lookup. The result lists only the instructors the query names, not every
 * co-teacher of a matched section.
 */

const PLACEHOLDER_INSTRUCTORS = new Set(["tba", "tbd", "staff", "to be announced"]);

const DEPARTMENTS: ReadonlySet<string> = new Set(DEPARTMENT_LIST);

export type ScheduleInstructor = {
    /** As printed in the class schedule, usually `Last, First`. May contain accents. */
    scheduleName: string;
    firstName: string;
    lastName: string;
    /** Subjects taught, sorted. */
    subjects: string[];
    /** Subjects that are also Polyratings department codes. */
    departmentHints: string[];
    /** Normalized course keys (`CSC 357`), sorted. */
    courseKeys: string[];
    /** Newest first. */
    termCodes: string[];
    latestTerm: string;
    sectionCount: number;
};

export type InstructorLookupResult =
    | { unavailable: true }
    | { unavailable?: never; query: string; instructors: ScheduleInstructor[]; truncated: boolean };

export function foldAccents(value: string): string {
    return value.normalize("NFD").replace(/\p{M}/gu, "");
}

/** Lowercase accent-folded letter/digit runs. */
function alphanumericWords(value: string): string[] {
    return (
        foldAccents(value)
            .toLowerCase()
            .match(/[a-z0-9]+/g) ?? []
    );
}

/** Lowercase, accent-folded words of a search query. */
export function instructorSearchWords(query: string): string[] {
    return [...new Set(alphanumericWords(query))];
}

/** True when the query has a word of at least 3 letters or digits. */
export function hasLongSearchWord(query: string): boolean {
    return instructorSearchWords(query).some((word) => word.length >= 3);
}

/** Co-teachers are split on "/" or newlines; placeholders (TBA, Staff, ...) are dropped. */
export function splitInstructors(instructorRaw: string): string[] {
    const trimmed = instructorRaw.trim();
    if (trimmed.length === 0 || PLACEHOLDER_INSTRUCTORS.has(trimmed.toLowerCase())) {
        return [];
    }
    return trimmed
        .split(/\s*(?:\/|\r?\n)+\s*/)
        .map((part) => part.replace(/^,+|,+$/g, "").trim())
        .filter((part) => part.length > 0)
        .filter((part) => !PLACEHOLDER_INSTRUCTORS.has(part.toLowerCase()));
}

/**
 * Words of one instructor name: letter/digit runs ("O'Brien" → `o`, `brien`) plus each
 * whitespace word with punctuation removed (`obrien`), so either spelling matches.
 */
function nameTokens(name: string): string[] {
    const runs = alphanumericWords(name);
    const joined = foldAccents(name)
        .toLowerCase()
        .split(/[\s,]+/)
        .map((word) => word.replace(/[^a-z0-9]/g, ""))
        .filter((word) => word.length > 0);
    return [...new Set([...runs, ...joined])];
}

/** Each query word must start some word of the name. */
export function nameMatchesQuery(name: string, words: string[]): boolean {
    if (words.length === 0) return false;
    const tokens = nameTokens(name);
    return words.every((word) => tokens.some((token) => token.startsWith(word)));
}

/** `Last, First` → parts; without a comma the last word is the last name. */
export function parseScheduleName(name: string): { firstName: string; lastName: string } {
    const cleaned = name.trim().replace(/\s+/g, " ");
    const comma = cleaned.indexOf(",");
    if (comma >= 0) {
        return {
            lastName: cleaned.slice(0, comma).trim(),
            firstName: cleaned.slice(comma + 1).trim(),
        };
    }
    const words = cleaned.split(" ");
    if (words.length === 1) return { firstName: "", lastName: cleaned };
    return { firstName: words.slice(0, -1).join(" "), lastName: words[words.length - 1] };
}

/** Grouping key: accent-folded lowercase letters/digits, so spacing and accents don't split. */
function groupKey(name: string): string {
    return alphanumericWords(name).join(" ");
}

function normalizeCourseKey(courseKey: string): string {
    return courseKey.trim().replace(/\s+/g, " ").toUpperCase();
}

function subjectOf(courseKey: string): string | null {
    const match = normalizeCourseKey(courseKey).match(/^([A-Z]+)\b/);
    return match ? match[1] : null;
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

type Accumulator = {
    names: Map<string, number>;
    subjects: Set<string>;
    courseKeys: Set<string>;
    termCodes: Set<string>;
    sections: Set<string>;
};

export function groupScheduleInstructors(
    query: string,
    response: InstructorSearchResponse,
): ScheduleInstructor[] {
    const words = instructorSearchWords(query);
    const groups = new Map<string, Accumulator>();

    response.sections.forEach((section, index) => {
        for (const name of splitInstructors(section.instructorRaw)) {
            if (!nameMatchesQuery(name, words)) continue;
            const key = groupKey(name);
            if (key.length === 0) continue;
            let group = groups.get(key);
            if (!group) {
                group = {
                    names: new Map(),
                    subjects: new Set(),
                    courseKeys: new Set(),
                    termCodes: new Set(),
                    sections: new Set(),
                };
                groups.set(key, group);
            }
            group.names.set(name, (group.names.get(name) ?? 0) + 1);
            const courseKey = normalizeCourseKey(section.courseKey);
            group.courseKeys.add(courseKey);
            const subject = subjectOf(courseKey);
            if (subject) group.subjects.add(subject);
            group.termCodes.add(section.termCode);
            group.sections.add(String(index));
        }
    });

    return [...groups.values()]
        .map((group) => {
            // The most frequent spelling; ties go to the alphabetically first.
            const [scheduleName] = [...group.names].sort(
                ([a, countA], [b, countB]) => countB - countA || byText(a, b),
            )[0];
            const subjects = [...group.subjects].sort(byText);
            const termCodes = [...group.termCodes].sort((a, b) => byText(b, a));
            return {
                scheduleName,
                ...parseScheduleName(scheduleName),
                subjects,
                departmentHints: subjects.filter((subject) => DEPARTMENTS.has(subject)),
                courseKeys: [...group.courseKeys].sort(byText),
                termCodes,
                latestTerm: termCodes[0],
                sectionCount: group.sections.size,
            };
        })
        .sort(
            (a, b) =>
                byText(b.latestTerm, a.latestTerm) ||
                b.sectionCount - a.sectionCount ||
                byText(a.scheduleName, b.scheduleName),
        );
}

export type InstructorSearchClient = {
    isConfigured: boolean;
    searchInstructors(
        query: string,
        termCode?: string,
    ): Promise<{ status: "ok"; data: InstructorSearchResponse } | { status: "error" }>;
};

/** Admin lookup: one Schedule API search, grouped per instructor. */
export async function lookupScheduleInstructors(
    client: InstructorSearchClient,
    query: string,
    termCode?: string,
): Promise<InstructorLookupResult> {
    if (!client.isConfigured) return { unavailable: true };
    const result = await client.searchInstructors(query, termCode);
    if (result.status !== "ok") return { unavailable: true };
    return {
        query,
        instructors: groupScheduleInstructors(query, result.data),
        truncated: result.data.truncated === true,
    };
}
