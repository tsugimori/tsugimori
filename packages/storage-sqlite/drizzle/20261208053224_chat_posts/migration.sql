CREATE TABLE `chat_posts` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`adapter_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`thread_id` text,
	`user_id` text NOT NULL,
	`task_id` text,
	`target_adapter_id` text NOT NULL,
	`target_chat_id` text NOT NULL,
	`message_id` text NOT NULL,
	`from_chat` text,
	`on_behalf_of` text NOT NULL,
	`purpose` text NOT NULL,
	`status` text NOT NULL,
	`closed_reason` text,
	`responders` text NOT NULL,
	`rounds_left` integer DEFAULT 0 NOT NULL,
	`expires_ms` integer DEFAULT 0 NOT NULL,
	`expires_at` integer,
	`then` text,
	`answered` integer DEFAULT false NOT NULL,
	`delivered_seq` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`last_post_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `messages` ADD `chat_post_id` integer;--> statement-breakpoint
CREATE INDEX `chat_posts_status` ON `chat_posts` (`status`);--> statement-breakpoint
CREATE INDEX `chat_posts_target` ON `chat_posts` (`target_adapter_id`,`target_chat_id`,`status`);--> statement-breakpoint
CREATE INDEX `messages_chat_post` ON `messages` (`chat_post_id`,`seq`) WHERE "messages"."chat_post_id" is not null;