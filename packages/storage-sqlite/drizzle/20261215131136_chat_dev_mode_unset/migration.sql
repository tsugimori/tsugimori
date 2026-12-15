PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_chats` (
	`adapter_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`kind` text NOT NULL,
	`title` text,
	`allowlisted` integer DEFAULT false NOT NULL,
	`allowlist_configured` integer DEFAULT false NOT NULL,
	`agent_id` text,
	`migrated_to_chat_id` text,
	`model` text,
	`service_tier` text,
	`thinking` text,
	`session_agent_id` text,
	`session_model` text,
	`incognito_id` integer,
	`trigger_mode` text,
	`parallel_limit` integer,
	`memory_enabled` integer,
	`dev_mode` integer,
	`memory_through_seq` integer,
	`memory_forget_through` text,
	`review_through_seq` integer,
	CONSTRAINT `chats_pk` PRIMARY KEY(`adapter_id`, `chat_id`)
);
--> statement-breakpoint
INSERT INTO `__new_chats`(`adapter_id`, `chat_id`, `kind`, `title`, `allowlisted`, `allowlist_configured`, `agent_id`, `migrated_to_chat_id`, `model`, `service_tier`, `thinking`, `session_agent_id`, `session_model`, `incognito_id`, `trigger_mode`, `parallel_limit`, `memory_enabled`, `dev_mode`, `memory_through_seq`, `memory_forget_through`, `review_through_seq`) SELECT `adapter_id`, `chat_id`, `kind`, `title`, `allowlisted`, `allowlist_configured`, `agent_id`, `migrated_to_chat_id`, `model`, `service_tier`, `thinking`, `session_agent_id`, `session_model`, `incognito_id`, `trigger_mode`, `parallel_limit`, `memory_enabled`, `dev_mode`, `memory_through_seq`, `memory_forget_through`, `review_through_seq` FROM `chats`;--> statement-breakpoint
DROP TABLE `chats`;--> statement-breakpoint
ALTER TABLE `__new_chats` RENAME TO `chats`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
UPDATE `chats` SET `dev_mode` = NULL WHERE `dev_mode` = 0;
