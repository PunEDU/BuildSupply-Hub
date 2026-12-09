CREATE TABLE IF NOT EXISTS checkout_attempt (
    checkout_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    po_issue_id INT UNSIGNED NOT NULL,
    inspection_id INT UNSIGNED NOT NULL,
    purchaser_user_id INT UNSIGNED NOT NULL,
    request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    provider_reference CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    quantity DECIMAL(14,4) NOT NULL CHECK (quantity > 0),
    goods_cents DECIMAL(30,0) NOT NULL CHECK (goods_cents >= 0),
    freight_cents DECIMAL(30,0) NOT NULL CHECK (freight_cents >= 0),
    tax_cents DECIMAL(30,0) NOT NULL CHECK (tax_cents >= 0),
    other_cents DECIMAL(30,0) NOT NULL CHECK (other_cents >= 0),
    status ENUM('PENDING','FAILED','CONFIRMED') NOT NULL DEFAULT 'PENDING',
    requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at DATETIME NULL,
    FOREIGN KEY (po_issue_id) REFERENCES po_issue (po_issue_id),
    FOREIGN KEY (inspection_id) REFERENCES inspection_decision (inspection_id),
    FOREIGN KEY (purchaser_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS paid_return (
    return_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    checkout_id INT UNSIGNED NOT NULL,
    recorded_by_user_id INT UNSIGNED NOT NULL,
    request_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    provider_reference CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
    quantity DECIMAL(14,4) NOT NULL CHECK (quantity > 0),
    reason_text VARCHAR(500) NOT NULL,
    goods_cents DECIMAL(30,0) NOT NULL CHECK (goods_cents >= 0),
    freight_cents DECIMAL(30,0) NOT NULL CHECK (freight_cents >= 0),
    tax_cents DECIMAL(30,0) NOT NULL CHECK (tax_cents >= 0),
    other_cents DECIMAL(30,0) NOT NULL CHECK (other_cents >= 0),
    hub_fee_cents DECIMAL(30,0) NOT NULL CHECK (hub_fee_cents >= 0),
    status ENUM('PENDING','FAILED','CONFIRMED') NOT NULL DEFAULT 'PENDING',
    requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at DATETIME NULL,
    FOREIGN KEY (checkout_id) REFERENCES checkout_attempt (checkout_id),
    FOREIGN KEY (recorded_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS finance_provider_event (
    event_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    checkout_id INT UNSIGNED NOT NULL,
    return_id INT UNSIGNED NULL,
    provider_code VARCHAR(50) NOT NULL,
    account_reference VARCHAR(120) NOT NULL,
    event_reference VARCHAR(150) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    event_type ENUM('PAYMENT_CONFIRMED','PAYMENT_FAILED','PAYOUT_CONFIRMED','REFUND_CONFIRMED','REFUND_FAILED') NOT NULL,
    received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (provider_code, account_reference, event_reference),
    FOREIGN KEY (checkout_id) REFERENCES checkout_attempt (checkout_id),
    FOREIGN KEY (return_id) REFERENCES paid_return (return_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS finance_ledger (
    event_id INT UNSIGNED PRIMARY KEY,
    currency_code CHAR(3) NOT NULL,
    net_goods_cents DECIMAL(30,0) NOT NULL DEFAULT 0,
    freight_cents DECIMAL(30,0) NOT NULL DEFAULT 0,
    tax_cents DECIMAL(30,0) NOT NULL DEFAULT 0,
    other_cents DECIMAL(30,0) NOT NULL DEFAULT 0,
    hub_fee_cents DECIMAL(30,0) NOT NULL DEFAULT 0,
    processor_fee_cents DECIMAL(30,0) NOT NULL DEFAULT 0,
    supplier_payable_cents DECIMAL(30,0) NOT NULL DEFAULT 0,
    payout_cents DECIMAL(30,0) NOT NULL DEFAULT 0,
    FOREIGN KEY (event_id) REFERENCES finance_provider_event (event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE OR REPLACE VIEW checkout_financial_position AS
SELECT a.checkout_id,
    COALESCE(SUM(l.net_goods_cents + l.freight_cents + l.tax_cents + l.other_cents), 0) AS buyer_paid_cents,
    COALESCE(SUM(l.net_goods_cents), 0) AS retained_goods_cents,
    COALESCE(SUM(l.hub_fee_cents), 0) AS hub_fee_cents,
    COALESCE(SUM(l.processor_fee_cents), 0) AS processor_fee_cents,
    COALESCE(SUM(l.supplier_payable_cents), 0) AS supplier_payable_cents,
    COALESCE(SUM(l.payout_cents), 0) AS paid_out_cents,
    COALESCE(SUM(l.supplier_payable_cents - l.payout_cents), 0) AS payout_balance_cents,
    MAX(CASE WHEN e.event_type = 'PAYOUT_CONFIRMED' THEN e.received_at END) AS paid_out_at
FROM checkout_attempt AS a LEFT JOIN finance_provider_event AS e ON e.checkout_id = a.checkout_id
LEFT JOIN finance_ledger AS l ON l.event_id = e.event_id GROUP BY a.checkout_id;
