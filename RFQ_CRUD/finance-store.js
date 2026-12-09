const { randomUUID } = require('node:crypto');
const { inTransaction } = require('./db');
const { hasOrderCapability } = require('./organization-store');
const { activeReceipt } = require('./delivery-store');
const { scaled, ratio } = require('./decimal');
const { cents, sum, lineAmounts, portionAmounts, orderPricing } = require('./payment-allocation');
const { capturePosting, expectedHubFee, refundPosting } = require('./settlement');

const gross = 'a.goods_cents + a.freight_cents + a.tax_cents + a.other_cents';
const checkoutContext = `FROM checkout_attempt AS a JOIN po_issue AS issued ON issued.po_issue_id = a.po_issue_id
    JOIN po_revision AS rev ON rev.po_revision_id = issued.po_revision_id JOIN purchase_order AS po ON po.po_id = rev.po_id
    JOIN provider_order_limit AS provider ON provider.provider_limit_id = issued.provider_limit_id
    JOIN inspection_decision AS d ON d.inspection_id = a.inspection_id JOIN receipt_portion AS p ON p.receipt_portion_id = d.receipt_portion_id`;
const noAmounts = [0n, 0n, 0n, 0n];

function createFinanceStore(pool, commitments, { demoProvider }) {
    async function checkout(id, connection = pool) {
        const [[row]] = await connection.execute(`SELECT a.*, ${gross} AS gross_cents, po.po_id, po.po_number, po.jobsite_id, po.supplier_company_id,
            rev.currency_code, provider.is_demo, provider.provider_code, provider.account_reference, provider.hub_fee_rate, p.po_line_id,
            financial.buyer_paid_cents, financial.retained_goods_cents, financial.hub_fee_cents, financial.processor_fee_cents,
            financial.supplier_payable_cents, financial.paid_out_cents, financial.payout_balance_cents, financial.paid_out_at
            ${checkoutContext} JOIN checkout_financial_position AS financial ON financial.checkout_id = a.checkout_id WHERE a.checkout_id = ?`, [id]);
        return row;
    }

    async function withCheckout(id, act) {
        return inTransaction(pool, async connection => {
            const [[locked]] = await connection.execute(`SELECT po.po_id ${checkoutContext} WHERE a.checkout_id = ? FOR UPDATE OF po`, [id]);
            if (!locked) return { code: 'missing' };
            const row = await checkout(id, connection);
            return act(connection, row);
        });
    }

    function isDemo(row) {
        return demoProvider && Boolean(row.is_demo);
    }

    async function startCheckout(userId, orderId, fields) {
        return inTransaction(pool, async connection => {
            const [[po]] = await connection.execute('SELECT jobsite_id FROM purchase_order WHERE po_id = ? FOR UPDATE', [orderId]);
            if (!po) return { code: 'missing' };
            if (!await hasOrderCapability(connection, userId, orderId, 'PURCHASER')) return { code: 'forbidden' };
            const issue = await commitments.effectiveIssue(orderId, connection);
            if (!issue || issue.po_issue_id !== fields.issueId) return { code: 'stale' };
            if (!isDemo(issue)) return { code: 'provider-unavailable' };
            const [[repeat]] = await connection.execute(`SELECT a.checkout_id, a.purchaser_user_id, a.inspection_id, a.quantity ${checkoutContext}
                WHERE a.request_key = ? AND po.po_id = ?`, [fields.key, orderId]);
            if (repeat) return repeat.purchaser_user_id === userId && repeat.inspection_id === fields.inspectionId && scaled(repeat.quantity) === scaled(fields.quantity)
                ? { code: 'saved', id: repeat.checkout_id } : { code: 'stale' };
            const [[inspection]] = await connection.execute(`SELECT d.accepted, p.po_line_id,
                COALESCE((SELECT SUM(a.quantity) FROM checkout_attempt AS a WHERE a.inspection_id = d.inspection_id AND a.status <> 'FAILED'), 0) AS used
                FROM inspection_decision AS d JOIN receipt_portion AS p ON p.receipt_portion_id = d.receipt_portion_id
                JOIN po_line AS stable ON stable.po_line_id = p.po_line_id
                WHERE d.inspection_id = ? AND stable.po_id = ? AND d.accepted > 0 AND ${activeReceipt}`, [fields.inspectionId, orderId]);
            const quantity = scaled(fields.quantity);
            if (!inspection || quantity > scaled(inspection.accepted) - scaled(inspection.used)) return { code: 'payment-quantity' };
            const [[pending]] = await connection.execute(`SELECT a.checkout_id ${checkoutContext}
                WHERE p.po_line_id = ? AND a.status = 'PENDING' LIMIT 1`, [inspection.po_line_id]);
            if (pending) return { code: 'payment-pending' };
            const [[retained]] = await connection.execute(`SELECT COALESCE(SUM(delta),0) AS quantity, COALESCE(SUM(goods),0) AS goods_cents,
                COALESCE(SUM(freight),0) AS freight_cents, COALESCE(SUM(tax),0) AS tax_cents, COALESCE(SUM(other),0) AS other_cents FROM (
                    SELECT a.quantity AS delta, a.goods_cents AS goods, a.freight_cents AS freight, a.tax_cents AS tax, a.other_cents AS other
                    ${checkoutContext} WHERE p.po_line_id = ? AND a.status = 'CONFIRMED'
                    UNION ALL SELECT -returned.quantity, -returned.goods_cents, -returned.freight_cents, -returned.tax_cents, -returned.other_cents
                    ${checkoutContext} JOIN paid_return AS returned ON returned.checkout_id = a.checkout_id
                    WHERE p.po_line_id = ? AND returned.status = 'CONFIRMED'
                ) AS effects`, [inspection.po_line_id, inspection.po_line_id]);
            const { lines: basket, charges: cost } = await orderPricing(connection, issue.po_revision_id);
            const line = basket.find(row => row.po_line_id === inspection.po_line_id);
            const position = scaled(retained.quantity) + quantity;
            if (!line || position > scaled(line.quantity)) return { code: 'payment-quantity' };
            const amounts = portionAmounts(lineAmounts(basket, cost, line.po_line_id), scaled(line.quantity), position, cents(retained));
            if (!sum(amounts)) return { code: 'payment-zero' };
            const [[{ occupied }]] = await connection.execute(`SELECT COALESCE(SUM(${gross}),0) - COALESCE(SUM(refunded.total),0) AS occupied
                ${checkoutContext} LEFT JOIN (SELECT checkout_id, SUM(goods_cents + freight_cents + tax_cents + other_cents) AS total
                    FROM paid_return WHERE status = 'CONFIRMED' GROUP BY checkout_id) AS refunded ON refunded.checkout_id = a.checkout_id
                WHERE po.po_id = ? AND a.status <> 'FAILED'`, [orderId]);
            if (BigInt(occupied) + sum(amounts) > scaled(cost.delivered_total, 2)) return { code: 'payment-quantity' };
            const [result] = await connection.execute(`INSERT INTO checkout_attempt (po_issue_id, inspection_id, purchaser_user_id, request_key,
                provider_reference, quantity, goods_cents, freight_cents, tax_cents, other_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [issue.po_issue_id, fields.inspectionId, userId, fields.key, randomUUID(), fields.quantity, ...amounts.map(String)]);
            return { code: 'saved', id: result.insertId };
        });
    }

    function requestReturn(userId, orderId, checkoutId, fields) {
        return withCheckout(checkoutId, async (connection, row) => {
            if (row.po_id !== orderId) return { code: 'missing' };
            if (!await hasOrderCapability(connection, userId, row.po_id, 'PURCHASER')) return { code: 'forbidden' };
            if (!isDemo(row)) return { code: 'provider-unavailable' };
            const [[repeat]] = await connection.execute('SELECT quantity, reason_text FROM paid_return WHERE checkout_id = ? AND request_key = ?', [checkoutId, fields.key]);
            if (repeat) return { code: scaled(repeat.quantity) === scaled(fields.quantity) && repeat.reason_text === fields.reason ? 'saved' : 'stale' };
            if (row.status !== 'CONFIRMED') return { code: 'refund-quantity' };
            const [[prior]] = await connection.execute(`SELECT COALESCE(SUM(quantity),0) AS quantity, COALESCE(SUM(goods_cents),0) AS goods_cents,
                COALESCE(SUM(freight_cents),0) AS freight_cents, COALESCE(SUM(tax_cents),0) AS tax_cents, COALESCE(SUM(other_cents),0) AS other_cents,
                COALESCE(SUM(hub_fee_cents),0) AS hub_fee_cents, COALESCE(SUM(status = 'PENDING'),0) AS pending
                FROM paid_return WHERE checkout_id = ? AND status <> 'FAILED'`, [checkoutId]);
            if (Number(prior.pending)) return { code: 'refund-pending' };
            const position = scaled(prior.quantity) + scaled(fields.quantity);
            if (position > scaled(row.quantity)) return { code: 'refund-quantity' };
            const amounts = portionAmounts(cents(row), scaled(row.quantity), position, cents(prior));
            if (!sum(amounts)) return { code: 'refund-zero' };
            const originalGoods = BigInt(row.goods_cents);
            const alreadyReversed = BigInt(prior.hub_fee_cents);
            const originalFee = BigInt(row.hub_fee_cents) + alreadyReversed;
            const fee = originalGoods ? ratio(originalFee, BigInt(prior.goods_cents) + amounts[0], originalGoods) - alreadyReversed : 0n;
            await connection.execute(`INSERT INTO paid_return (checkout_id, recorded_by_user_id, request_key, provider_reference,
                quantity, reason_text, goods_cents, freight_cents, tax_cents, other_cents, hub_fee_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [checkoutId, userId, fields.key, randomUUID(), fields.quantity, fields.reason, ...amounts.map(String), String(fee)]);
            return { code: 'saved' };
        });
    }

    async function recordEvent(connection, row, reference, type, returnId = null) {
        const [inserted] = await connection.execute(`INSERT INTO finance_provider_event (checkout_id, return_id, provider_code, account_reference,
            event_reference, event_type) VALUES (?, ?, ?, ?, ?, ?)`, [row.checkout_id, returnId, row.provider_code, row.account_reference, reference, type]);
        return inserted.insertId;
    }

    async function writeLedger(connection, eventId, currency, amounts = noAmounts, fee = 0n, processing = 0n, payable = 0n, payout = 0n) {
        await connection.execute(`INSERT INTO finance_ledger (event_id, currency_code, net_goods_cents, freight_cents, tax_cents, other_cents,
            hub_fee_cents, processor_fee_cents, supplier_payable_cents, payout_cents) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [eventId, currency, ...amounts.map(String), ...[fee, processing, payable, payout].map(String)]);
    }

    async function replay(connection, row, reference, type, returnId = null) {
        const [[prior]] = await connection.execute(`SELECT checkout_id, event_type, return_id FROM finance_provider_event
            WHERE provider_code = ? AND account_reference = ? AND event_reference = ?`,
            [row.provider_code, row.account_reference, reference]);
        return prior && (prior.checkout_id === row.checkout_id && prior.event_type === type && prior.return_id === returnId ? 'saved' : 'stale');
    }

    function demoCheckout(userId, checkoutId, approved) {
        return withCheckout(checkoutId, async (connection, row) => {
            if (!await hasOrderCapability(connection, userId, row.po_id, 'PURCHASER')) return { code: 'missing' };
            if (!isDemo(row)) return { code: 'provider-unavailable' };
            const status = approved ? 'CONFIRMED' : 'FAILED';
            const reference = `demo:checkout:${row.provider_reference}:${status}`;
            const type = `PAYMENT_${status}`;
            const repeated = await replay(connection, row, reference, type);
            if (repeated) return { code: repeated, orderId: row.po_id };
            if (row.status !== 'PENDING') return { code: 'stale', orderId: row.po_id };
            let posting;
            if (approved) {
                const total = BigInt(row.gross_cents);
                const fee = expectedHubFee(row);
                // The demo assesses a separate one-percent processing fee, capped at proceeds.
                const estimated = ratio(total, 1n, 100n);
                const processing = estimated < total - fee ? estimated : total - fee;
                posting = capturePosting(row, { checkoutReference: row.provider_reference, currency: row.currency_code,
                    gross: total, hubFee: fee, processorFee: processing, supplierPayable: total - fee - processing });
                if (!posting) return { code: 'stale', orderId: row.po_id };
            }
            const eventId = await recordEvent(connection, row, reference, type);
            if (posting) await writeLedger(connection, eventId, row.currency_code, posting.amounts, posting.hubFee, posting.processorFee, posting.supplierPayable);
            await connection.execute('UPDATE checkout_attempt SET status = ?, resolved_at = UTC_TIMESTAMP() WHERE checkout_id = ?', [status, checkoutId]);
            return { code: 'saved', orderId: row.po_id };
        });
    }

    async function openDispute(connection, checkoutId) {
        const [[dispute]] = await connection.execute('SELECT dispute_id FROM payment_dispute WHERE checkout_id = ? AND resolved_event_id IS NULL', [checkoutId]);
        return dispute;
    }

    async function demoDispute(connection, row, action, key) {
        const reference = `demo:dispute:${row.provider_reference}:${key}`;
        const repeated = await replay(connection, row, reference, action);
        if (repeated) return repeated;
        const dispute = await openDispute(connection, row.checkout_id);
        if (action === 'DISPUTE_OPENED') {
            if (dispute || BigInt(row.buyer_paid_cents) <= 0n) return 'stale';
            const eventId = await recordEvent(connection, row, reference, action);
            await connection.execute('INSERT INTO payment_dispute (checkout_id, opened_event_id) VALUES (?, ?)', [row.checkout_id, eventId]);
        } else {
            if (!dispute) return 'stale';
            const eventId = await recordEvent(connection, row, reference, action);
            await connection.execute('UPDATE payment_dispute SET resolved_event_id = ? WHERE dispute_id = ?', [eventId, dispute.dispute_id]);
        }
        return 'saved';
    }

    function demoSettlement(operatorId, checkoutId, action, returnId, key) {
        return withCheckout(checkoutId, async (connection, row) => {
            const [[operator]] = await connection.execute('SELECT 1 FROM platform_operator WHERE user_id = ?', [operatorId]);
            if (!operator) return { code: 'forbidden' };
            if (!isDemo(row)) return { code: 'provider-unavailable' };
            if (row.status !== 'CONFIRMED') return { code: 'stale' };
            if (action === 'DISPUTE_OPENED' || action === 'DISPUTE_RESOLVED') {
                return { code: await demoDispute(connection, row, action, key) };
            }
            if (action === 'PAYOUT_CONFIRMED') {
                const reference = `demo:payout:${row.provider_reference}`;
                const repeated = await replay(connection, row, reference, action);
                if (repeated) return { code: repeated };
                if (await openDispute(connection, row.checkout_id)) return { code: 'payout-on-hold' };
                const payable = BigInt(row.payout_balance_cents);
                if (payable <= 0n) return { code: 'stale' };
                const id = await recordEvent(connection, row, reference, action);
                await writeLedger(connection, id, row.currency_code, noAmounts, 0n, 0n, 0n, payable);
            } else {
                const [[refund]] = await connection.execute('SELECT * FROM paid_return WHERE checkout_id = ? AND return_id = ?', [checkoutId, returnId]);
                if (!refund) return { code: 'missing' };
                const reference = `demo:refund:${refund.provider_reference}:${action}`;
                const repeated = await replay(connection, row, reference, action, returnId);
                if (repeated) return { code: repeated };
                if (refund.status !== 'PENDING') return { code: 'stale' };
                const confirmed = action === 'REFUND_CONFIRMED';
                let posting;
                if (confirmed) {
                    const grossRefund = sum(cents(refund));
                    const refundFee = BigInt(refund.hub_fee_cents);
                    posting = refundPosting(row, refund, { checkoutReference: row.provider_reference, returnReference: refund.provider_reference,
                        currency: row.currency_code, gross: grossRefund, hubFee: refundFee, supplierAdjustment: grossRefund - refundFee });
                    if (!posting) return { code: 'stale' };
                }
                const id = await recordEvent(connection, row, reference, action, returnId);
                if (posting) await writeLedger(connection, id, row.currency_code, posting.amounts, posting.hubFee, 0n, posting.supplierPayable);
                await connection.execute('UPDATE paid_return SET status = ?, resolved_at = UTC_TIMESTAMP() WHERE return_id = ?',
                    [confirmed ? 'CONFIRMED' : 'FAILED', returnId]);
            }
            return { code: 'saved' };
        });
    }

    async function checkoutForPurchaser(userId, id) {
        const row = await checkout(id);
        return row && await hasOrderCapability(pool, userId, row.po_id, 'PURCHASER') ? row : null;
    }

    async function availablePortions(orderId) {
        const [rows] = await pool.execute(`SELECT d.inspection_id, p.receipt_portion_id, stable.line_no, line.material_name, line.unit_code,
            d.accepted, d.accepted - COALESCE((SELECT SUM(a.quantity) FROM checkout_attempt AS a
                WHERE a.inspection_id = d.inspection_id AND a.status <> 'FAILED'),0) AS available
            FROM inspection_decision AS d JOIN receipt_portion AS p ON p.receipt_portion_id = d.receipt_portion_id
            JOIN po_line AS stable ON stable.po_line_id = p.po_line_id JOIN po_issue AS issued ON issued.po_issue_id = p.po_issue_id
            JOIN po_revision_line AS line ON line.po_revision_id = issued.po_revision_id AND line.po_line_id = stable.po_line_id
            WHERE stable.po_id = ? AND d.accepted > 0 AND ${activeReceipt} HAVING available > 0
            ORDER BY stable.line_no, d.inspection_id`, [orderId]);
        return rows;
    }

    async function financialHistory({ orderId = null, supplierId = null } = {}) {
        const [rows] = await pool.execute(`SELECT a.checkout_id, a.status, a.quantity, a.requested_at, a.provider_reference,
            a.inspection_id, ${gross} AS gross_cents, po.po_id, po.po_number, rev.currency_code, provider.is_demo,
            f.buyer_paid_cents, f.retained_goods_cents, f.hub_fee_cents, f.processor_fee_cents, f.supplier_payable_cents,
            f.paid_out_cents, f.payout_balance_cents, f.paid_out_at, line.material_name, line.unit_code,
            buyer.display_name AS purchaser, seller.supplier_name,
            a.quantity - COALESCE((SELECT SUM(r.quantity) FROM paid_return AS r WHERE r.checkout_id = a.checkout_id AND r.status <> 'FAILED'),0) AS returnable,
            EXISTS (SELECT 1 FROM paid_return AS r WHERE r.checkout_id = a.checkout_id AND r.status = 'PENDING') AS refund_pending
            ${checkoutContext}
            JOIN checkout_financial_position AS f ON f.checkout_id = a.checkout_id
            JOIN po_revision_line AS line ON line.po_revision_id = rev.po_revision_id AND line.po_line_id = p.po_line_id
            JOIN app_user AS buyer ON buyer.user_id = a.purchaser_user_id JOIN supplier AS seller ON seller.company_id = po.supplier_company_id
            WHERE (? IS NULL OR po.po_id = ?) AND (? IS NULL OR po.supplier_company_id = ?)
            ORDER BY a.checkout_id DESC`, [orderId, orderId, supplierId, supplierId]);
        if (!rows.length) return rows;
        const checkoutIds = rows.map(row => row.checkout_id);
        const [[returns], [disputes]] = await Promise.all([
            pool.query(`SELECT return_id, checkout_id, quantity, reason_text, status, provider_reference, hub_fee_cents,
                goods_cents + freight_cents + tax_cents + other_cents AS gross_cents FROM paid_return WHERE checkout_id IN (?) ORDER BY return_id DESC`, [checkoutIds]),
            pool.query(`SELECT d.checkout_id, d.dispute_id, opened.event_reference AS opened_reference, opened.received_at AS opened_at,
                resolved.event_reference AS resolved_reference, resolved.received_at AS resolved_at FROM payment_dispute AS d
                JOIN finance_provider_event AS opened ON opened.event_id = d.opened_event_id
                LEFT JOIN finance_provider_event AS resolved ON resolved.event_id = d.resolved_event_id
                WHERE d.checkout_id IN (?) ORDER BY d.dispute_id DESC`, [checkoutIds]),
        ]);
        function byCheckout(records) {
            const grouped = new Map();
            for (const record of records) {
                const list = grouped.get(record.checkout_id) || [];
                list.push(record);
                grouped.set(record.checkout_id, list);
            }
            return grouped;
        }
        const refundsByCheckout = byCheckout(returns);
        const disputesByCheckout = byCheckout(disputes);
        return rows.map(row => {
            const disputeHistory = disputesByCheckout.get(row.checkout_id) || [];
            const disputeOpen = disputeHistory.some(dispute => !dispute.resolved_at);
            const balance = BigInt(row.payout_balance_cents);
            return { ...row, returns: refundsByCheckout.get(row.checkout_id) || [], disputeHistory, disputeOpen,
                refundable: isDemo(row) && row.status === 'CONFIRMED' && !row.refund_pending && scaled(row.returnable) > 0n,
                pendingPayout: !disputeOpen && row.status === 'CONFIRMED' && !row.paid_out_at && balance > 0n,
                payoutHeld: disputeOpen && balance > 0n,
                negativeBalance: balance < 0n,
                sandboxAction: isDemo(row),
                canDispute: isDemo(row) && !disputeOpen && row.status === 'CONFIRMED' && BigInt(row.buyer_paid_cents) > 0n,
            };
        });
    }

    async function ledger() {
        const [rows] = await pool.execute(`SELECT l.*, e.event_reference, e.event_type, e.received_at, e.checkout_id, e.return_id,
            e.provider_code, e.account_reference, a.inspection_id, a.quantity, r.quantity AS returned_quantity, po.po_number, p.po_line_id
            ${checkoutContext} JOIN finance_provider_event AS e ON e.checkout_id = a.checkout_id
            JOIN finance_ledger AS l ON l.event_id = e.event_id LEFT JOIN paid_return AS r ON r.return_id = e.return_id
            ORDER BY e.event_id DESC`);
        const [totals] = await pool.execute(`SELECT currency_code, SUM(net_goods_cents) AS net_goods_cents, SUM(hub_fee_cents) AS hub_fee_cents,
            SUM(processor_fee_cents) AS processor_fee_cents, SUM(payout_cents) AS payout_cents FROM finance_ledger GROUP BY currency_code`);
        return { rows, totals };
    }

    return { startCheckout, requestReturn, demoCheckout, demoSettlement, isDemo, checkoutForPurchaser, availablePortions, financialHistory, ledger };
}

module.exports = { createFinanceStore };
