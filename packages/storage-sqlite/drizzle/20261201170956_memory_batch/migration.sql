ALTER TABLE `tasks` ADD `memory_batch` text;--> statement-breakpoint
UPDATE `chats`
SET `memory_through_seq` = coalesce((
  SELECT max(`messages`.`seq`) FROM `messages`
  WHERE `messages`.`adapter_id` = `chats`.`adapter_id`
    AND `messages`.`chat_id` = `chats`.`chat_id`
), 0)
WHERE `memory_through_seq` IS NULL;
