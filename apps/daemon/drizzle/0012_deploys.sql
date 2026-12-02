CREATE TABLE `deploy_configs` (
	`project_id` text PRIMARY KEY NOT NULL,
	`config` text NOT NULL,
	`auto_commit` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `deployments` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`target` text NOT NULL,
	`trigger` text NOT NULL,
	`status` text NOT NULL,
	`branch` text,
	`commit` text,
	`commit_message` text,
	`dirty` integer DEFAULT false NOT NULL,
	`command` text NOT NULL,
	`url` text,
	`terminal_id` text,
	`error` text,
	`log` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `deployments_project_idx` ON `deployments` (`project_id`,`started_at`);