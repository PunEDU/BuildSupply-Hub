CREATE TABLE IF NOT EXISTS demo_administrator (
    user_id INT UNSIGNED PRIMARY KEY,
    FOREIGN KEY (user_id) REFERENCES app_user (user_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS demo_workspace (
    workspace_key VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL UNIQUE,
    FOREIGN KEY (user_id) REFERENCES app_user (user_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS demo_admin_context (
    token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    actor_user_id INT UNSIGNED NOT NULL,
    FOREIGN KEY (token_hash) REFERENCES app_session (token_hash) ON DELETE CASCADE,
    FOREIGN KEY (actor_user_id) REFERENCES demo_workspace (user_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
