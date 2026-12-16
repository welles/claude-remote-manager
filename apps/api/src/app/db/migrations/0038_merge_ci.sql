ALTER TABLE `pull_requests` ADD `merge_commit_sha` text;--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `merge_ci_state` text;--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `merge_ci_failed_at` integer;