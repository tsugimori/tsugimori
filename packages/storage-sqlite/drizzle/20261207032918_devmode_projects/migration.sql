CREATE TABLE `projects` (
	`name` text PRIMARY KEY,
	`remote_url` text NOT NULL,
	`default_branch` text NOT NULL,
	`last_head` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `chats` ADD `dev_mode` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `messages_ticket_mirror` ON `messages` (`message_id`) WHERE "messages"."adapter_id" = '~work';