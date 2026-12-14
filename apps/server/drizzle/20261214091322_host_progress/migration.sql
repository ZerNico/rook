CREATE TABLE `host_progress` (
	`review_id` text NOT NULL,
	`channel` text NOT NULL,
	`connection` text NOT NULL,
	`installation_id` integer,
	`remote_id` text,
	`attempted` integer DEFAULT false NOT NULL,
	`last_sent` text,
	`failures` integer DEFAULT 0 NOT NULL,
	`due_at` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE `github_app` ADD `provider` text DEFAULT 'github' NOT NULL;--> statement-breakpoint
ALTER TABLE `github_app` ADD `origin` text DEFAULT 'https://github.com' NOT NULL;--> statement-breakpoint
ALTER TABLE `repositories` ADD `progress_checks` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `repositories` ADD `progress_comment` integer DEFAULT true NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `host_progress_key` ON `host_progress` (`review_id`,`channel`);--> statement-breakpoint
CREATE INDEX `host_progress_due` ON `host_progress` (`due_at`);