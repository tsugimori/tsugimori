ALTER TABLE `tickets` ADD `home_adapter_id` text;--> statement-breakpoint
ALTER TABLE `tickets` ADD `home_chat_id` text;--> statement-breakpoint
CREATE INDEX `tickets_home` ON `tickets` (`home_adapter_id`,`home_chat_id`) WHERE "tickets"."home_chat_id" is not null;