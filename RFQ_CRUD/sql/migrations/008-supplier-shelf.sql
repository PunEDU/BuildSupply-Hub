CREATE TABLE IF NOT EXISTS supplier_listing (
    listing_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    supplier_company_id CHAR(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL,
    kind ENUM('GOODS', 'SERVICE') NOT NULL,
    title VARCHAR(120) NOT NULL,
    description VARCHAR(1000) NOT NULL,
    unit_label VARCHAR(40) NULL,
    indicative_price DECIMAL(14,4) NULL CHECK (indicative_price >= 0),
    availability VARCHAR(160) NULL,
    is_published BOOLEAN NOT NULL DEFAULT FALSE,
    lock_version INT UNSIGNED NOT NULL DEFAULT 1,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (supplier_company_id) REFERENCES supplier (company_id),
    INDEX (supplier_company_id, listing_id),
    INDEX (is_published, kind, listing_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
