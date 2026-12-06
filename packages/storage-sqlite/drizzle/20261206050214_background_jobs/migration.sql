CREATE TABLE `jobs` (
	`adapter_id` text NOT NULL,
	`chat_id` text NOT NULL,
	`id` text PRIMARY KEY,
	`thread_id` text,
	`user_id` text NOT NULL,
	`task_id` text,
	`provider` text NOT NULL,
	`label` text NOT NULL,
	`status` text NOT NULL,
	`exit_code` integer,
	`output` text NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	`notified_at` integer
);
--> statement-breakpoint
CREATE INDEX `jobs_chat_started` ON `jobs` (`adapter_id`,`chat_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `jobs_status` ON `jobs` (`status`);