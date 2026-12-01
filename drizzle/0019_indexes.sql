CREATE INDEX `activity_task_idx` ON `activity` (`task_id`);--> statement-breakpoint
CREATE INDEX `subtasks_task_idx` ON `subtasks` (`task_id`);--> statement-breakpoint
CREATE INDEX `sync_tombstones_hlc_idx` ON `sync_tombstones` (`hlc`);--> statement-breakpoint
CREATE INDEX `task_links_task_idx` ON `task_links` (`task_id`);--> statement-breakpoint
CREATE INDEX `tasks_completed_idx` ON `tasks` (`completed_by_id`,`completed_at`);--> statement-breakpoint
CREATE INDEX `tasks_list_idx` ON `tasks` (`list_id`);