-- Environments are removed (replaced by secrets). The columns are dropped in
-- place: rebuilding `sessions` would cascade-delete its rows' dependents, as
-- the migrator runs in a transaction, where `PRAGMA foreign_keys=OFF` has no effect.
ALTER TABLE `sessions` DROP COLUMN `environment_id`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `environment_setup_status`;--> statement-breakpoint
DROP TABLE `environment_entries`;--> statement-breakpoint
DROP TABLE `environments`;
