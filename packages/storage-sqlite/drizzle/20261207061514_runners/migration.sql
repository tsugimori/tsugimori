CREATE TABLE `job_events` (
	`job_id` text NOT NULL,
	`seq` integer NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`data` text,
	`at` integer NOT NULL,
	CONSTRAINT `job_events_pk` PRIMARY KEY(`job_id`, `seq`)
);
--> statement-breakpoint
CREATE TABLE `runners` (
	`id` text PRIMARY KEY,
	`token_hash` text,
	`pairing_digest` text,
	`pairing_expires_at` integer,
	`local` integer DEFAULT false NOT NULL,
	`created_by_adapter_id` text NOT NULL,
	`created_by_user_id` text NOT NULL,
	`setup_chat` text,
	`created_at` integer NOT NULL,
	`paired_at` integer,
	`last_connected_at` integer,
	`last_seen_at` integer,
	`sha` text,
	`protocol` integer,
	`capabilities` text
);
--> statement-breakpoint
ALTER TABLE `jobs` ADD `runner_id` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `state_reason` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `then` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `request` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `session_id` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `branch` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `base_sha` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `head_sha` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `result` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `active_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `timeout_ms` integer DEFAULT 3600000 NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `display` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `last_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `jobs` ADD `merge_checked_sha` text;--> statement-breakpoint
ALTER TABLE `jobs` ADD `merge_check` text;--> statement-breakpoint
CREATE INDEX `job_events_at` ON `job_events` (`at`);--> statement-breakpoint
CREATE INDEX `jobs_runner_status` ON `jobs` (`runner_id`,`status`) WHERE "jobs"."runner_id" is not null;--> statement-breakpoint
UPDATE `jobs` SET `status` = 'done' WHERE `status` = 'succeeded';