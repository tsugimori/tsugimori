CREATE TABLE `ticket_artifacts` (
	`ticket_id` integer NOT NULL,
	`kind` text NOT NULL,
	`version` integer NOT NULL,
	`title` text NOT NULL,
	`body` text,
	`blob_sha256` text,
	`approved_at` integer,
	`approved_by` text,
	`created_at` integer NOT NULL,
	CONSTRAINT `ticket_artifacts_pk` PRIMARY KEY(`ticket_id`, `kind`, `version`)
);
--> statement-breakpoint
CREATE TABLE `ticket_events` (
	`seq` integer PRIMARY KEY AUTOINCREMENT,
	`ticket_id` integer NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`data` text,
	`needs_review` integer DEFAULT false NOT NULL,
	`reviewed_at` integer
);
--> statement-breakpoint
CREATE TABLE `ticket_plan` (
	`ticket_id` integer NOT NULL,
	`position` integer NOT NULL,
	`text` text NOT NULL,
	`status` text NOT NULL,
	CONSTRAINT `ticket_plan_pk` PRIMARY KEY(`ticket_id`, `position`)
);
--> statement-breakpoint
CREATE TABLE `ticket_questions` (
	`ticket_id` integer NOT NULL,
	`n` integer NOT NULL,
	`text` text NOT NULL,
	`proposal` text,
	`status` text NOT NULL,
	`answer` text,
	`message_ref` text,
	`answer_ref` text,
	`created_at` integer NOT NULL,
	`closed_at` integer,
	CONSTRAINT `ticket_questions_pk` PRIMARY KEY(`ticket_id`, `n`)
);
--> statement-breakpoint
CREATE TABLE `ticket_relations` (
	`from_id` integer NOT NULL,
	`to_id` integer NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	CONSTRAINT `ticket_relations_pk` PRIMARY KEY(`from_id`, `to_id`, `kind`)
);
--> statement-breakpoint
CREATE TABLE `ticket_remotes` (
	`ticket_id` integer NOT NULL,
	`provider` text NOT NULL,
	`external_id` text NOT NULL,
	`url` text,
	`detail_level` text NOT NULL,
	`status_map` text,
	`last_synced_at` integer,
	`last_error` text,
	`external_changed` integer DEFAULT false NOT NULL,
	CONSTRAINT `ticket_remotes_pk` PRIMARY KEY(`ticket_id`, `provider`, `external_id`)
);
--> statement-breakpoint
CREATE TABLE `tickets` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`parent_id` integer,
	`project` text,
	`origin_adapter_id` text,
	`origin_chat_id` text,
	`origin_message_id` text,
	`visibility` text DEFAULT 'owner' NOT NULL,
	`mixed` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`closed_at` integer
);
--> statement-breakpoint
ALTER TABLE `jobs` ADD `ticket_id` integer;--> statement-breakpoint
ALTER TABLE `messages` ADD `ticket_id` integer;--> statement-breakpoint
CREATE INDEX `jobs_ticket` ON `jobs` (`ticket_id`,`status`) WHERE "jobs"."ticket_id" is not null;--> statement-breakpoint
CREATE INDEX `messages_ticket` ON `messages` (`ticket_id`,`seq`) WHERE "messages"."ticket_id" is not null;--> statement-breakpoint
CREATE INDEX `messages_chat_ticket` ON `messages` (`adapter_id`,`chat_id`,`ticket_id`) WHERE "messages"."ticket_id" is not null;--> statement-breakpoint
CREATE INDEX `ticket_events_ticket` ON `ticket_events` (`ticket_id`,`seq`);--> statement-breakpoint
CREATE INDEX `ticket_events_at` ON `ticket_events` (`at`);--> statement-breakpoint
CREATE INDEX `ticket_events_review` ON `ticket_events` (`ticket_id`) WHERE "ticket_events"."needs_review" = 1;--> statement-breakpoint
CREATE INDEX `ticket_questions_message` ON `ticket_questions` (`message_ref`) WHERE "ticket_questions"."message_ref" is not null;--> statement-breakpoint
CREATE INDEX `ticket_questions_status` ON `ticket_questions` (`status`);--> statement-breakpoint
CREATE INDEX `ticket_relations_to` ON `ticket_relations` (`to_id`);--> statement-breakpoint
CREATE INDEX `tickets_status` ON `tickets` (`status`,`updated_at`);--> statement-breakpoint
CREATE INDEX `tickets_parent` ON `tickets` (`parent_id`) WHERE "tickets"."parent_id" is not null;--> statement-breakpoint
CREATE INDEX `tickets_origin` ON `tickets` (`origin_adapter_id`,`origin_chat_id`);