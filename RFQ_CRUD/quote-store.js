function createQuoteStore(pool, invitations) {
    async function versions(invitationId, connection = pool) {
        const [rows] = await connection.execute(`SELECT q.*, freight.amount AS freight, tax.amount AS tax
            FROM quote_version AS q
            LEFT JOIN quote_charge AS freight ON freight.quote_version_id = q.quote_version_id AND freight.charge_type = 'FREIGHT'
            LEFT JOIN quote_charge AS tax ON tax.quote_version_id = q.quote_version_id AND tax.charge_type = 'TAX'
            WHERE q.invitation_id = ? ORDER BY q.version_no DESC`, [invitationId]);
        return rows;
    }

    async function lines(versionId) {
        const [rows] = await pool.execute(`SELECT rfq_item_id, offered_specification, quoted_quantity, unit_price
            FROM quote_line WHERE quote_version_id = ?`, [versionId]);
        return rows;
    }

    async function submit(user, invitationId, baseVersion, values, quoteLines) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const invitation = await invitations.get(user.supplier_company_id, invitationId, connection, true);
            if (!invitation) {
                await connection.rollback();
                return 'missing';
            }
            const [latest] = await versions(invitationId, connection);
            if ((latest?.version_no || 0) !== baseVersion) {
                await connection.rollback();
                return 'stale';
            }
            const [result] = await connection.execute(`INSERT INTO quote_version (invitation_id, version_no,
                submitted_by_user_id, tax_basis_text, valid_through, promised_delivery_start, promised_delivery_end, submitted_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`, [invitationId, baseVersion + 1, user.user_id,
                values.tax_basis_text || null, values.valid_through, values.promised_delivery_start, values.promised_delivery_end]);
            const id = result.insertId;
            for (const line of quoteLines) {
                await connection.execute(`INSERT INTO quote_line (quote_version_id, rfq_item_id, offered_specification,
                    quoted_quantity, unit_id, unit_price) VALUES (?, ?, ?, ?, ?, ?)`,
                [id, line.rfq_item_id, line.offered_specification, line.quoted_quantity, line.unit_id, line.unit_price]);
            }
            await connection.execute(`INSERT INTO quote_charge (quote_version_id, charge_type, amount)
                VALUES (?, 'FREIGHT', ?), (?, 'TAX', ?)`, [id, values.freight || null, id, values.tax || null]);
            await connection.commit();
            return 'saved';
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    async function received(rfqId) {
        const [rows] = await pool.execute(`WITH latest AS (
                SELECT q.invitation_id, MAX(q.version_no) AS version_no
                FROM quote_version AS q JOIN invitation AS i ON i.invitation_id = q.invitation_id
                WHERE i.rfq_id = ? GROUP BY q.invitation_id
            ), costs AS (
                SELECT l.quote_version_id, SUM(l.quoted_quantity * l.unit_price) AS materials_total,
                    SUM(l.quoted_quantity <> item.requested_quantity
                        OR BINARY l.offered_specification <> BINARY item.specification_text) AS changed_lines
                FROM latest JOIN quote_version AS q ON q.invitation_id = latest.invitation_id AND q.version_no = latest.version_no
                JOIN quote_line AS l ON l.quote_version_id = q.quote_version_id
                JOIN rfq_item AS item ON item.rfq_item_id = l.rfq_item_id
                GROUP BY l.quote_version_id
            ) SELECT q.quote_version_id, q.version_no, q.currency_code, q.tax_basis_text,
                q.valid_through, q.promised_delivery_start, q.promised_delivery_end, s.supplier_name,
                freight.amount AS freight, tax.amount AS tax, costs.materials_total,
                ROUND(costs.materials_total + freight.amount + tax.amount, 2) AS delivered_total,
                costs.changed_lines > 0 AS changed_items,
                (q.promised_delivery_start < r.requested_delivery_start OR q.promised_delivery_end > r.requested_delivery_end) AS outside_window,
                q.valid_through < UTC_DATE() AS is_expired,
                i.revoked_at IS NOT NULL AS is_revoked
            FROM latest
            JOIN quote_version AS q ON q.invitation_id = latest.invitation_id AND q.version_no = latest.version_no
            JOIN costs ON costs.quote_version_id = q.quote_version_id
            JOIN invitation AS i ON i.invitation_id = q.invitation_id
            JOIN rfq AS r ON r.rfq_id = i.rfq_id
            JOIN supplier AS s ON s.company_id = i.supplier_company_id
            LEFT JOIN quote_charge AS freight ON freight.quote_version_id = q.quote_version_id AND freight.charge_type = 'FREIGHT'
            LEFT JOIN quote_charge AS tax ON tax.quote_version_id = q.quote_version_id AND tax.charge_type = 'TAX'
            ORDER BY s.supplier_name, q.quote_version_id`, [rfqId]);
        return rows;
    }

    return { versions, lines, submit, received };
}

module.exports = { createQuoteStore };
