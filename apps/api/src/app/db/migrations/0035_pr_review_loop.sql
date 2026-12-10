ALTER TABLE `pull_requests` ADD `review_loop` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `review_loop_state` text;--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `review_loop_round` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `review_loop_diff` text;--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `review_loop_failures` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `pull_requests` ADD `review_loop_paused` text;