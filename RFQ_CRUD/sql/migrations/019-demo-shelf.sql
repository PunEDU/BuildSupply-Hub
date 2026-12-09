CREATE TABLE IF NOT EXISTS demo_supplier_listing (
    fixture_key VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    listing_id INT UNSIGNED NULL UNIQUE,
    FOREIGN KEY (listing_id) REFERENCES supplier_listing (listing_id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
