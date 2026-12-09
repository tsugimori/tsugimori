ALTER TABLE `agent_sessions` ADD `updated_at` integer;--> statement-breakpoint
-- Existing sessions date from the chat's last finished turn of the same agent.
UPDATE `agent_sessions` SET `updated_at` = (
	SELECT max(`tasks`.`finished_at`) FROM `tasks`
	WHERE `tasks`.`adapter_id` = `agent_sessions`.`adapter_id`
		AND `tasks`.`chat_id` = `agent_sessions`.`chat_id`
		AND `tasks`.`agent_id` = `agent_sessions`.`agent_id`
);
