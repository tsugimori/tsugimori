CREATE TABLE `task_turns` (
	`task_id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`turn` integer NOT NULL,
	CONSTRAINT `fk_task_turns_task_id_tasks_id_fk` FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
ALTER TABLE `approvals` ADD `summary` text;--> statement-breakpoint
CREATE INDEX `task_turns_session` ON `task_turns` (`session_id`,`turn`);