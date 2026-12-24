import { createFileRoute } from "@tanstack/react-router";
import { AccountPanel } from "../AccountPanel";
import { useDashboardApp } from "../dashboard-context";
export const Route = createFileRoute("/app/settings/security")({
	component: Security,
});
function Security() {
	const { instanceApi, userId, accountAction, onAccountAction, reload } =
		useDashboardApp();
	return (
		<AccountPanel
			api={instanceApi}
			userId={userId}
			action={accountAction}
			onSelect={onAccountAction}
			// The password did change; a failed refresh reports itself.
			onAgentsDisconnected={() => void reload().catch(() => undefined)}
		/>
	);
}
