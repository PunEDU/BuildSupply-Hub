-- Use Assignment 3's company key so existing suppliers can be reused.
CREATE TABLE IF NOT EXISTS supplier (
    company_id CHAR(8) PRIMARY KEY,
    supplier_name VARCHAR(255) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs;

CREATE TABLE IF NOT EXISTS app_user (
    user_id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(254) NOT NULL UNIQUE,
    display_name VARCHAR(120) NOT NULL,
    password_hash VARCHAR(160) NOT NULL,
    role ENUM('CONTRACTOR', 'SUPPLIER') NOT NULL,
    supplier_company_id CHAR(8) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NULL,
    FOREIGN KEY (supplier_company_id) REFERENCES supplier (company_id),
    CHECK ((role = 'SUPPLIER') = (supplier_company_id IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 AUTO_INCREMENT=4;

CREATE TABLE IF NOT EXISTS app_session (
    token_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    user_id INT UNSIGNED NOT NULL,
    expires_at DATETIME NOT NULL,
    FOREIGN KEY (user_id) REFERENCES app_user (user_id) ON DELETE CASCADE,
    INDEX (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
