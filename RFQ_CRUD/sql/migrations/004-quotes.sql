CREATE TABLE IF NOT EXISTS quote_version (
    quote_version_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    invitation_id INT UNSIGNED NOT NULL,
    version_no INT UNSIGNED NOT NULL,
    submitted_by_user_id INT UNSIGNED NOT NULL,
    currency_code CHAR(3) NOT NULL DEFAULT 'TWD',
    tax_basis_text VARCHAR(255) NULL,
    valid_through DATE NOT NULL,
    promised_delivery_start DATETIME NOT NULL,
    promised_delivery_end DATETIME NOT NULL,
    submitted_at DATETIME NOT NULL,
    UNIQUE (invitation_id, version_no),
    FOREIGN KEY (invitation_id) REFERENCES invitation (invitation_id),
    FOREIGN KEY (submitted_by_user_id) REFERENCES app_user (user_id),
    CHECK (promised_delivery_start <= promised_delivery_end)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS quote_line (
    quote_line_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    quote_version_id INT UNSIGNED NOT NULL,
    rfq_item_id INT UNSIGNED NOT NULL,
    offered_specification VARCHAR(500) NOT NULL,
    quoted_quantity DECIMAL(14,4) NOT NULL CHECK (quoted_quantity > 0),
    unit_id SMALLINT UNSIGNED NOT NULL,
    unit_price DECIMAL(14,4) NOT NULL CHECK (unit_price >= 0),
    UNIQUE (quote_version_id, rfq_item_id),
    FOREIGN KEY (quote_version_id) REFERENCES quote_version (quote_version_id) ON DELETE CASCADE,
    FOREIGN KEY (rfq_item_id) REFERENCES rfq_item (rfq_item_id),
    FOREIGN KEY (unit_id) REFERENCES unit (unit_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS quote_charge (
    quote_version_id INT UNSIGNED NOT NULL,
    charge_type ENUM('FREIGHT', 'TAX') NOT NULL,
    amount DECIMAL(14,4) NULL CHECK (amount >= 0),
    PRIMARY KEY (quote_version_id, charge_type),
    FOREIGN KEY (quote_version_id) REFERENCES quote_version (quote_version_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
