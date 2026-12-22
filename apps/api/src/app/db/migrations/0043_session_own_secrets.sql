CREATE TABLE `session_own_secrets` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`origin` text NOT NULL,
	`file_name` text,
	`encrypted` text NOT NULL,
	`binary` integer DEFAULT false NOT NULL,
	`length` integer NOT NULL,
	`created_at` integer NOT NULL,
	`retrieved_at` integer,
	`kept_secret_id` text,
	`superseded_at` integer,
	`removed_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`kept_secret_id`) REFERENCES `secrets`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `session_own_secrets_session` ON `session_own_secrets` (`session_id`);--> statement-breakpoint
CREATE INDEX `session_own_secrets_kept` ON `session_own_secrets` (`kept_secret_id`);