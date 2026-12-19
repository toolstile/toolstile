import {
	createRootRoute,
	HeadContent,
	Outlet,
	Scripts,
} from "@tanstack/react-router";
import "@toolstile/ui/styles.css";
import {
	AppearanceRuntime,
	appearanceBootstrap,
} from "@toolstile/ui/appearance";
import { toolstileIconLinks } from "@toolstile/ui/brand";
import { QueryProvider } from "@toolstile/ui/query";
import { ToastViewport } from "@toolstile/ui/toast";

// Vite warms every StyleX source at startup (vite.config.ts), so the dev stylesheet already
// holds a page's rules. The StyleX plugin's runtime refetches it after edits, and when a page
// loads before warmup finishes.
if (import.meta.env.DEV && typeof document !== "undefined")
	void import("virtual:stylex:runtime");

export const Route = createRootRoute({
	head: () => ({
		links: [
			...toolstileIconLinks,
			...(import.meta.env.DEV
				? [{ rel: "stylesheet", href: "/virtual:stylex.css" }]
				: []),
		],
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ title: "Toolstile" },
		],
	}),
	component: () => (
		<html lang="en" suppressHydrationWarning>
			<head>
				<HeadContent />
				{/* oxlint-disable-next-line react/no-danger -- Static first-party theme bootstrap contains no user input. */}
				<script dangerouslySetInnerHTML={{ __html: appearanceBootstrap }} />
			</head>
			<body>
				<QueryProvider>
					<AppearanceRuntime />
					<Outlet />
					<ToastViewport />
				</QueryProvider>
				<Scripts />
			</body>
		</html>
	),
});
