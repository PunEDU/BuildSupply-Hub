const { randomBytes } = require('node:crypto');
const { inTransaction } = require('./db');

const buyerScope = `EXISTS (SELECT 1 FROM app_user AS viewer WHERE viewer.user_id = ? AND (
    (r.created_by_user_id = viewer.user_id AND (r.jobsite_id IS NULL OR (NOT EXISTS (
        SELECT 1 FROM rfq_organization AS o WHERE o.rfq_id = r.rfq_id
    ) AND EXISTS (
        SELECT 1 FROM buyer_jobsite AS b WHERE b.buyer_id = viewer.user_id AND b.jobsite_id = r.jobsite_id
    )))) OR EXISTS (SELECT 1 FROM jobsite_role AS g JOIN organization_jobsite AS j ON j.jobsite_id = g.jobsite_id
        JOIN rfq_organization AS o ON o.rfq_id = r.rfq_id AND o.organization_id = j.organization_id
        JOIN organization_member AS m ON m.organization_id = j.organization_id AND m.user_id = g.user_id
        WHERE g.jobsite_id = r.jobsite_id AND g.user_id = viewer.user_id AND g.capability = 'PURCHASER')
))`;

function createRfqStore(pool) {
    async function rows(sql, params = [], connection = pool) {
        const [result] = await connection.execute(sql, params);
        return result;
    }

    async function allowedSite(connection, buyerId, siteId) {
        if (!siteId) return {};
        const [site] = await rows(`SELECT j.organization_id FROM buyer_jobsite AS b
            LEFT JOIN organization_jobsite AS j ON j.jobsite_id = b.jobsite_id AND EXISTS (
                SELECT 1 FROM jobsite_role AS gr JOIN organization_member AS m
                    ON m.organization_id = j.organization_id AND m.user_id = gr.user_id
                WHERE gr.jobsite_id = j.jobsite_id AND gr.user_id = b.buyer_id AND gr.capability = 'PURCHASER'
            ) WHERE b.buyer_id = ? AND b.jobsite_id = ? FOR SHARE OF b`, [buyerId, siteId], connection);
        return site;
    }

    async function getRfq(buyerId, rfqId, connection = pool, lock = false) {
        const [rfq] = await rows(`SELECT r.*, j.site_name
            FROM rfq AS r LEFT JOIN jobsite AS j ON j.jobsite_id = r.jobsite_id
            WHERE ${buyerScope} AND r.rfq_id = ? ${lock ? 'FOR UPDATE OF r' : ''}`,
        [buyerId, rfqId], connection);
        return rfq;
    }

    async function writeDraft(buyerId, rfqId, write) {
        const connection = await pool.getConnection();
        try {
            await connection.beginTransaction();
            // All changes under the same RFQ take this lock, including item inserts and RFQ deletion.
            const rfq = await getRfq(buyerId, rfqId, connection, true);
            const outcome = !rfq ? 'missing' : rfq.status !== 'DRAFT' ? 'locked' : await write(rfq, connection);
            await connection.commit();
            return outcome;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    return {
        getRfq,
        listRfqs(buyerId) {
            return rows(`SELECT r.rfq_id, r.rfq_number, r.status, r.created_at, j.site_name,
                    (SELECT COUNT(*) FROM rfq_item AS i WHERE i.rfq_id = r.rfq_id) AS item_count
                FROM rfq AS r LEFT JOIN jobsite AS j ON j.jobsite_id = r.jobsite_id
                WHERE ${buyerScope} ORDER BY r.rfq_id DESC`, [buyerId]);
        },
        listDashboardRfqs(buyerId) {
            return rows(`SELECT r.rfq_id, r.rfq_number, j.site_name, r.status, selection.quote_version_id, po.po_id, po.po_number,
                    CASE
                        WHEN r.status = 'DRAFT' THEN 'draft'
                        WHEN selection.quote_version_id IS NOT NULL THEN 'selected'
                        WHEN EXISTS (SELECT 1 FROM invitation AS i JOIN quote_version AS q ON q.invitation_id = i.invitation_id
                            WHERE i.rfq_id = r.rfq_id) THEN 'review'
                        ELSE 'awaiting'
                    END AS queue
                FROM rfq AS r
                LEFT JOIN jobsite AS j ON j.jobsite_id = r.jobsite_id
                LEFT JOIN rfq_selection AS selection ON selection.rfq_id = r.rfq_id
                LEFT JOIN purchase_order AS po ON po.rfq_id = r.rfq_id
                WHERE ${buyerScope} AND r.status IN ('DRAFT', 'SENT') ORDER BY r.rfq_id DESC`, [buyerId]);
        },
        listSites(buyerId) {
            return rows(`SELECT j.jobsite_id, j.site_name FROM jobsite AS j
                JOIN buyer_jobsite AS b ON b.jobsite_id = j.jobsite_id
                WHERE b.buyer_id = ? ORDER BY j.site_name`, [buyerId]);
        },
        listUnits() {
            return rows('SELECT unit_id, unit_code FROM unit ORDER BY unit_code');
        },
        listSuppliers() {
            return rows('SELECT company_id, supplier_name FROM supplier ORDER BY supplier_name, company_id');
        },
        listInvitedSuppliers(rfqId) {
            return rows(`SELECT i.invitation_id, s.supplier_name, i.revoked_at,
                    i.revoked_at IS NULL AND i.expires_at > UTC_TIMESTAMP() AS can_revoke
                FROM invitation AS i JOIN supplier AS s ON s.company_id = i.supplier_company_id
                WHERE i.rfq_id = ? ORDER BY s.supplier_name`, [rfqId]);
        },
        async revokeInvitation(buyerId, rfqId, invitationId) {
            const result = await rows(`UPDATE invitation AS i JOIN rfq AS r ON r.rfq_id = i.rfq_id
                SET i.revoked_at = UTC_TIMESTAMP() WHERE ${buyerScope} AND r.rfq_id = ? AND i.invitation_id = ?
                AND i.revoked_at IS NULL AND i.expires_at > UTC_TIMESTAMP()`, [buyerId, rfqId, invitationId]);
            return result.affectedRows === 1;
        },
        sendRfq(buyerId, rfqId, version, supplierIds) {
            return writeDraft(buyerId, rfqId, async (rfq, connection) => {
                if (rfq.lock_version !== version) return 'stale';
                if (!rfq.jobsite_id || !rfq.requested_delivery_start || !rfq.requested_delivery_end) {
                    return { error: 'Choose a jobsite and enter both ends of the delivery window before sending.' };
                }
                const items = await rows(`SELECT line_no, material_name, specification_text, requested_quantity, unit_id
                    FROM rfq_item WHERE rfq_id = ? ORDER BY line_no`, [rfqId], connection);
                if (!items.length) return { error: 'Add at least one material before sending.' };
                const incomplete = items.find(item => !item.material_name.trim() || !item.specification_text?.trim() ||
                    !item.requested_quantity || Number(item.requested_quantity) <= 0 || !item.unit_id);
                if (incomplete) return { error: `Complete the specification, quantity, and unit on material line ${incomplete.line_no}.` };

                const placeholders = supplierIds.map(() => '?').join(', ');
                const suppliers = await rows(`SELECT company_id FROM supplier WHERE company_id IN (${placeholders})`, supplierIds, connection);
                if (suppliers.length !== supplierIds.length) return { error: 'Choose suppliers from the available list.' };
                for (const companyId of supplierIds) {
                    await rows(`INSERT INTO invitation (rfq_id, supplier_company_id, sent_by_user_id, first_sent_at, expires_at)
                        VALUES (?, ?, ?, UTC_TIMESTAMP(), DATE_ADD(UTC_TIMESTAMP(), INTERVAL 7 DAY))`,
                    [rfqId, companyId, buyerId], connection);
                }
                await rows("UPDATE rfq SET status = 'SENT', lock_version = lock_version + 1 WHERE rfq_id = ?", [rfqId], connection);
                return 'saved';
            });
        },
        async addRfq(buyerId, fields) {
            const number = `RFQ-${randomBytes(8).toString('hex').toUpperCase()}`;
            return inTransaction(pool, async connection => {
                const site = await allowedSite(connection, buyerId, fields[0]);
                if (!site) return null;
                const result = await rows(`INSERT INTO rfq (rfq_number, created_by_user_id, jobsite_id,
                    delivery_address_text, requested_delivery_start, requested_delivery_end) VALUES (?, ?, ?, ?, ?, ?)`,
                [number, buyerId, ...fields], connection);
                if (site.organization_id) await rows('INSERT INTO rfq_organization VALUES (?, ?)', [result.insertId, site.organization_id], connection);
                return result.insertId;
            });
        },
        updateRfq(buyerId, rfqId, version, fields) {
            return writeDraft(buyerId, rfqId, async (rfq, connection) => {
                if (rfq.lock_version !== version) return 'stale';
                const site = await allowedSite(connection, buyerId, fields[0]);
                const [owner] = await rows('SELECT organization_id FROM rfq_organization WHERE rfq_id = ?', [rfqId], connection);
                if (!site || (owner && owner.organization_id !== site.organization_id)) return 'organization';
                await rows(`UPDATE rfq SET jobsite_id = ?, delivery_address_text = ?, requested_delivery_start = ?,
                    requested_delivery_end = ?, lock_version = lock_version + 1 WHERE rfq_id = ?`,
                [...fields, rfqId], connection);
                if (!owner && site.organization_id) await rows('INSERT INTO rfq_organization VALUES (?, ?)', [rfqId, site.organization_id], connection);
                return 'saved';
            });
        },
        deleteRfq(buyerId, rfqId, version) {
            return writeDraft(buyerId, rfqId, async (rfq, connection) => {
                if (rfq.lock_version !== version) return 'stale';
                await rows('DELETE FROM rfq WHERE rfq_id = ?', [rfqId], connection);
                return 'saved';
            });
        },
        listItems(rfqId) {
            return rows(`SELECT i.*, u.unit_code FROM rfq_item AS i
                LEFT JOIN unit AS u ON u.unit_id = i.unit_id WHERE i.rfq_id = ? ORDER BY i.line_no`, [rfqId]);
        },
        addItem(buyerId, rfqId, fields) {
            return writeDraft(buyerId, rfqId, async (_rfq, connection) => {
                const [next] = await rows('SELECT COALESCE(MAX(line_no), 0) + 1 AS line_no FROM rfq_item WHERE rfq_id = ?',
                    [rfqId], connection);
                await rows(`INSERT INTO rfq_item (rfq_id, line_no, material_name, specification_text, requested_quantity, unit_id)
                    VALUES (?, ?, ?, ?, ?, ?)`, [rfqId, next.line_no, ...fields], connection);
                return 'saved';
            });
        },
        updateItem(buyerId, rfqId, itemId, version, fields) {
            return writeDraft(buyerId, rfqId, async (_rfq, connection) => {
                const result = await rows(`UPDATE rfq_item SET material_name = ?, specification_text = ?, requested_quantity = ?,
                    unit_id = ?, lock_version = lock_version + 1 WHERE rfq_id = ? AND rfq_item_id = ? AND lock_version = ?`,
                [...fields, rfqId, itemId, version], connection);
                return result.affectedRows ? 'saved' : 'stale';
            });
        },
        deleteItem(buyerId, rfqId, itemId, version) {
            return writeDraft(buyerId, rfqId, async (_rfq, connection) => {
                const result = await rows('DELETE FROM rfq_item WHERE rfq_id = ? AND rfq_item_id = ? AND lock_version = ?',
                    [rfqId, itemId, version], connection);
                return result.affectedRows ? 'saved' : 'stale';
            });
        },
    };
}

module.exports = { createRfqStore, buyerScope };
