const { randomBytes } = require('node:crypto');
const { buyerScope } = require('./rfq-store');

const currentRevision = `JOIN po_revision AS revision ON revision.po_id = po.po_id AND revision.revision_no = (
    SELECT MAX(pr.revision_no) FROM po_revision AS pr WHERE pr.po_id = po.po_id
)`;

function createPurchaseOrderStore(pool, rfqs, quotes) {
    async function prepareDraft(buyerId, rfqId, expectedVersion) {
        const connection = await pool.getConnection();
        async function execute(sql, params) {
            const [result] = await connection.execute(sql, params);
            return result;
        }

        async function createFromSelection() {
            const rfq = await rfqs.getRfq(buyerId, rfqId, connection, true);
            if (!rfq) return { status: 'missing' };
            const [existing] = await execute('SELECT po_id FROM purchase_order WHERE rfq_id = ?', [rfqId]);
            if (existing) return { status: 'ready', id: existing.po_id };
            const [selection] = await execute('SELECT quote_version_id, selection_reason FROM rfq_selection WHERE rfq_id = ?', [rfqId]);
            if (rfq.status !== 'SENT' || !selection) return { status: 'selection-required' };
            if (selection.quote_version_id !== expectedVersion) return { status: 'selection-changed' };

            // Use the same RFQ-then-invitation lock order as quote selection. Quote submissions lock the invitation.
            await execute(`SELECT i.invitation_id FROM invitation AS i JOIN quote_version AS q ON q.invitation_id = i.invitation_id
                WHERE i.rfq_id = ? AND q.quote_version_id = ? FOR UPDATE OF i`, [rfqId, expectedVersion]);
            const quote = await quotes.getForBuyer(rfqId, expectedVersion, connection);
            if (!quote?.is_latest) return { status: 'selection-changed' };
            if (!quote.selectable || !quote.items.length) return { status: 'unavailable' };

            const number = `PO-${randomBytes(8).toString('hex').toUpperCase()}`;
            const order = await execute(`INSERT INTO purchase_order (po_number, rfq_id, supplier_company_id, jobsite_id, created_by_user_id, created_at)
                VALUES (?, ?, ?, ?, ?, UTC_TIMESTAMP())`, [number, rfqId, quote.supplier_company_id, rfq.jobsite_id, buyerId]);
            const orderId = order.insertId;
            const revision = await execute(`INSERT INTO po_revision (po_id, revision_no, quote_version_id, supplier_name, site_name,
                delivery_address_text, requested_delivery_start, requested_delivery_end, promised_delivery_start, promised_delivery_end,
                valid_through, currency_code, tax_basis_text, selection_reason, created_at)
                VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
            [orderId, expectedVersion, quote.supplier_name, rfq.site_name, rfq.delivery_address_text, rfq.requested_delivery_start,
                rfq.requested_delivery_end, quote.promised_delivery_start, quote.promised_delivery_end, quote.valid_through,
                quote.currency_code, quote.tax_basis_text, selection.selection_reason]);
            const revisionId = revision.insertId;
            for (const item of quote.items) {
                const line = await execute('INSERT INTO po_line (po_id, rfq_item_id, line_no) VALUES (?, ?, ?)',
                    [orderId, item.rfq_item_id, item.line_no]);
                await execute(`INSERT INTO po_revision_line (po_revision_id, po_line_id, quote_line_id, material_name,
                    offered_specification, quantity, unit_id, unit_code, unit_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [revisionId, line.insertId, item.quote_line_id, item.material_name, item.offered_specification, item.quoted_quantity,
                    item.unit_id, item.unit_code, item.unit_price]);
            }
            await execute(`INSERT INTO po_revision_charge (po_revision_id, charge_type, amount)
                VALUES (?, 'FREIGHT', ?), (?, 'TAX', ?)`, [revisionId, quote.freight, revisionId, quote.tax]);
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
            WHERE ${buyerScope} ORDER BY po.po_id DESC`, [buyerId]);
        return orders;
    }

    async function get(buyerId, orderId) {
        const [[order]] = await pool.execute(`SELECT po.po_id, po.po_number, po.status, po.rfq_id, r.rfq_number, revision.*,
                source.version_no AS quote_version_no, freight.amount AS freight, tax.amount AS tax
            FROM purchase_order AS po JOIN rfq AS r ON r.rfq_id = po.rfq_id ${currentRevision}
            JOIN quote_version AS source ON source.quote_version_id = revision.quote_version_id
            JOIN po_revision_charge AS freight ON freight.po_revision_id = revision.po_revision_id AND freight.charge_type = 'FREIGHT'
            JOIN po_revision_charge AS tax ON tax.po_revision_id = revision.po_revision_id AND tax.charge_type = 'TAX'
            WHERE ${buyerScope} AND po.po_id = ?`, [buyerId, orderId]);
        if (!order) return null;
        const [lines] = await pool.execute(`SELECT stable.line_no, item.material_name, item.offered_specification, item.quantity,
                item.unit_code, item.unit_price, item.quantity * item.unit_price AS line_total
            FROM po_revision_line AS item JOIN po_line AS stable ON stable.po_line_id = item.po_line_id
            WHERE item.po_revision_id = ? ORDER BY stable.line_no`, [order.po_revision_id]);
        const [[totals]] = await pool.execute(`SELECT SUM(quantity * unit_price) AS materials_subtotal,
                ROUND(SUM(quantity * unit_price) + (SELECT SUM(amount) FROM po_revision_charge WHERE po_revision_id = ?), 2) AS delivered_total
            FROM po_revision_line WHERE po_revision_id = ?`, [order.po_revision_id, order.po_revision_id]);
        return { ...order, ...totals, lines };
    }

    return { prepareDraft, findForRfq, list, get };
}

module.exports = { createPurchaseOrderStore };
