CREATE TABLE IF NOT EXISTS purchase_order (
    po_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    po_number VARCHAR(24) NOT NULL UNIQUE,
    rfq_id INT UNSIGNED NOT NULL UNIQUE,
    supplier_company_id CHAR(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL,
    jobsite_id INT UNSIGNED NOT NULL,
    created_by_user_id INT UNSIGNED NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'DRAFT',
    created_at DATETIME NOT NULL,
    FOREIGN KEY (rfq_id) REFERENCES rfq (rfq_id),
    FOREIGN KEY (supplier_company_id) REFERENCES supplier (company_id),
    FOREIGN KEY (jobsite_id) REFERENCES jobsite (jobsite_id),
    FOREIGN KEY (created_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_revision (
    po_revision_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    po_id INT UNSIGNED NOT NULL,
    revision_no INT UNSIGNED NOT NULL,
    quote_version_id INT UNSIGNED NOT NULL,
    supplier_name VARCHAR(255) NOT NULL,
    site_name VARCHAR(120) NOT NULL,
    delivery_address_text VARCHAR(255) NULL,
    requested_delivery_start DATETIME NOT NULL,
    requested_delivery_end DATETIME NOT NULL,
    promised_delivery_start DATETIME NOT NULL,
    promised_delivery_end DATETIME NOT NULL,
    valid_through DATE NOT NULL,
    currency_code CHAR(3) NOT NULL,
    tax_basis_text VARCHAR(255) NULL,
    selection_reason VARCHAR(500) NOT NULL,
    created_at DATETIME NOT NULL,
    UNIQUE (po_id, revision_no),
    FOREIGN KEY (po_id) REFERENCES purchase_order (po_id),
    FOREIGN KEY (quote_version_id) REFERENCES quote_version (quote_version_id),
    CHECK (requested_delivery_start <= requested_delivery_end),
    CHECK (promised_delivery_start <= promised_delivery_end)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_line (
    po_line_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    po_id INT UNSIGNED NOT NULL,
    rfq_item_id INT UNSIGNED NOT NULL,
    line_no INT UNSIGNED NOT NULL,
    UNIQUE (po_id, line_no),
    UNIQUE (po_id, rfq_item_id),
    FOREIGN KEY (po_id) REFERENCES purchase_order (po_id),
    FOREIGN KEY (rfq_item_id) REFERENCES rfq_item (rfq_item_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_revision_line (
    po_revision_id INT UNSIGNED NOT NULL,
    po_line_id INT UNSIGNED NOT NULL,
    quote_line_id INT UNSIGNED NOT NULL,
    material_name VARCHAR(120) NOT NULL,
    offered_specification VARCHAR(500) NOT NULL,
    quantity DECIMAL(14,4) NOT NULL CHECK (quantity > 0),
    unit_id SMALLINT UNSIGNED NOT NULL,
    unit_code VARCHAR(64) NOT NULL,
    unit_price DECIMAL(14,4) NOT NULL CHECK (unit_price >= 0),
    PRIMARY KEY (po_revision_id, po_line_id),
    FOREIGN KEY (po_revision_id) REFERENCES po_revision (po_revision_id),
    FOREIGN KEY (po_line_id) REFERENCES po_line (po_line_id),
    FOREIGN KEY (quote_line_id) REFERENCES quote_line (quote_line_id),
    FOREIGN KEY (unit_id) REFERENCES unit (unit_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_revision_charge (
    po_revision_id INT UNSIGNED NOT NULL,
    charge_type ENUM('FREIGHT', 'TAX') NOT NULL,
    amount DECIMAL(14,4) NOT NULL CHECK (amount >= 0),
    PRIMARY KEY (po_revision_id, charge_type),
    FOREIGN KEY (po_revision_id) REFERENCES po_revision (po_revision_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
