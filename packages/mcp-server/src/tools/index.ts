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

// Every backend write (approve, reject, submit-under, merge, live edits) does a read-modify-write
// of the single `all` professor index in Workers KV, which has no compare-and-swap. A client
// that sends several write tool calls at once would have them overlap, and all but one index
// update would be lost while every call still reports success. Run write tools one at a time.
// This covers one MCP server process; separate processes or the admin UI can still overlap.
export function serializedWrites(server: McpServer): McpServer {
    let queue: Promise<unknown> = Promise.resolve();
    const enqueue = <T>(run: () => Promise<T>): Promise<T> => {
        const result = queue.then(run, run);
        queue = result.catch(() => undefined);
        return result;
    };
    return new Proxy(server, {
        get(target, prop, receiver) {
            if (prop !== "registerTool") return Reflect.get(target, prop, receiver);
            return (...args: RegisterToolArgs) => {
                const handler = args[args.length - 1];
                if (args[1].annotations?.readOnlyHint === true || typeof handler !== "function") {
                    return (target.registerTool as (...a: RegisterToolArgs) => unknown)(...args);
                }
                const wrapped = (...handlerArgs: unknown[]) =>
                    enqueue(() => Promise.resolve(handler(...handlerArgs)));
                const nextArgs = [...args.slice(0, -1), wrapped] as unknown as RegisterToolArgs;
                return (target.registerTool as (...a: RegisterToolArgs) => unknown)(...nextArgs);
            };
        },
    });
}

export function registerAllTools(server: McpServer): void {
    const target = writesAllowed() ? serializedWrites(server) : readOnlyView(server);
    registerPublicTools(target);
    registerReportedRatingTools(target);
    registerPendingProfessorTools(target);
    registerLiveProfessorTools(target);
    registerBulkInspectionTools(target);
    registerScheduleTools(target);
}
