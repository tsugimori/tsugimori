CREATE TABLE `login_expiry_notices` (
	`target` text NOT NULL,
	`expires_at` integer NOT NULL,
	`threshold` text NOT NULL,
	`sent_at` integer NOT NULL,
	CONSTRAINT `login_expiry_notices_pk` PRIMARY KEY(`target`, `expires_at`, `threshold`)
);
