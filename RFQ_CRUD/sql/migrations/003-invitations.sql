CREATE TABLE IF NOT EXISTS invitation (
    invitation_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    rfq_id INT UNSIGNED NOT NULL,
    supplier_company_id CHAR(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL,
    sent_by_user_id INT UNSIGNED NOT NULL,
    first_sent_at DATETIME NOT NULL,
    expires_at DATETIME NOT NULL,
    revoked_at DATETIME NULL,
    UNIQUE (rfq_id, supplier_company_id),
    INDEX (supplier_company_id, expires_at),
    FOREIGN KEY (rfq_id) REFERENCES rfq (rfq_id),
    FOREIGN KEY (supplier_company_id) REFERENCES supplier (company_id),
    FOREIGN KEY (sent_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
