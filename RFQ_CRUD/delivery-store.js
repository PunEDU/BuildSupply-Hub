const { inTransaction } = require('./db');
const { hasOrderCapability } = require('./organization-store');
const { scaled } = require('./decimal');
const { lineAmounts, orderPricing } = require('./payment-allocation');

const activeReceipt = 'NOT EXISTS (SELECT 1 FROM receipt_portion AS later WHERE later.corrects_receipt_id = p.receipt_portion_id)';
const returnedForReceipt = `COALESCE((SELECT SUM(r.quantity) FROM paid_return AS r
    JOIN checkout_attempt AS a ON a.checkout_id = r.checkout_id JOIN inspection_decision AS i ON i.inspection_id = a.inspection_id
    WHERE i.receipt_portion_id = p.receipt_portion_id AND r.status = 'CONFIRMED'), 0)`;

async function protectsReceivedGoods(connection, orderId, candidateId, effectiveId) {
    if (!effectiveId) return true;
    const [received] = await connection.execute(`
        SELECT p.po_line_id, SUM(p.quantity - COALESCE((SELECT SUM(d.rejected) FROM inspection_decision AS d
            WHERE d.receipt_portion_id = p.receipt_portion_id), 0) - ${returnedForReceipt}) AS in_custody
        FROM receipt_portion AS p JOIN po_line AS stable ON stable.po_line_id = p.po_line_id
        WHERE stable.po_id = ? AND ${activeReceipt} GROUP BY p.po_line_id HAVING in_custody > 0`, [orderId]);
    if (!received.length) return true;

    const previous = await orderPricing(connection, effectiveId);
    const candidate = await orderPricing(connection, candidateId);
    return received.every(receipt => {
        const lineId = receipt.po_line_id;
        const before = previous.lines.find(line => line.po_line_id === lineId);
        const after = candidate.lines.find(line => line.po_line_id === lineId);
        if (!before || !after || before.unit_id !== after.unit_id || before.unit_price !== after.unit_price ||
            before.offered_specification !== after.offered_specification) return false;
        const previousQuantity = scaled(before.quantity);
        const candidateQuantity = scaled(after.quantity);
        if (candidateQuantity < scaled(receipt.in_custody) ||
            scaled(before.discount) * candidateQuantity !== scaled(after.discount) * previousQuantity) return false;

        // Compare exact ratios so a future partial checkout rounds like the prior commitment for each charge.
        const oldAmounts = lineAmounts(previous.lines, previous.charges, lineId);
        const newAmounts = lineAmounts(candidate.lines, candidate.charges, lineId);
        return oldAmounts.every((amount, index) => amount * candidateQuantity === newAmounts[index] * previousQuantity);
    });
}

function createDeliveryStore(pool, commitments) {
    async function deliveryLines(orderId, revisionId, connection = pool) {
        const [lines] = await connection.execute(`WITH receipt_totals AS (
                SELECT p.po_line_id, SUM(p.quantity) AS arrived,
                    SUM(COALESCE((SELECT SUM(d.accepted) FROM inspection_decision AS d WHERE d.receipt_portion_id = p.receipt_portion_id),0)) AS accepted,
                    SUM(COALESCE((SELECT SUM(d.rejected) FROM inspection_decision AS d WHERE d.receipt_portion_id = p.receipt_portion_id),0)) AS rejected,
                    SUM(${returnedForReceipt}) AS returned
                FROM receipt_portion AS p JOIN po_line AS stable ON stable.po_line_id = p.po_line_id
                WHERE stable.po_id = ? AND ${activeReceipt} GROUP BY p.po_line_id
            ) SELECT l.po_line_id, l.material_name, l.quantity, l.unit_code, stable.line_no, COALESCE(t.arrived,0) AS arrived,
                l.quantity - COALESCE(t.arrived-t.rejected-t.returned,0) AS outstanding, COALESCE(t.accepted,0) AS accepted,
                COALESCE(t.rejected,0) AS rejected, COALESCE(t.arrived-t.accepted-t.rejected,0) AS pending,
                COALESCE(t.returned,0) AS returned, COALESCE(t.accepted-t.returned,0) AS retained
            FROM po_revision_line AS l JOIN po_line AS stable ON stable.po_line_id = l.po_line_id
            LEFT JOIN receipt_totals AS t ON t.po_line_id = l.po_line_id
            WHERE l.po_revision_id = ? ORDER BY stable.line_no`, [orderId, revisionId]);
        return lines;
    }

    async function snapshot(orderId, issue, supplierOnly = false) {
        if (!issue) return { shipments: [], lines: [], receipts: [], inspections: [], outcome: null };
        const [[shipments], lines, [receipts], [inspections], [[outcome]]] = await Promise.all([
            pool.execute(`SELECT d.*, v.revision_no, u.display_name FROM shipment_declaration AS d
                JOIN po_issue AS i ON i.po_issue_id = d.po_issue_id JOIN po_revision AS v ON v.po_revision_id = i.po_revision_id
                JOIN app_user AS u ON u.user_id = d.declared_by_user_id WHERE v.po_id = ? ORDER BY d.recorded_at DESC, d.shipment_declaration_id DESC`, [orderId]),
            supplierOnly ? [] : deliveryLines(orderId, issue.po_revision_id),
            supplierOnly ? [[]] : pool.execute(`SELECT p.*, stable.line_no, source.material_name, source.unit_code,
                    u.display_name, ${activeReceipt} AS is_current,
                    COALESCE(SUM(d.accepted),0) AS accepted, COALESCE(SUM(d.rejected),0) AS rejected,
                    p.quantity - COALESCE(SUM(d.accepted),0) - COALESCE(SUM(d.rejected),0) AS pending,
                    ${returnedForReceipt} AS returned,
                    COUNT(d.inspection_id) AS decisions
                FROM receipt_portion AS p JOIN po_line AS stable ON stable.po_line_id = p.po_line_id
                JOIN po_issue AS issued ON issued.po_issue_id = p.po_issue_id
                JOIN po_revision_line AS source ON source.po_revision_id = issued.po_revision_id AND source.po_line_id = stable.po_line_id
                JOIN app_user AS u ON u.user_id = p.received_by_user_id
                LEFT JOIN inspection_decision AS d ON d.receipt_portion_id = p.receipt_portion_id
                WHERE stable.po_id = ? GROUP BY p.receipt_portion_id, stable.line_no, source.material_name, source.unit_code, u.display_name
                ORDER BY p.receipt_portion_id DESC`, [orderId]),
            supplierOnly ? [[]] : pool.execute(`SELECT d.*, u.display_name FROM inspection_decision AS d
                JOIN receipt_portion AS p ON p.receipt_portion_id = d.receipt_portion_id
                JOIN po_line AS stable ON stable.po_line_id = p.po_line_id JOIN app_user AS u ON u.user_id = d.inspected_by_user_id
                WHERE stable.po_id = ? ORDER BY d.inspection_id DESC`, [orderId]),
            pool.execute('SELECT * FROM po_outcome WHERE po_id = ?', [orderId]),
        ]);
        return { shipments, lines, receipts: receipts.map(receipt => ({ ...receipt, arrivalInput: receipt.arrived_at.replace(' ', 'T').slice(0,16),
            canInspect: receipt.is_current && Number(receipt.pending) > 0, canCorrect: receipt.is_current && Number(receipt.decisions) === 0 })), inspections, outcome };
    }

    function write(user, orderId, role, expectedIssueId, work) {
        return inTransaction(pool, async connection => {
            const [[order]] = await connection.execute('SELECT * FROM purchase_order WHERE po_id = ? FOR UPDATE', [orderId]);
            if (!order) return 'missing';
            if (role === 'SUPPLIER' ? user.supplier_company_id !== order.supplier_company_id
                : !await hasOrderCapability(connection, user.user_id, orderId, role)) return 'forbidden';
            const issue = await commitments.effectiveIssue(orderId, connection);
            if (!issue) return 'inactive';
            if (issue.po_issue_id !== expectedIssueId) return 'stale';
            const [[outcome]] = await connection.execute('SELECT po_id FROM po_outcome WHERE po_id = ?', [orderId]);
            if (outcome) return 'closed';
            return work(connection, issue, order);
        });
    }

    return {
        snapshot,
        declare(user, orderId, fields) {
            return write(user, orderId, 'SUPPLIER', fields.issueId, async (connection, issue) => {
                await connection.execute(`INSERT INTO shipment_declaration (po_issue_id, declared_by_user_id, declaration_type, occurred_at, statement_text, request_key)
                    VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE request_key = request_key`,
                    [issue.po_issue_id, user.user_id, fields.kind, fields.occurred_at, fields.note, fields.key]);
                return 'saved';
            });
        },
        receive(user, orderId, fields) {
            return write(user, orderId, 'RECEIVER', fields.issueId, async (connection, issue) => {
                const [[existing]] = await connection.execute(`SELECT 1 FROM receipt_portion AS p JOIN po_line AS stable ON stable.po_line_id = p.po_line_id
                    WHERE stable.po_id = ? AND p.request_key = ?`, [orderId, fields.key]);
                if (existing) return 'saved';
                if (fields.corrects) {
                    const [[prior]] = await connection.execute(`SELECT 1 FROM receipt_portion AS p WHERE p.receipt_portion_id = ?
                        AND p.po_line_id = ? AND ${activeReceipt} AND NOT EXISTS (
                            SELECT 1 FROM inspection_decision AS d WHERE d.receipt_portion_id = p.receipt_portion_id
                        )`, [fields.corrects, fields.lineId]);
                    if (!prior) return 'correction';
                }
                const [[allowed]] = await connection.execute(`SELECT 1 FROM po_revision_line AS line
                    WHERE line.po_revision_id = ? AND line.po_line_id = ? AND line.quantity >= CAST(? AS DECIMAL(14,4)) + COALESCE((
                        SELECT SUM(p.quantity - COALESCE((SELECT SUM(d.rejected) FROM inspection_decision AS d
                            WHERE d.receipt_portion_id = p.receipt_portion_id),0) - ${returnedForReceipt}) FROM receipt_portion AS p
                        WHERE p.po_line_id = line.po_line_id AND ${activeReceipt}
                          AND (? IS NULL OR p.receipt_portion_id <> ?)),0)`,
                [issue.po_revision_id, fields.lineId, fields.quantity, fields.corrects, fields.corrects]);
                if (!allowed) return 'quantity';
                await connection.execute(`INSERT INTO receipt_portion (po_issue_id, po_line_id, received_by_user_id, arrived_at, quantity, note, corrects_receipt_id, request_key)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [issue.po_issue_id, fields.lineId, user.user_id, fields.occurred_at, fields.quantity,
                    fields.note || null, fields.corrects, fields.key]);
                return 'saved';
            });
        },
        inspect(user, orderId, fields) {
            return write(user, orderId, 'RECEIVER', fields.issueId, async connection => {
                const [[existing]] = await connection.execute(`SELECT 1 FROM inspection_decision AS d JOIN receipt_portion AS p ON p.receipt_portion_id = d.receipt_portion_id
                    JOIN po_line AS stable ON stable.po_line_id = p.po_line_id WHERE stable.po_id = ? AND d.request_key = ?`, [orderId, fields.key]);
                if (existing) return 'saved';
                const [[receipt]] = await connection.execute(`SELECT 1 FROM receipt_portion AS p JOIN po_line AS stable ON stable.po_line_id = p.po_line_id
                    WHERE p.receipt_portion_id = ? AND stable.po_id = ? AND ${activeReceipt} AND p.quantity >= CAST(? AS DECIMAL(14,4))
                        + CAST(? AS DECIMAL(14,4)) + COALESCE((SELECT SUM(d.accepted+d.rejected) FROM inspection_decision AS d
                            WHERE d.receipt_portion_id = p.receipt_portion_id),0)`, [fields.receiptId, orderId, fields.accepted, fields.rejected]);
                if (!receipt) return 'inspection-quantity';
                await connection.execute(`INSERT INTO inspection_decision (receipt_portion_id, inspected_by_user_id, accepted, rejected, note, request_key)
                    VALUES (?, ?, ?, ?, ?, ?)`, [fields.receiptId, user.user_id, fields.accepted, fields.rejected, fields.note || null, fields.key]);
                return 'saved';
            });
        },
        close(user, orderId, { note, short, issueId }) {
            return write(user, orderId, 'RECEIVER', issueId, async (connection, issue, order) => {
                if (order.status === 'ISSUED') return 'response-pending';
                const lines = await deliveryLines(orderId, issue.po_revision_id, connection);
                if (lines.some(line => Number(line.pending) > 0)) return 'pending-inspection';
                const complete = lines.every(line => Number(line.retained) >= Number(line.quantity));
                if (!complete && (!short || !note)) return 'short-closure';
                await connection.execute('INSERT INTO po_outcome (po_id, confirmed_by_user_id, closure_kind, note) VALUES (?, ?, ?, ?)',
                    [orderId, user.user_id, complete ? 'COMPLETE' : 'CLOSED_SHORT', note || null]);
                return 'saved';
            });
        },
    };
}

module.exports = { createDeliveryStore, activeReceipt, protectsReceivedGoods };
