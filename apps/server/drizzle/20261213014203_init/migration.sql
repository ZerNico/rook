CREATE TABLE `commands` (
	`id` text PRIMARY KEY,
	`repository_id` text NOT NULL,
	`number` integer NOT NULL,
	`created_at` text NOT NULL,
	`review_id` text
);
--> statement-breakpoint
CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`review_id` text,
	`kind` text NOT NULL,
	`payload` text,
	`at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `github_app` (
	`id` integer PRIMARY KEY,
	`app_id` text NOT NULL,
	`slug` text NOT NULL,
	`private_key_sealed` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `meta` (
	`key` text PRIMARY KEY,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `providers` (
	`id` text PRIMARY KEY,
	`name` text NOT NULL,
	`base_url` text NOT NULL,
	`model` text NOT NULL,
	`api_key_sealed` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `repositories` (
	`id` text PRIMARY KEY,
	`full_name` text NOT NULL,
	`installation_id` integer NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`publish` integer DEFAULT false NOT NULL,
	`active` integer DEFAULT true NOT NULL,
	`last_polled_at` text,
	`commands_since` text
);
--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY,
	`repository_id` text NOT NULL,
	`repo` text NOT NULL,
	`number` integer NOT NULL,
	`pr` text NOT NULL,
	`head_sha` text NOT NULL,
	`base_sha` text NOT NULL,
	`phase` text NOT NULL,
	`preview` integer NOT NULL,
	`trigger` text NOT NULL,
	`provider_id` text NOT NULL,
	`model` text NOT NULL,
	`run_key` text,
	`error` text,
	`result` text,
	`diff` text,
	`policy` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`lease_until` text,
	`cancel_requested` integer DEFAULT false NOT NULL,
	`publication` text DEFAULT 'none' NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `events_review` ON `events` (`review_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `reviews_run_key` ON `reviews` (`run_key`);--> statement-breakpoint
CREATE INDEX `reviews_phase` ON `reviews` (`phase`,`created_at`);--> statement-breakpoint
CREATE INDEX `reviews_pr` ON `reviews` (`repository_id`,`number`);