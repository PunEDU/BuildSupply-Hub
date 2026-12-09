CREATE TABLE IF NOT EXISTS supplier_rating (
    rating_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    buyer_user_id INT UNSIGNED NOT NULL,
    supplier_company_id CHAR(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL,
    jobsite_id INT UNSIGNED NOT NULL,
    purchase_reference VARCHAR(80) NOT NULL,
    completed_on DATE NOT NULL,
    score TINYINT UNSIGNED NOT NULL CHECK (score BETWEEN 1 AND 5),
    recommendation ENUM('PREFER', 'NEUTRAL', 'AVOID') NOT NULL,
    notes VARCHAR(500) NULL,
    lock_version INT UNSIGNED NOT NULL DEFAULT 1,
    FOREIGN KEY (buyer_user_id) REFERENCES app_user (user_id),
    FOREIGN KEY (supplier_company_id) REFERENCES supplier (company_id),
    FOREIGN KEY (jobsite_id) REFERENCES jobsite (jobsite_id),
    UNIQUE (buyer_user_id, supplier_company_id, purchase_reference),
    INDEX (buyer_user_id, supplier_company_id, completed_on, rating_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
