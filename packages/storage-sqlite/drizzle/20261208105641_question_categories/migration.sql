ALTER TABLE `ticket_questions` ADD `category` text;--> statement-breakpoint
ALTER TABLE `ticket_questions` ADD `checked` text;--> statement-breakpoint
DROP INDEX `ticket_events_review`;--> statement-breakpoint
ALTER TABLE `ticket_events` DROP COLUMN `needs_review`;--> statement-breakpoint
ALTER TABLE `ticket_events` DROP COLUMN `reviewed_at`;