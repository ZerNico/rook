ALTER TABLE `repositories` ADD `path_filters` text;--> statement-breakpoint
ALTER TABLE `reviews` ADD `parent_id` text;--> statement-breakpoint
ALTER TABLE `reviews` ADD `series` text;--> statement-breakpoint
ALTER TABLE `reviews` ADD `continuation` text;--> statement-breakpoint
CREATE UNIQUE INDEX `reviews_live_child` ON `reviews` (`parent_id`) WHERE "reviews"."parent_id" is not null and "reviews"."phase" not in ('failed', 'cancelled', 'superseded');