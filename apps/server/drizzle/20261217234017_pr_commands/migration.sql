CREATE TABLE `host_actions` (
	`id` text PRIMARY KEY,
	`key` text NOT NULL,
	`kind` text NOT NULL,
	`connection` text NOT NULL,
	`installation_id` integer,
	`repository_id` text NOT NULL,
	`number` integer NOT NULL,
	`review_id` text,
	`command_id` text,
	`body` text,
	`head_sha` text,
	`target` text,
	`step` text NOT NULL,
	`state` text DEFAULT 'ready' NOT NULL,
	`reason` text,
	`remote_id` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`due_at` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `pull_states` (
	`repository_id` text NOT NULL,
	`number` integer NOT NULL,
	`paused` integer DEFAULT false NOT NULL,
	`command_id` text,
	`updated_at` text NOT NULL,
	CONSTRAINT `pull_states_pk` PRIMARY KEY(`repository_id`, `number`)
);
--> statement-breakpoint
ALTER TABLE `commands` ADD `kind` text DEFAULT 'review' NOT NULL;--> statement-breakpoint
ALTER TABLE `commands` ADD `actor_id` text;--> statement-breakpoint
ALTER TABLE `commands` ADD `outcome` text;--> statement-breakpoint
ALTER TABLE `reviews` ADD `command` text;--> statement-breakpoint
CREATE UNIQUE INDEX `host_actions_key` ON `host_actions` (`key`);--> statement-breakpoint
CREATE INDEX `host_actions_due` ON `host_actions` (`state`,`due_at`);--> statement-breakpoint
CREATE INDEX `host_actions_pr` ON `host_actions` (`repository_id`,`number`);--> statement-breakpoint
CREATE INDEX `host_actions_review` ON `host_actions` (`review_id`);