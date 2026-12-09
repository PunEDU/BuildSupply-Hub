CREATE TABLE IF NOT EXISTS supplier_listing_image (
    listing_id INT UNSIGNED PRIMARY KEY,
    image_bytes MEDIUMBLOB NOT NULL,
    FOREIGN KEY (listing_id) REFERENCES supplier_listing (listing_id) ON DELETE CASCADE
) ENGINE=InnoDB;
