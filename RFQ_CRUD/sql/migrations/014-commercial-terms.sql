CREATE TABLE IF NOT EXISTS quote_commercial_terms (
    quote_version_id INT UNSIGNED PRIMARY KEY,
    other_charge DECIMAL(14,4) NULL CHECK (other_charge >= 0),
    other_charge_label VARCHAR(255) NULL,
    commercial_terms VARCHAR(1000) NULL,
    FOREIGN KEY (quote_version_id) REFERENCES quote_version (quote_version_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS quote_line_discount (
    quote_line_id INT UNSIGNED PRIMARY KEY,
    discount DECIMAL(14,4) NOT NULL CHECK (discount > 0),
    FOREIGN KEY (quote_line_id) REFERENCES quote_line (quote_line_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_commercial_terms (
    po_revision_id INT UNSIGNED PRIMARY KEY,
    other_charge DECIMAL(14,4) NOT NULL CHECK (other_charge >= 0),
    other_charge_label VARCHAR(255) NULL,
    commercial_terms VARCHAR(1000) NULL,
    FOREIGN KEY (po_revision_id) REFERENCES po_revision (po_revision_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS po_line_discount (
    po_revision_id INT UNSIGNED NOT NULL,
    po_line_id INT UNSIGNED NOT NULL,
    discount DECIMAL(14,4) NOT NULL CHECK (discount > 0),
    PRIMARY KEY (po_revision_id, po_line_id),
    FOREIGN KEY (po_revision_id, po_line_id) REFERENCES po_revision_line (po_revision_id, po_line_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE OR REPLACE VIEW priced_quote_line AS
SELECT l.*, COALESCE(d.discount, 0) AS discount, l.quoted_quantity * l.unit_price - COALESCE(d.discount, 0) AS line_total
FROM quote_line AS l LEFT JOIN quote_line_discount AS d ON d.quote_line_id = l.quote_line_id;

CREATE OR REPLACE VIEW priced_po_line AS
SELECT l.*, COALESCE(d.discount, 0) AS discount, l.quantity * l.unit_price - COALESCE(d.discount, 0) AS line_total
FROM po_revision_line AS l LEFT JOIN po_line_discount AS d ON d.po_revision_id = l.po_revision_id AND d.po_line_id = l.po_line_id;

CREATE OR REPLACE VIEW po_cost AS
SELECT r.po_revision_id, goods.materials_subtotal, freight.amount AS freight, tax.amount AS tax,
    COALESCE(terms.other_charge, 0) AS other_charge, terms.other_charge_label, terms.commercial_terms,
    ROUND(goods.materials_subtotal + freight.amount + tax.amount + COALESCE(terms.other_charge, 0), 2) AS delivered_total
FROM po_revision AS r
JOIN (SELECT po_revision_id, SUM(line_total) AS materials_subtotal FROM priced_po_line GROUP BY po_revision_id) AS goods
  ON goods.po_revision_id = r.po_revision_id
JOIN po_revision_charge AS freight ON freight.po_revision_id = r.po_revision_id AND freight.charge_type = 'FREIGHT'
JOIN po_revision_charge AS tax ON tax.po_revision_id = r.po_revision_id AND tax.charge_type = 'TAX'
LEFT JOIN po_commercial_terms AS terms ON terms.po_revision_id = r.po_revision_id;
