CREATE TABLE `learnings` (
	`id` text PRIMARY KEY,
	`repository_id` text NOT NULL,
	`text` text NOT NULL,
	`path` text,
	`state` text NOT NULL,
	`digest` text NOT NULL,
	`author_login` text NOT NULL,
	`author_id` text,
	`source_number` integer NOT NULL,
	`source_comment_id` text,
	`source_reply_id` text,
	`reviews` integer DEFAULT 0 NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `thread_replies` (
	`id` text PRIMARY KEY,
	`repository_id` text NOT NULL,
	`installation_id` integer,
	`connection` text NOT NULL,
	`number` integer NOT NULL,
	`root_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`thread_id` text,
	`actor_id` text NOT NULL,
	`login` text NOT NULL,
	`pr` text NOT NULL,
	`provider_id` text,
	`model` text,
	`state` text NOT NULL,
	`reason` text,
	`requests` integer DEFAULT 0 NOT NULL,
	`tool_calls` integer DEFAULT 0 NOT NULL,
	`input_tokens` integer,
	`output_tokens` integer,
	`learning_id` text,
	`action_id` text,
	`created_at` text NOT NULL,
	`queued_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `repositories` ADD `reply_in_threads` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `repositories` ADD `replies_since` text;--> statement-breakpoint
ALTER TABLE `repositories` ADD `approve_learnings` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `reviews` ADD `learnings` text;--> statement-breakpoint
CREATE UNIQUE INDEX `learnings_digest` ON `learnings` (`repository_id`,`digest`);--> statement-breakpoint
CREATE UNIQUE INDEX `learnings_source` ON `learnings` (`source_reply_id`);--> statement-breakpoint
CREATE INDEX `learnings_repository` ON `learnings` (`repository_id`,`state`,`updated_at`);--> statement-breakpoint
CREATE INDEX `thread_replies_pr` ON `thread_replies` (`repository_id`,`number`,`queued_at`);--> statement-breakpoint
CREATE INDEX `thread_replies_state` ON `thread_replies` (`state`,`queued_at`);--> statement-breakpoint
CREATE INDEX `thread_replies_installation` ON `thread_replies` (`installation_id`,`queued_at`);