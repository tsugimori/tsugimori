ALTER TABLE `ticket_events` ADD `delivered_to` text;--> statement-breakpoint
-- Reviews recorded before this change were posted to the chat and listed in the ticket header.
UPDATE `ticket_events` SET `delivered_to` = 'chat' WHERE `kind` = 'review';
