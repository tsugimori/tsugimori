CREATE TABLE `bot_notices` (
	`adapter_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`message_id` text NOT NULL,
	`kind` text NOT NULL,
	`text` text,
	`updated_at` integer NOT NULL,
	CONSTRAINT `bot_notices_pk` PRIMARY KEY(`adapter_id`, `chat_id`, `message_id`)
);
