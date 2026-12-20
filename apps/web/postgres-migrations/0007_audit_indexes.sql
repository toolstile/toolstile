-- migrate:concurrent-index
CREATE INDEX CONCURRENTLY IF NOT EXISTS "debug_payload_scope_created_at" ON "debug_payloads" USING btree ("scopeId","createdAt");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "debug_payload_created_at" ON "debug_payloads" USING btree ("createdAt");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "tool_approval_terminal_age" ON "tool_approvals" USING btree (coalesce("settledAt", "createdAt")) WHERE "tool_approvals"."status" not in ('pending','approved','claimed');--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_access_token_expires_at" ON "oauthAccessToken" USING btree ("expiresAt");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_access_token_refresh_id" ON "oauthAccessToken" USING btree ("refreshId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_access_token_client_id" ON "oauthAccessToken" USING btree ("clientId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_access_token_reference_id" ON "oauthAccessToken" USING btree ("referenceId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_access_token_user_id" ON "oauthAccessToken" USING btree ("userId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_client_unclaimed_created_at" ON "oauthClient" USING btree ("createdAt") WHERE "oauthClient"."clientDiscoveryId" is null;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_consent_client_id" ON "oauthConsent" USING btree ("clientId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_consent_reference_id" ON "oauthConsent" USING btree ("referenceId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_consent_user_id" ON "oauthConsent" USING btree ("userId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_flow_selection_expires_at" ON "oauth_flow_selection" USING btree ("expiresAt");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_flow_selection_reference_id" ON "oauth_flow_selection" USING btree ("referenceId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_refresh_token_expires_at" ON "oauthRefreshToken" USING btree ("expiresAt");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_refresh_token_client_id" ON "oauthRefreshToken" USING btree ("clientId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_refresh_token_reference_id" ON "oauthRefreshToken" USING btree ("referenceId");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "oauth_refresh_token_user_id" ON "oauthRefreshToken" USING btree ("userId");