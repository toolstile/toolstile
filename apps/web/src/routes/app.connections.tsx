import { createFileRoute } from "@tanstack/react-router";
import { ConnectionsPage } from "@toolstile/ui/connections-page";
export const Route = createFileRoute("/app/connections")({
	component: ConnectionsPage,
});
