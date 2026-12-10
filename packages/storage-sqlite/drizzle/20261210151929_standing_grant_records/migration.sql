CREATE TABLE `standing_grant_records` (
	`adapter_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`kind` text NOT NULL,
	`subject` text NOT NULL,
	`granted_by_adapter_id` text NOT NULL,
	`granted_by_user_id` text NOT NULL,
	`granted_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `standing_grant_records_scope` ON `standing_grant_records` (`adapter_id`,`chat_id`,`kind`,`subject`,`granted_at`);