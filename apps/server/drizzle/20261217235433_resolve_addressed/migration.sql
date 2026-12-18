ALTER TABLE `repositories` ADD `resolve_addressed` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `reviews` ADD `proofs` text;--> statement-breakpoint
ALTER TABLE `reviews` ADD `inline` text;