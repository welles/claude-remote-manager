ALTER TABLE `pull_requests` ADD `autoclose_ignored` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `autoclose` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `sessions` SET `autoclose` = 1 WHERE `id` IN (SELECT `session_id` FROM `pull_requests` WHERE `autoclose` = 1);
