CREATE TABLE IF NOT EXISTS buyer_organization (
    organization_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    organization_name VARCHAR(120) NOT NULL,
    owner_user_id INT UNSIGNED NOT NULL UNIQUE,
    FOREIGN KEY (owner_user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS organization_member (
    organization_id INT UNSIGNED NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    is_admin BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (organization_id, user_id),
    FOREIGN KEY (organization_id) REFERENCES buyer_organization (organization_id),
    FOREIGN KEY (user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS organization_jobsite (
    jobsite_id INT UNSIGNED PRIMARY KEY,
    organization_id INT UNSIGNED NOT NULL,
    FOREIGN KEY (jobsite_id) REFERENCES jobsite (jobsite_id),
    FOREIGN KEY (organization_id) REFERENCES buyer_organization (organization_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS jobsite_role (
    jobsite_id INT UNSIGNED NOT NULL,
    user_id INT UNSIGNED NOT NULL,
    capability ENUM('PURCHASER','APPROVER','RECEIVER') NOT NULL,
    PRIMARY KEY (jobsite_id, user_id, capability),
    FOREIGN KEY (jobsite_id) REFERENCES organization_jobsite (jobsite_id),
    FOREIGN KEY (user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS platform_operator (
    user_id INT UNSIGNED PRIMARY KEY,
    FOREIGN KEY (user_id) REFERENCES app_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
