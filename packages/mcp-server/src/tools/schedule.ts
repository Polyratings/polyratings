import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { searchScheduleInstructors } from "../backendClient";
import { adminTool } from "./helpers";

export function registerScheduleTools(server: McpServer): void {
    server.registerTool(
        "polyratings_admin_schedule_instructors",
        {
            description:
                "Search the official Cal Poly class schedule for instructors by name (a last " +
                "name, or first + last; one word needs 3+ letters). Returns one entry per " +
                "instructor: scheduleName as printed in the newest term ('Last, First' in older " +
                "terms, 'First Last' in newer ones), otherScheduleNames (other spellings of " +
                "the same person, merged in), parsed " +
                "firstName/lastName, subjects, departmentHints (subjects that are Polyratings " +
                "department codes), courseKeys, termCodes (newest first), latestTerm and " +
                "sectionCount. truncated: true means more matches may exist, so narrow the " +
                "query. unavailable: true means no schedule evidence; use the Cal Poly " +
                "directory. Names may contain accents: ASCII-fold them before using them on " +
                "Polyratings. No result does not prove someone isn't an instructor. " +
                "Requires POLYRATINGS_ADMIN_TOKEN.",
            inputSchema: {
                query: z
                    .string()
                    .trim()
                    .min(3)
                    .max(100)
                    .describe("Instructor name, e.g. a last name or first + last"),
                termCode: z
                    .string()
                    .regex(/^\d{4}$/)
                    .optional()
                    .describe("Only search this 4-digit Cal Poly term code (e.g. 2262)"),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        adminTool("Failed to search the class schedule", (args, token) =>
            searchScheduleInstructors(token, args),
        ),
    );
}
