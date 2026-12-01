ALTER TABLE `chats` ADD `memory_enabled` integer;--> statement-breakpoint
ALTER TABLE `chats` ADD `memory_through_seq` integer;--> statement-breakpoint
ALTER TABLE `chats` ADD `memory_forget_through` text;--> statement-breakpoint
ALTER TABLE `tasks` ADD `purpose` text;--> statement-breakpoint
UPDATE `approvals` SET `status` = 'cancelled' WHERE `action` = 'memory.propose' AND `status` = 'pending';
