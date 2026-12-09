const { randomBytes } = require('node:crypto');
const { buyerScope } = require('./rfq-store');
const { hasOrderCapability } = require('./organization-store');

const scopedOrder = `(${buyerScope} OR EXISTS (
    SELECT 1 FROM jobsite_role AS g JOIN organization_jobsite AS j ON j.jobsite_id = g.jobsite_id
    JOIN rfq_organization AS o ON o.rfq_id = r.rfq_id AND o.organization_id = j.organization_id
    JOIN organization_member AS m ON m.organization_id = j.organization_id AND m.user_id = g.user_id
    WHERE g.jobsite_id = po.jobsite_id AND g.user_id = ? AND (g.capability = 'APPROVER' OR (
        g.capability = 'RECEIVER' AND EXISTS (SELECT 1 FROM po_issue AS i JOIN po_revision AS pr ON pr.po_revision_id = i.po_revision_id
            WHERE pr.po_id = po.po_id AND i.response_decision = 'ACCEPTED')))
))`;

const currentRevision = `JOIN po_revision AS revision ON revision.po_id = po.po_id AND revision.revision_no = (
    SELECT MAX(pr.revision_no) FROM po_revision AS pr WHERE pr.po_id = po.po_id
)`;

function createPurchaseOrderStore(pool, rfqs, quotes) {
    async function prepareDraft(buyerId, rfqId, expectedVersion, revisionReason) {
        const connection = await pool.getConnection();
        async function execute(sql, params) {
            const [result] = await connection.execute(sql, params);
            return result;
        }

        async function createFromSelection() {
            const rfq = await rfqs.getRfq(buyerId, rfqId, connection, true);
            if (!rfq) return { status: 'missing' };
            const [existing] = await execute('SELECT * FROM purchase_order WHERE rfq_id = ? FOR UPDATE', [rfqId]);
            if (existing && !revisionReason) return { status: 'ready', id: existing.po_id };
            if (revisionReason && (!existing || !await hasOrderCapability(connection, buyerId, existing.po_id, 'PURCHASER'))) return { status: 'forbidden' };
            if (existing?.status === 'ISSUED') return { status: 'response-pending' };
            if (existing && (await execute('SELECT po_id FROM po_outcome WHERE po_id = ?', [existing.po_id])).length) return { status: 'closed' };
            const [selection] = await execute('SELECT quote_version_id, selection_reason FROM rfq_selection WHERE rfq_id = ?', [rfqId]);
            if (rfq.status !== 'SENT' || !selection) return { status: 'selection-required' };
            if (selection.quote_version_id !== expectedVersion) return { status: 'selection-changed' };
            const [prior] = existing ? await execute('SELECT * FROM po_revision WHERE po_id = ? ORDER BY revision_no DESC LIMIT 1', [existing.po_id]) : [];
            if (prior?.quote_version_id === expectedVersion) return { status: 'same-version' };

            // Use the same RFQ-then-invitation lock order as quote selection. Quote submissions lock the invitation.
            await execute(`SELECT i.invitation_id FROM invitation AS i JOIN quote_version AS q ON q.invitation_id = i.invitation_id
                WHERE i.rfq_id = ? AND q.quote_version_id = ? FOR UPDATE OF i`, [rfqId, expectedVersion]);
            const quote = await quotes.getForBuyer(rfqId, expectedVersion, connection);
            if (!quote?.is_latest) return { status: 'selection-changed' };
            if (!quote.selectable || !quote.items.length) return { status: 'unavailable' };
            if (existing && quote.supplier_company_id !== existing.supplier_company_id) return { status: 'different-supplier' };

            const number = `PO-${randomBytes(8).toString('hex').toUpperCase()}`;
            const orderId = existing?.po_id || (await execute(`INSERT INTO purchase_order (po_number, rfq_id, supplier_company_id, jobsite_id, created_by_user_id, created_at)
                VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())`, [number, rfqId, quote.supplier_company_id, rfq.jobsite_id, buyerId])).insertId;
            const revision = await execute(`INSERT INTO po_revision (po_id, revision_no, quote_version_id, supplier_name, site_name,
                delivery_address_text, requested_delivery_start, requested_delivery_end, promised_delivery_start, promised_delivery_end,
                valid_through, currency_code, tax_basis_text, selection_reason, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
            [orderId, (prior?.revision_no || 0) + 1, expectedVersion, quote.supplier_name, rfq.site_name, rfq.delivery_address_text, rfq.requested_delivery_start,
                rfq.requested_delivery_end, quote.promised_delivery_start, quote.promised_delivery_end, quote.valid_through,
                quote.currency_code, quote.tax_basis_text, selection.selection_reason]);
            const revisionId = revision.insertId;
            for (const item of quote.items) {
                const [stable] = existing ? await execute('SELECT po_line_id FROM po_line WHERE po_id = ? AND rfq_item_id = ?', [orderId, item.rfq_item_id]) : [];
                const lineId = stable?.po_line_id || (await execute('INSERT INTO po_line (po_id, rfq_item_id, line_no) VALUES (?, ?, ?)',
                    [orderId, item.rfq_item_id, item.line_no])).insertId;
                await execute(`INSERT INTO po_revision_line (po_revision_id, po_line_id, quote_line_id, material_name,
                    offered_specification, quantity, unit_id, unit_code, unit_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [revisionId, lineId, item.quote_line_id, item.material_name, item.offered_specification, item.quoted_quantity,
                    item.unit_id, item.unit_code, item.unit_price]);
                if (Number(item.discount)) await execute('INSERT INTO po_line_discount VALUES (?, ?, ?)', [revisionId, lineId, item.discount]);
            }
            await execute(`INSERT INTO po_revision_charge (po_revision_id, charge_type, amount)
                VALUES (?, 'FREIGHT', ?), (?, 'TAX', ?)`, [revisionId, quote.freight, revisionId, quote.tax]);
            await execute('INSERT INTO po_commercial_terms VALUES (?, ?, ?, ?)',
                [revisionId, quote.other_charge, quote.other_charge_label, quote.commercial_terms]);
            if (prior) {
                await execute('INSERT INTO po_revision_change VALUES (?, ?, ?, ?)', [revisionId, prior.po_revision_id, buyerId, revisionReason]);
                await execute("UPDATE purchase_order SET status = 'DRAFT' WHERE po_id = ?", [orderId]);
            }
            return { status: 'ready', id: orderId };
        }

        try {
            // Read the quote after acquiring the invitation lock so a newly submitted version is visible.
            await connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
            await connection.beginTransaction();
            const result = await createFromSelection();
            await connection.commit();
            return result;
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    }

    async function findForRfq(buyerId, rfqId) {
        const [[order]] = await pool.execute(`SELECT po.po_id, po.po_number FROM purchase_order AS po
            JOIN rfq AS r ON r.rfq_id = po.rfq_id WHERE ${buyerScope} AND r.rfq_id = ?`, [buyerId, rfqId]);
        return order;
    }

    async function list(buyerId) {
        const [orders] = await pool.execute(`SELECT po.po_id, po.po_number, po.status, r.rfq_number,
                revision.revision_no, revision.supplier_name, revision.site_name
            FROM purchase_order AS po JOIN rfq AS r ON r.rfq_id = po.rfq_id ${currentRevision}
            WHERE ${scopedOrder} ORDER BY po.po_id DESC`, [buyerId, buyerId]);
        return orders;
    }

    async function get(buyerId, orderId) {
        const [[order]] = await pool.execute(`SELECT po.po_id, po.po_number, po.status, po.rfq_id, po.jobsite_id, r.rfq_number, revision.*,
                source.version_no AS quote_version_no
            FROM purchase_order AS po JOIN rfq AS r ON r.rfq_id = po.rfq_id ${currentRevision}
            JOIN quote_version AS source ON source.quote_version_id = revision.quote_version_id
            WHERE ${scopedOrder} AND po.po_id = ?`, [buyerId, buyerId, orderId]);
        return loadItems(order);
    }

    async function getAcknowledged(orderId, revisionId) {
        const [[order]] = await pool.execute(`SELECT po.po_id, po.po_number, po.rfq_id, po.jobsite_id, r.rfq_number, revision.*,
                q.version_no AS quote_version_no, i.response_decision AS status
            FROM purchase_order AS po JOIN rfq AS r ON r.rfq_id = po.rfq_id
            JOIN po_revision AS revision ON revision.po_id = po.po_id
            JOIN quote_version AS q ON q.quote_version_id = revision.quote_version_id
            JOIN po_issue AS i ON i.po_revision_id = revision.po_revision_id AND i.response_decision = 'ACCEPTED'
            WHERE po.po_id = ? AND revision.po_revision_id = ?`, [orderId, revisionId]);
        return loadItems(order);
    }

    async function loadItems(order) {
        if (!order) return null;
        const [lines] = await pool.execute(`SELECT stable.line_no, item.material_name, item.offered_specification, item.quantity,
                item.unit_code, item.unit_price, item.discount, item.line_total, request.requested_quantity
            FROM priced_po_line AS item JOIN po_line AS stable ON stable.po_line_id = item.po_line_id
            JOIN rfq_item AS request ON request.rfq_item_id = stable.rfq_item_id
            WHERE item.po_revision_id = ? ORDER BY stable.line_no`, [order.po_revision_id]);
        const [[totals]] = await pool.execute('SELECT * FROM po_cost WHERE po_revision_id = ?', [order.po_revision_id]);
        return { ...order, ...totals, lines };
    }

    async function listIssued(companyId) {
        const [rows] = await pool.execute(`SELECT po.po_id, po.po_number, r.rfq_number, rev.revision_no, rev.site_name, rev.supplier_name,
                COALESCE(i.response_decision, 'ISSUED') AS status FROM po_issue AS i
            JOIN po_revision AS rev ON rev.po_revision_id = i.po_revision_id JOIN purchase_order AS po ON po.po_id = rev.po_id
            JOIN rfq AS r ON r.rfq_id = po.rfq_id WHERE po.supplier_company_id = ? AND rev.revision_no = (
                SELECT MAX(p.revision_no) FROM po_revision AS p JOIN po_issue AS issued ON issued.po_revision_id = p.po_revision_id WHERE p.po_id = po.po_id
            ) ORDER BY i.issued_at DESC`, [companyId]);
        return rows;
    }

    async function getIssued(companyId, orderId) {
        const [[order]] = await pool.execute(`SELECT po.po_id, po.po_number, po.rfq_id, po.jobsite_id, r.rfq_number, revision.*,
                q.version_no AS quote_version_no, i.po_issue_id,
                COALESCE(i.response_decision, 'ISSUED') AS status, i.issued_at, i.responded_at, i.response_reason, l.is_demo
            FROM purchase_order AS po JOIN rfq AS r ON r.rfq_id = po.rfq_id
            JOIN po_revision AS revision ON revision.po_id = po.po_id
            JOIN quote_version AS q ON q.quote_version_id = revision.quote_version_id
            JOIN po_issue AS i ON i.po_revision_id = revision.po_revision_id
            JOIN provider_order_limit AS l ON l.provider_limit_id = i.provider_limit_id
            WHERE po.supplier_company_id = ? AND po.po_id = ? ORDER BY revision.revision_no DESC LIMIT 1`, [companyId, orderId]);
        return loadItems(order);
    }

    return { prepareDraft, findForRfq, list, get, listIssued, getIssued, getAcknowledged };
}

module.exports = { createPurchaseOrderStore };
