ALTER TABLE `providers` ADD `context_window_tokens` integer;--> statement-breakpoint
ALTER TABLE `providers` ADD `max_input_tokens` integer;--> statement-breakpoint
ALTER TABLE `providers` ADD `max_output_tokens` integer;--> statement-breakpoint
ALTER TABLE `providers` ADD `detected_context_window_tokens` integer;--> statement-breakpoint
ALTER TABLE `providers` ADD `detected_max_input_tokens` integer;--> statement-breakpoint
ALTER TABLE `providers` ADD `detected_max_output_tokens` integer;