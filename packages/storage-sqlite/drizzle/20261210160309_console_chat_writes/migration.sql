CREATE TABLE `allowlist_changes` (
	`adapter_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`added` integer NOT NULL,
	`at` integer NOT NULL,
	`by_adapter_id` text NOT NULL,
	`by_user_id` text NOT NULL,
	`cancelled_approvals` integer DEFAULT 0 NOT NULL,
	`source` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `trigger_decisions` ADD `owner_authorized` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX `allowlist_changes_chat` ON `allowlist_changes` (`adapter_id`,`chat_id`,`at`);