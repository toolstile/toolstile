CREATE TABLE "instance_defaults" (
	"id" text PRIMARY KEY NOT NULL,
	"allowPrivateNetwork" boolean NOT NULL
);
--> statement-breakpoint
-- An instance without saved settings allowed private networks until migration 0006
-- (id 1797745483408) made new ones refuse them. One that already had an account when 0006
-- was applied keeps them on. A new database applies 0006 before anyone can register, so it
-- gets no row. Saved settings always take precedence.
INSERT INTO "instance_defaults"("id","allowPrivateNetwork")
SELECT 'instance', true
WHERE EXISTS (
	SELECT 1 FROM "user" u
	JOIN "__toolstile_migrations" m ON m."id" = 1797745483408
	WHERE u."createdAt" < m."appliedAt"
) AND NOT EXISTS (SELECT 1 FROM "instance_settings" WHERE "id" = 'instance');
