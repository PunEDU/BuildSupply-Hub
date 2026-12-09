-- IDs 1–3 belong to the optional demo accounts, including the original Contractor's jobsites.
SET SESSION information_schema_stats_expiry = 0;
SET @reserve_demo_ids = IF(COALESCE((SELECT AUTO_INCREMENT FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'app_user'), 1) < 4,
    'ALTER TABLE app_user AUTO_INCREMENT = 4', 'SELECT 1');
PREPARE reserve_demo_ids FROM @reserve_demo_ids;
EXECUTE reserve_demo_ids;
DEALLOCATE PREPARE reserve_demo_ids;
