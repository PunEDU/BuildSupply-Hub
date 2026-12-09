const quoteTerms = 'terms.other_charge';
const taipeiDate = 'DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR)';

function createQuoteStore(pool, invitations, rfqs) {
    async function versions(invitationId, connection = pool) {
        const [rows] = await connection.execute(`SELECT q.*, freight.amount AS freight, tax.amount AS tax,
            ${quoteTerms} AS other_charge, terms.other_charge_label, terms.commercial_terms
            FROM quote_version AS q
            LEFT JOIN quote_charge AS freight ON freight.quote_version_id = q.quote_version_id AND freight.charge_type = 'FREIGHT'
            LEFT JOIN quote_charge AS tax ON tax.quote_version_id = q.quote_version_id AND tax.charge_type = 'TAX'
            LEFT JOIN quote_commercial_terms AS terms ON terms.quote_version_id = q.quote_version_id
            WHERE q.invitation_id = ? ORDER BY q.version_no DESC`, [invitationId]);
        return rows;
    }

    async function lines(versionId) {
        const [rows] = await pool.execute(`SELECT rfq_item_id, offered_specification, quoted_quantity, unit_price, discount
            FROM priced_quote_line WHERE quote_version_id = ?`, [versionId]);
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
                const [inserted] = await connection.execute(`INSERT INTO quote_line (quote_version_id, rfq_item_id, offered_specification,
                    quoted_quantity, unit_id, unit_price) VALUES (?, ?, ?, ?, ?, ?)`,
                [id, line.rfq_item_id, line.offered_specification, line.quoted_quantity, line.unit_id, line.unit_price]);
                if (Number(line.discount)) await connection.execute('INSERT INTO quote_line_discount VALUES (?, ?)', [inserted.insertId, line.discount]);
            }
            await connection.execute(`INSERT INTO quote_charge (quote_version_id, charge_type, amount)
                VALUES (?, 'FREIGHT', ?), (?, 'TAX', ?)`, [id, values.freight || null, id, values.tax || null]);
            await connection.execute('INSERT INTO quote_commercial_terms VALUES (?, ?, ?, ?)',
                [id, values.other_charge || null, values.other_charge_label || null, values.commercial_terms || null]);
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
                SELECT l.quote_version_id, SUM(l.line_total) AS materials_total,
                    SUM(l.quoted_quantity <> item.requested_quantity
                        OR l.unit_id <> item.unit_id OR BINARY l.offered_specification <> BINARY item.specification_text) AS changed_lines
                FROM latest JOIN quote_version AS q ON q.invitation_id = latest.invitation_id AND q.version_no = latest.version_no
                JOIN priced_quote_line AS l ON l.quote_version_id = q.quote_version_id
                JOIN rfq_item AS item ON item.rfq_item_id = l.rfq_item_id
                GROUP BY l.quote_version_id
            ) SELECT q.quote_version_id, q.version_no, q.currency_code, q.tax_basis_text,
                q.valid_through, q.promised_delivery_start, q.promised_delivery_end, s.supplier_name, i.supplier_company_id,
                freight.amount AS freight, tax.amount AS tax, costs.materials_total,
                ${quoteTerms} AS other_charge, terms.other_charge_label,
                ROUND(costs.materials_total + freight.amount + tax.amount + ${quoteTerms}, 2) AS delivered_total,
                costs.changed_lines > 0 AS changed_items,
                (q.promised_delivery_start < r.requested_delivery_start OR q.promised_delivery_end > r.requested_delivery_end) AS outside_window,
                q.valid_through < ${taipeiDate} AS is_expired,
                i.revoked_at IS NOT NULL AS is_revoked
            FROM latest
            JOIN quote_version AS q ON q.invitation_id = latest.invitation_id AND q.version_no = latest.version_no
            JOIN costs ON costs.quote_version_id = q.quote_version_id
            JOIN invitation AS i ON i.invitation_id = q.invitation_id
            JOIN rfq AS r ON r.rfq_id = i.rfq_id
            JOIN supplier AS s ON s.company_id = i.supplier_company_id
            LEFT JOIN quote_charge AS freight ON freight.quote_version_id = q.quote_version_id AND freight.charge_type = 'FREIGHT'
            LEFT JOIN quote_charge AS tax ON tax.quote_version_id = q.quote_version_id AND tax.charge_type = 'TAX'
            LEFT JOIN quote_commercial_terms AS terms ON terms.quote_version_id = q.quote_version_id
            ORDER BY (delivered_total IS NULL OR changed_items OR outside_window OR is_expired OR is_revoked),
                delivered_total IS NULL, delivered_total, s.supplier_name, q.quote_version_id`, [rfqId]);
        return rows;
    }

    async function getForBuyer(rfqId, versionId, connection = pool) {
        const [[quote]] = await connection.execute(`SELECT q.*, i.supplier_company_id, s.supplier_name, freight.amount AS freight, tax.amount AS tax,
                ${quoteTerms} AS other_charge, terms.other_charge_label, terms.commercial_terms,
                q.version_no = (SELECT MAX(version_no) FROM quote_version WHERE invitation_id = q.invitation_id) AS is_latest,
                (q.valid_through < ${taipeiDate} OR i.revoked_at IS NOT NULL) AS unavailable
            FROM invitation AS i JOIN quote_version AS q ON q.invitation_id = i.invitation_id
            JOIN supplier AS s ON s.company_id = i.supplier_company_id
            LEFT JOIN quote_charge AS freight ON freight.quote_version_id = q.quote_version_id AND freight.charge_type = 'FREIGHT'
            LEFT JOIN quote_charge AS tax ON tax.quote_version_id = q.quote_version_id AND tax.charge_type = 'TAX'
            LEFT JOIN quote_commercial_terms AS terms ON terms.quote_version_id = q.quote_version_id
            WHERE i.rfq_id = ? AND q.quote_version_id = ?`, [rfqId, versionId]);
        if (!quote) return null;
        const [items] = await connection.execute(`SELECT item.rfq_item_id, item.line_no, item.material_name, item.specification_text, item.requested_quantity,
                l.quote_line_id, l.unit_id, l.offered_specification, l.quoted_quantity, l.unit_price, l.discount, l.line_total, u.unit_code
            FROM priced_quote_line AS l JOIN rfq_item AS item ON item.rfq_item_id = l.rfq_item_id
            JOIN unit AS u ON u.unit_id = l.unit_id WHERE l.quote_version_id = ? ORDER BY item.line_no`, [versionId]);
        return { ...quote, items, selectable: quote.is_latest && !quote.unavailable && quote.freight !== null && quote.tax !== null && quote.other_charge !== null };
    }

    async function selection(rfqId) {
        const [[row]] = await pool.execute(`SELECT q.quote_version_id, q.version_no, s.supplier_name, a.selection_reason,
                q.version_no < (SELECT MAX(version_no) FROM quote_version WHERE invitation_id = q.invitation_id) AS superseded
            FROM rfq_selection AS a JOIN quote_version AS q ON q.quote_version_id = a.quote_version_id
            JOIN invitation AS i ON i.invitation_id = q.invitation_id
            JOIN supplier AS s ON s.company_id = i.supplier_company_id WHERE a.rfq_id = ?`, [rfqId]);
        return row;
    }

    async function select(buyerId, rfqId, versionId, reason) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            const rfq = await rfqs.getRfq(buyerId, rfqId, connection, true);
            if (!rfq || rfq.status !== 'SENT') {
                await connection.rollback();
                return false;
            }
            // A supplier locks the same invitation when publishing a new version.
            const [[quote]] = await connection.execute(`SELECT q.invitation_id, q.version_no,
                    q.valid_through >= ${taipeiDate} AND i.revoked_at IS NULL AS available
                FROM invitation AS i JOIN quote_version AS q ON q.invitation_id = i.invitation_id
                WHERE i.rfq_id = ? AND q.quote_version_id = ? FOR UPDATE OF i`, [rfqId, versionId]);
            const [latest] = quote?.available ? await versions(quote.invitation_id, connection) : [];
            if (!latest || latest.quote_version_id !== versionId || latest.freight === null || latest.tax === null || latest.other_charge === null) {
                await connection.rollback();
                return false;
            }
            await connection.execute(`INSERT INTO rfq_selection (rfq_id, quote_version_id, selected_by_user_id, selection_reason, selected_at)
                VALUES (?, ?, ?, ?, UTC_TIMESTAMP()) AS selected
                ON DUPLICATE KEY UPDATE quote_version_id = selected.quote_version_id, selected_by_user_id = selected.selected_by_user_id,
                    selection_reason = selected.selection_reason, selected_at = selected.selected_at`, [rfqId, versionId, buyerId, reason]);
            await connection.commit();
            return true;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    return { versions, lines, submit, received, getForBuyer, selection, select };
}

module.exports = { createQuoteStore };
