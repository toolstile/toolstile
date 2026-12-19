import {
	QueryClient,
	QueryClientProvider,
	useQuery,
	useQueries,
	useQueryClient,
} from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

export { QueryClient, useQueries, useQuery, useQueryClient };

/** Default client for browser and SSR trees: no silent retries or surprise focus refetches. */
export function createAppQueryClient() {
	return new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 30_000,
				retry: false,
				refetchOnWindowFocus: false,
			},
		},
	});
}

/** Provides one TanStack Query client per app tree. */
export function QueryProvider({
	client,
	children,
}: {
	client?: QueryClient;
	children: ReactNode;
}) {
	const [owned] = useState(() => client ?? createAppQueryClient());
	return (
		<QueryClientProvider client={client ?? owned}>
			{children}
		</QueryClientProvider>
	);
}
