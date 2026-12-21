import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getProfessor, getProfessors, listProfessors } from "../backendClient";
import { publicTool } from "./helpers";
import { departmentField, pagination, professorIdField } from "./schemas";

export function registerPublicTools(server: McpServer): void {
    server.registerTool(
        "polyratings_list_professors",
        {
            description:
                "Search and list Cal Poly professors. Returns truncated professor records " +
                "(id, name, department, overall rating) in a page: check hasMore and total. " +
                "Use polyratings_get_professor to fetch full details including reviews.",
            inputSchema: {
                search: z
                    .string()
                    .optional()
                    .describe("Case-insensitive name search (matches first or last name)"),
                department: departmentField.optional(),
                ...pagination(200),
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        publicTool("Failed to list professors", ({ search, department, limit, offset }) =>
            listProfessors({ search, department, limit, offset }),
        ),
    );

    server.registerTool(
        "polyratings_get_professor",
        {
            description:
                "Fetch a single professor's full record by ID, including all reviews grouped by course.",
            inputSchema: { id: professorIdField },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        publicTool("Failed to get professor", async ({ id }) => {
            const professor = await getProfessor(id);
            if (!professor) {
                throw new Error(`Professor not found: ${id}`);
            }
            return professor;
        }),
    );

    server.registerTool(
        "polyratings_get_professors",
        {
            description: "Fetch multiple professors by their IDs in a single batch request.",
            inputSchema: {
                ids: z.array(z.uuid()).min(1).max(100).describe("Professor UUIDs (1-100)"),
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        publicTool("Failed to get professors", ({ ids }) => getProfessors(ids)),
    );

    server.registerTool(
        "polyratings_get_professor_ratings",
        {
            description:
                "Fetch ratings for a professor, newest first, optionally filtered by course. " +
                "Paged: check total and hasMore (default 50, max 100 per page). " +
                "Public data, so ratings carry no anonymous author id; use " +
                "polyratings_admin_get_ratings_by_anon_id to find one author's ratings.",
            inputSchema: {
                professorId: professorIdField,
                ...pagination(100),
                course: z
                    .string()
                    .optional()
                    .describe("Exact course name to filter by, e.g. 'CSC 101'"),
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        publicTool("Failed to get ratings", async ({ professorId, course, limit, offset }) => {
            const professor = await getProfessor(professorId);
            if (!professor) {
                throw new Error(`Professor not found: ${professorId}`);
            }

            const entries = Object.entries(professor.reviews ?? {});
            const filtered = course
                ? entries.filter(([courseName]) => courseName === course)
                : entries;

            const ratings = filtered
                .flatMap(([courseName, ratingsForCourse]) =>
                    ratingsForCourse.map(({ professor: _professor, ...rating }) => ({
                        course: courseName,
                        ...rating,
                    })),
                )
                // postDate is stored as Date#toString text, so compare parsed times, not strings.
                .sort((a, b) => Date.parse(b.postDate) - Date.parse(a.postDate));
            const start = offset ?? 0;
            const items = ratings.slice(start, start + (limit ?? 50));
            return {
                professor: `${professor.lastName}, ${professor.firstName}`,
                total: ratings.length,
                offset: start,
                limit: limit ?? 50,
                hasMore: start + items.length < ratings.length,
                items,
            };
        }),
    );
}
