export function textResult(data: unknown) {
    return {
        content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    };
}

export function errorResult(message: string) {
    return {
        content: [{ type: "text" as const, text: message }],
        isError: true,
    };
}

export function formatError(err: unknown): string {
    if (err instanceof Error) return err.message;
    return String(err);
}

export function requireToken(): string {
    const token = process.env.POLYRATINGS_ADMIN_TOKEN ?? null;
    if (!token) {
        throw new Error(
            "No admin token configured. Set POLYRATINGS_ADMIN_TOKEN in the MCP server environment. " +
                "Run packages/mcp-server/scripts/get-token.sh to obtain one.",
        );
    }
    return token;
}

type PublicHandler<Args> = (args: Args) => Promise<unknown>;
type AdminHandler<Args> = (args: Args, token: string) => Promise<unknown>;
type PreValidate<Args> = (args: Args) => string | null;

// Wraps a public-tool body in the standard try/catch + textResult/errorResult
// so each registerTool call stays a one-liner.
export function publicTool<Args>(failPrefix: string, fn: PublicHandler<Args>) {
    return async (args: Args) => {
        try {
            return textResult(await fn(args));
        } catch (err) {
            return errorResult(`${failPrefix}: ${formatError(err)}`);
        }
    };
}

// Same as publicTool but fetches the admin token first and passes it through.
// Optional preValidate runs BEFORE the token check so input-shape errors don't
// require the caller to set POLYRATINGS_ADMIN_TOKEN first. Return the error
// string to reject, or null to proceed.
export function adminTool<Args>(
    failPrefix: string,
    fn: AdminHandler<Args>,
    preValidate?: PreValidate<Args>,
) {
    return async (args: Args) => {
        const validationError = preValidate?.(args);
        if (validationError) return errorResult(validationError);
        try {
            const token = requireToken();
            return textResult(await fn(args, token));
        } catch (err) {
            return errorResult(`${failPrefix}: ${formatError(err)}`);
        }
    };
}

// Workers KV allows one write per second to the same key. Each backend bulk call writes
// the shared `all` professor index once, so consecutive chunks must be spaced out.
const KV_SAME_KEY_WRITE_INTERVAL_MS = 1100;
// Backend bulk endpoints accept at most this many ids per call.
const BACKEND_BULK_CHUNK = 50;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type BulkResult = Record<string, unknown>;

function summarize(
    opts: { action: string; successKey: string },
    results: BulkResult[],
): Record<string, unknown> {
    const succeeded = results.filter((r) => r.success).length;
    return {
        action: opts.action,
        attempted: results.length,
        [opts.successKey]: succeeded,
        failed: results.length - succeeded,
        results,
    };
}

// Sequentially applies fn to each unique id, collecting per-id success/error, and returns
// the standard bulk summary shape. For endpoints that only touch their own key (keep a
// report, reject a pending row); anything that writes the shared index uses runBulkChunks.
export async function runBulk(
    ids: readonly string[],
    opts: {
        idKey: string;
        action: string;
        successKey: string;
        fn: (id: string) => Promise<void>;
    },
): Promise<Record<string, unknown>> {
    const results: BulkResult[] = [];
    for (const id of new Set(ids)) {
        try {
            await opts.fn(id);
            results.push({ [opts.idKey]: id, success: true });
        } catch (err) {
            results.push({ [opts.idKey]: id, success: false, error: formatError(err) });
        }
    }
    return summarize(opts, results);
}

// Runs a backend bulk endpoint over ids in chunks of BACKEND_BULK_CHUNK, waiting between
// chunks to respect the KV write limit, and returns the standard bulk summary shape.
export async function runBulkChunks(
    ids: readonly string[],
    opts: {
        idKey: string;
        action: string;
        successKey: string;
        fn: (chunk: string[]) => Promise<{ succeeded: string[]; failed: Record<string, string> }>;
    },
): Promise<Record<string, unknown>> {
    const unique = [...new Set(ids)];
    const results: BulkResult[] = [];
    for (let start = 0; start < unique.length; start += BACKEND_BULK_CHUNK) {
        if (start > 0) await sleep(KV_SAME_KEY_WRITE_INTERVAL_MS);
        const chunk = unique.slice(start, start + BACKEND_BULK_CHUNK);
        try {
            const { succeeded, failed } = await opts.fn(chunk);
            const ok = new Set(succeeded);
            for (const id of chunk) {
                results.push(
                    ok.has(id)
                        ? { [opts.idKey]: id, success: true }
                        : {
                              [opts.idKey]: id,
                              success: false,
                              error: failed[id] ?? "Not processed by the backend.",
                          },
                );
            }
        } catch (err) {
            const error = formatError(err);
            for (const id of chunk) results.push({ [opts.idKey]: id, success: false, error });
        }
    }
    return summarize(opts, results);
}
