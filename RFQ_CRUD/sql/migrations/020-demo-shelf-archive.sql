CREATE TABLE IF NOT EXISTS archived_demo_supplier_listing (
    listing_id INT UNSIGNED PRIMARY KEY,
    previously_published BOOLEAN NOT NULL,
    archived_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (listing_id) REFERENCES supplier_listing (listing_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
