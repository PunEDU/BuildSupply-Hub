CREATE TABLE IF NOT EXISTS rfq_organization (
    rfq_id INT UNSIGNED PRIMARY KEY,
    organization_id INT UNSIGNED NOT NULL,
    FOREIGN KEY (rfq_id) REFERENCES rfq (rfq_id) ON DELETE CASCADE,
    FOREIGN KEY (organization_id) REFERENCES buyer_organization (organization_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
