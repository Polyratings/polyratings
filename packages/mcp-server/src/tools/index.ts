import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerBulkInspectionTools } from "./bulkInspection";
import { registerLiveProfessorTools } from "./liveProfessors";
import { registerPendingProfessorTools } from "./pendingProfessors";
import { registerPublicTools } from "./public";
import { registerReportedRatingTools } from "./reportedRatings";
import { registerScheduleTools } from "./schedule";

export function writesAllowed(): boolean {
    return process.env.POLYRATINGS_MCP_ALLOW_WRITES === "1";
}

// Rating text and report reasons are written by anonymous users and reach the model
// verbatim, so a report could try to talk an agent into deleting or approving things.
// Unless writes are explicitly enabled, register only tools annotated readOnlyHint: true.
type RegisterToolArgs = [
    name: string,
    config: { annotations?: { readOnlyHint?: boolean } },
    ...rest: unknown[],
];

function readOnlyView(server: McpServer): McpServer {
    return new Proxy(server, {
        get(target, prop, receiver) {
            if (prop !== "registerTool") return Reflect.get(target, prop, receiver);
            return (...args: RegisterToolArgs) => {
                if (args[1].annotations?.readOnlyHint !== true) return undefined;
                return (target.registerTool as (...a: RegisterToolArgs) => unknown)(...args);
            };
        },
    });
}

export function registerAllTools(server: McpServer): void {
    const target = writesAllowed() ? server : readOnlyView(server);
    registerPublicTools(target);
    registerReportedRatingTools(target);
    registerPendingProfessorTools(target);
    registerLiveProfessorTools(target);
    registerBulkInspectionTools(target);
    registerScheduleTools(target);
}
