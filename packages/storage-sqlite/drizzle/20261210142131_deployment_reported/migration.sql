-- Deployment approvals from before reports were recorded count as reported,
-- so a startup wake-up never waits for their result.
UPDATE `approvals` SET `continuation` = json_set(`continuation`, '$.reportedAt', coalesce(`decided_at`, `requested_at`, 0))
WHERE json_extract(`continuation`, '$.kind') = 'deployment' AND json_extract(`continuation`, '$.reportedAt') IS NULL;
