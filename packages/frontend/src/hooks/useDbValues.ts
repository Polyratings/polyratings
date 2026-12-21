import { BulkKey, BulkKeyMap } from "@backend/utils/const";
import { chunkArray, mapInBatches } from "@backend/utils/chunkArray";
import { useQuery } from "@tanstack/react-query";
import { createTRPCProxyClient } from "@trpc/client";
import { AppRouter } from "@backend/index";
import { trpcClientOptions } from "@/trpc";
import { useAuth } from "./useAuth";

const WORKER_RETRIEVAL_CHUNK_SIZE = 100;
const WORKER_RETRIEVAL_CONCURRENCY = 3;

export function useDbValues<T extends BulkKey>(bulkKey: T) {
    const { jwt } = useAuth();
    const rawTrpcClient = createTRPCProxyClient<AppRouter>(trpcClientOptions(jwt));

    return useQuery({
        queryKey: [`bulk-values-${bulkKey}`],
        meta: { suppressGlobalErrorToast: true },
        // Admin queues change outside this tab (other moderators, the MCP server), so always
        // refetch on mount and focus instead of trusting the app-wide `staleTime: Infinity`.
        staleTime: 0,
        refetchOnMount: "always",
        refetchOnWindowFocus: "always",
        queryFn: async () => {
            const keys = await rawTrpcClient.admin.getBulkKeys.query(bulkKey);
            const chunkedKeyValuePairs = await mapInBatches(
                chunkArray(keys, WORKER_RETRIEVAL_CHUNK_SIZE),
                WORKER_RETRIEVAL_CONCURRENCY,
                (chunk) =>
                    rawTrpcClient.admin.getBulkValues.mutate(
                        { keys: chunk, bulkKey },
                        { context: { skipBatch: true } },
                    ),
            );
            // Extract values from key-value pairs
            // Filter for null values in case of data consistency issues. Ex: value deleted after key is gotten
            return chunkedKeyValuePairs
                .flat()
                .map(({ value }) => value)
                .filter((x) => x) as BulkKeyMap[T];
        },
    });
}

export function bulkInvalidationKey(bulkKey: BulkKey) {
    return [`bulk-values-${bulkKey}`];
}

/**
 * True for admin data: the bulk queues and `trpc.admin.*` queries. These are never written to
 * the IndexedDB query cache: a restored copy would show a stale queue after a reload, and the
 * values hold review text and anonymous identifiers that should not sit in browser storage.
 */
export function isAdminQueryKey(queryKey: readonly unknown[]): boolean {
    const [first] = queryKey;
    if (typeof first === "string") return first.startsWith("bulk-values-");
    return Array.isArray(first) && first[0] === "admin";
}
