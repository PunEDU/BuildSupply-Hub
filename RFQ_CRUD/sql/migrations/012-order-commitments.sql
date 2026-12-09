CREATE TABLE IF NOT EXISTS provider_order_limit (
    provider_limit_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    provider_code VARCHAR(50) NOT NULL,
    account_reference VARCHAR(120) NOT NULL,
    currency_code CHAR(3) NOT NULL,
    gross_order_limit DECIMAL(30,2) NOT NULL CHECK (gross_order_limit > 0),
    hub_fee_rate DECIMAL(8,6) NOT NULL CHECK (hub_fee_rate BETWEEN 0 AND 1),
    valid_from DATETIME NOT NULL,
    valid_until DATETIME NULL,
    confirmed_at DATETIME NOT NULL,
    revoked_at DATETIME NULL,
    evidence_reference VARCHAR(150) NOT NULL UNIQUE,
    is_demo BOOLEAN NOT NULL DEFAULT FALSE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_approval (
    po_revision_id INT UNSIGNED PRIMARY KEY,
    approver_user_id INT UNSIGNED NOT NULL,
    requested_by_user_id INT UNSIGNED NOT NULL,
    requested_at DATETIME NOT NULL,
    decision ENUM('PENDING','APPROVED','REJECTED') NOT NULL DEFAULT 'PENDING',
    decided_at DATETIME NULL,
    reason_text VARCHAR(500) NULL,
    FOREIGN KEY (po_revision_id) REFERENCES po_revision (po_revision_id),
    FOREIGN KEY (approver_user_id) REFERENCES app_user (user_id),
    FOREIGN KEY (requested_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_revision_change (
    po_revision_id INT UNSIGNED PRIMARY KEY,
    based_on_revision_id INT UNSIGNED NOT NULL,
    actor_user_id INT UNSIGNED NOT NULL,
    reason_text VARCHAR(500) NOT NULL,
    FOREIGN KEY (po_revision_id) REFERENCES po_revision (po_revision_id),
    FOREIGN KEY (based_on_revision_id) REFERENCES po_revision (po_revision_id),
    FOREIGN KEY (actor_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_issue (
    po_issue_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    po_revision_id INT UNSIGNED NOT NULL UNIQUE,
    provider_limit_id INT UNSIGNED NOT NULL,
    issued_by_user_id INT UNSIGNED NOT NULL,
    issued_at DATETIME NOT NULL,
    responded_by_user_id INT UNSIGNED NULL,
    response_decision ENUM('ACCEPTED','DECLINED') NULL,
    responded_at DATETIME NULL,
    response_reason VARCHAR(500) NULL,
    FOREIGN KEY (po_revision_id) REFERENCES po_revision (po_revision_id),
    FOREIGN KEY (provider_limit_id) REFERENCES provider_order_limit (provider_limit_id),
    FOREIGN KEY (issued_by_user_id) REFERENCES app_user (user_id),
    FOREIGN KEY (responded_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
