CREATE TABLE IF NOT EXISTS shipment_declaration (
    shipment_declaration_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    po_issue_id INT UNSIGNED NOT NULL,
    declared_by_user_id INT UNSIGNED NOT NULL,
    declaration_type ENUM('PREPARING','DISPATCHED','DELAYED') NOT NULL,
    occurred_at DATETIME NOT NULL,
    statement_text VARCHAR(500) NOT NULL,
    recorded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    FOREIGN KEY (po_issue_id) REFERENCES po_issue (po_issue_id),
    FOREIGN KEY (declared_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS receipt_portion (
    receipt_portion_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    po_issue_id INT UNSIGNED NOT NULL,
    po_line_id INT UNSIGNED NOT NULL,
    received_by_user_id INT UNSIGNED NOT NULL,
    arrived_at DATETIME NOT NULL,
    quantity DECIMAL(14,4) NOT NULL CHECK (quantity > 0),
    note VARCHAR(500) NULL,
    corrects_receipt_id INT UNSIGNED NULL UNIQUE,
    recorded_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    FOREIGN KEY (po_issue_id) REFERENCES po_issue (po_issue_id),
    FOREIGN KEY (po_line_id) REFERENCES po_line (po_line_id),
    FOREIGN KEY (received_by_user_id) REFERENCES app_user (user_id),
    FOREIGN KEY (corrects_receipt_id) REFERENCES receipt_portion (receipt_portion_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS inspection_decision (
    inspection_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    receipt_portion_id INT UNSIGNED NOT NULL,
    inspected_by_user_id INT UNSIGNED NOT NULL,
    decided_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    accepted DECIMAL(14,4) NOT NULL CHECK (accepted >= 0),
    rejected DECIMAL(14,4) NOT NULL CHECK (rejected >= 0),
    note VARCHAR(500) NULL,
    request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    CHECK (accepted + rejected > 0),
    FOREIGN KEY (receipt_portion_id) REFERENCES receipt_portion (receipt_portion_id),
    FOREIGN KEY (inspected_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_outcome (
    po_id INT UNSIGNED PRIMARY KEY,
    confirmed_by_user_id INT UNSIGNED NOT NULL,
    closed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    closure_kind ENUM('COMPLETE','CLOSED_SHORT') NOT NULL,
    note VARCHAR(500) NULL,
    FOREIGN KEY (po_id) REFERENCES purchase_order (po_id),
    FOREIGN KEY (confirmed_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
