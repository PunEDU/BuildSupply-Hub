CREATE TABLE IF NOT EXISTS rfq_selection (
    rfq_id INT UNSIGNED PRIMARY KEY,
    quote_version_id INT UNSIGNED NOT NULL UNIQUE,
    selected_by_user_id INT UNSIGNED NOT NULL,
    selection_reason VARCHAR(500) NOT NULL,
    selected_at DATETIME NOT NULL,
    FOREIGN KEY (rfq_id) REFERENCES rfq (rfq_id),
    FOREIGN KEY (quote_version_id) REFERENCES quote_version (quote_version_id),
    FOREIGN KEY (selected_by_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
