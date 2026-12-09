ALTER TABLE finance_provider_event MODIFY event_type ENUM(
    'PAYMENT_CONFIRMED', 'PAYMENT_FAILED', 'PAYOUT_CONFIRMED', 'REFUND_CONFIRMED', 'REFUND_FAILED',
    'DISPUTE_OPENED', 'DISPUTE_RESOLVED'
) NOT NULL;

CREATE TABLE IF NOT EXISTS payment_dispute (
    dispute_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    checkout_id INT UNSIGNED NOT NULL,
    opened_event_id INT UNSIGNED NOT NULL UNIQUE,
    resolved_event_id INT UNSIGNED NULL UNIQUE,
    FOREIGN KEY (checkout_id) REFERENCES checkout_attempt (checkout_id),
    FOREIGN KEY (opened_event_id) REFERENCES finance_provider_event (event_id),
    FOREIGN KEY (resolved_event_id) REFERENCES finance_provider_event (event_id),
    INDEX (checkout_id, resolved_event_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
