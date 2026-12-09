const { inTransaction } = require('./db');
const { hasOrderCapability } = require('./organization-store');
const { protectsReceivedGoods } = require('./delivery-store');

function createOrderCommitments(pool, { demoProvider = false } = {}) {
    async function transition(orderId, revisionId, act) {
        return inTransaction(pool, async connection => {
            const [[order]] = await connection.execute(`SELECT * FROM purchase_order WHERE po_id = ? FOR UPDATE`, [orderId]);
            if (!order) return 'missing';
            const [[revision]] = await connection.execute(`SELECT * FROM po_revision WHERE po_id = ? ORDER BY revision_no DESC LIMIT 1`, [orderId]);
            if (revision.po_revision_id !== revisionId) return 'stale';
            const [[outcome]] = await connection.execute('SELECT po_id FROM po_outcome WHERE po_id = ?', [orderId]);
            if (outcome) return 'closed';
            return act(connection, order, revision);
        });
    }

    async function setStatus(connection, orderId, state) {
        await connection.execute('UPDATE purchase_order SET status = ? WHERE po_id = ?', [state, orderId]);
    }

    async function effectiveIssue(orderId, connection = pool) {
        const [[issue]] = await connection.execute(`SELECT i.*, r.po_id, r.revision_no, r.promised_delivery_end,
                r.currency_code, l.is_demo, l.provider_code, l.account_reference, l.hub_fee_rate
            FROM po_issue AS i JOIN po_revision AS r ON r.po_revision_id = i.po_revision_id
            JOIN provider_order_limit AS l ON l.provider_limit_id = i.provider_limit_id
            WHERE r.po_id = ? AND i.response_decision = 'ACCEPTED' ORDER BY r.revision_no DESC LIMIT 1`, [orderId]);
        return issue;
    }

    return {
        effectiveIssue,
        async controls(userId, order) {
            const [canPurchase, canApprove, canReceive, [approvers], [[approval]], [[issued]], effective] = await Promise.all([
                hasOrderCapability(pool, userId, order.po_id, 'PURCHASER'),
                hasOrderCapability(pool, userId, order.po_id, 'APPROVER'),
                hasOrderCapability(pool, userId, order.po_id, 'RECEIVER'),
                pool.execute(`SELECT u.user_id, u.display_name, u.email FROM jobsite_role AS g
                    JOIN organization_jobsite AS j ON j.jobsite_id = g.jobsite_id
                    JOIN organization_member AS m ON m.organization_id = j.organization_id AND m.user_id = g.user_id
                    JOIN app_user AS u ON u.user_id = g.user_id WHERE g.jobsite_id = ? AND g.capability = 'APPROVER'
                    ORDER BY u.display_name, u.user_id`, [order.jobsite_id]),
                pool.execute(`SELECT a.*, u.display_name FROM po_approval AS a JOIN app_user AS u ON u.user_id = a.approver_user_id
                    WHERE a.po_revision_id = ?`, [order.po_revision_id]),
                pool.execute(`SELECT i.*, l.is_demo FROM po_issue AS i JOIN provider_order_limit AS l ON l.provider_limit_id = i.provider_limit_id
                    WHERE i.po_revision_id = ?`, [order.po_revision_id]),
                effectiveIssue(order.po_id),
            ]);
            return { approvers, approval, issued, effective, demoProvider, canReceive, canPurchase,
                canSubmit: canPurchase && order.status === 'DRAFT',
                canDecide: canApprove && approval?.approver_user_id === userId && approval.decision === 'PENDING' && order.status === 'APPROVAL_PENDING',
                canIssue: canPurchase && order.status === 'APPROVED',
            };
        },
        requestApproval(userId, orderId, revisionId, approverId) {
            return transition(orderId, revisionId, async (connection, order) => {
                if (!await hasOrderCapability(connection, userId, orderId, 'PURCHASER')) return 'forbidden';
                if (order.status !== 'DRAFT') return 'stale';
                if (!await hasOrderCapability(connection, approverId, orderId, 'APPROVER')) return 'approver';
                await connection.execute(`INSERT INTO po_approval (po_revision_id, approver_user_id, requested_by_user_id, requested_at)
                    VALUES (?, ?, ?, UTC_TIMESTAMP())`, [revisionId, approverId, userId]);
                await setStatus(connection, orderId, 'APPROVAL_PENDING');
                return 'saved';
            });
        },
        decide(userId, orderId, revisionId, decision, note) {
            return transition(orderId, revisionId, async (connection, order) => {
                if (!await hasOrderCapability(connection, userId, orderId, 'APPROVER')) return 'forbidden';
                if (order.status !== 'APPROVAL_PENDING') return 'stale';
                const [result] = await connection.execute(`UPDATE po_approval SET decision = ?, reason_text = ?, decided_at = UTC_TIMESTAMP()
                    WHERE po_revision_id = ? AND approver_user_id = ? AND decision = 'PENDING'`, [decision, note, revisionId, userId]);
                if (!result.affectedRows) return 'forbidden';
                await setStatus(connection, orderId, decision);
                return 'saved';
            });
        },
        issue(userId, orderId, revisionId) {
            return transition(orderId, revisionId, async (connection, order, revision) => {
                if (!await hasOrderCapability(connection, userId, orderId, 'PURCHASER')) return 'forbidden';
                if (order.status !== 'APPROVED') return 'stale';
                if (!demoProvider) return 'provider-unavailable';
                const [[approval]] = await connection.execute("SELECT 1 FROM po_approval WHERE po_revision_id = ? AND decision = 'APPROVED'", [revisionId]);
                if (!approval) return 'stale';
                const [[invitation]] = await connection.execute(`SELECT i.invitation_id FROM invitation AS i
                    JOIN quote_version AS q ON q.invitation_id = i.invitation_id WHERE q.quote_version_id = ? FOR UPDATE OF i`, [revision.quote_version_id]);
                if (!invitation) return 'quote';
                const [[quote]] = await connection.execute(`SELECT q.quote_version_id FROM quote_version AS q
                    JOIN invitation AS i ON i.invitation_id = q.invitation_id
                    JOIN quote_commercial_terms AS terms ON terms.quote_version_id = q.quote_version_id AND terms.other_charge IS NOT NULL
                    WHERE q.quote_version_id = ? AND i.rfq_id = ? AND i.supplier_company_id = ?
                      AND q.valid_through >= DATE(UTC_TIMESTAMP() + INTERVAL 8 HOUR) AND i.revoked_at IS NULL
                      AND q.version_no = (SELECT MAX(v.version_no) FROM quote_version AS v WHERE v.invitation_id = i.invitation_id)`,
                [revision.quote_version_id, order.rfq_id, order.supplier_company_id]);
                if (!quote) return 'quote';
                const [[basket]] = await connection.execute(`SELECT COUNT(*) AS line_count, COALESCE(SUM(
                        BINARY l.offered_specification <> BINARY item.specification_text OR l.unit_id <> item.unit_id
                    ), 0) AS mismatches FROM po_revision_line AS l JOIN po_line AS pl ON pl.po_line_id = l.po_line_id
                    JOIN rfq_item AS item ON item.rfq_item_id = pl.rfq_item_id WHERE l.po_revision_id = ?`, [revisionId]);
                if (!basket.line_count || Number(basket.mismatches) !== 0) return 'basket';
                const effective = await effectiveIssue(orderId, connection);
                if (!await protectsReceivedGoods(connection, orderId, revisionId, effective?.po_revision_id)) return 'received-lines';
                const [[limit]] = await connection.execute(`SELECT l.provider_limit_id FROM (SELECT provider_limit_id, gross_order_limit
                    FROM provider_order_limit
                    WHERE currency_code = ? AND is_demo = ? AND revoked_at IS NULL
                      AND confirmed_at <= UTC_TIMESTAMP() AND valid_from <= UTC_TIMESTAMP()
                      AND (valid_until IS NULL OR valid_until > UTC_TIMESTAMP())
                    ORDER BY valid_from DESC, provider_limit_id DESC LIMIT 1) AS l
                    WHERE l.gross_order_limit >= (SELECT cost.delivered_total FROM po_cost AS cost
                        JOIN po_commercial_terms AS snapshot ON snapshot.po_revision_id = cost.po_revision_id
                        WHERE cost.po_revision_id = ?)`, [revision.currency_code, demoProvider, revisionId]);
                if (!limit) return 'limit';
                await connection.execute(`INSERT INTO po_issue (po_revision_id, provider_limit_id, issued_by_user_id, issued_at)
                    VALUES (?, ?, ?, UTC_TIMESTAMP())`, [revisionId, limit.provider_limit_id, userId]);
                await setStatus(connection, orderId, 'ISSUED');
                return 'saved';
            });
        },
        respond(user, orderId, revisionId, decision, note) {
            return transition(orderId, revisionId, async (connection, order) => {
                if (user.supplier_company_id !== order.supplier_company_id) return 'missing';
                if (order.status !== 'ISSUED') return 'stale';
                if (decision === 'ACCEPTED') {
                    const effective = await effectiveIssue(orderId, connection);
                    if (!await protectsReceivedGoods(connection, orderId, revisionId, effective?.po_revision_id)) return 'received-lines';
                }
                const [result] = await connection.execute(`UPDATE po_issue SET response_decision = ?, responded_by_user_id = ?,
                    responded_at = UTC_TIMESTAMP(), response_reason = ? WHERE po_revision_id = ? AND response_decision IS NULL`,
                [decision, user.user_id, note || null, revisionId]);
                if (!result.affectedRows) return 'stale';
                await setStatus(connection, orderId, decision);
                return 'saved';
            });
        },
    };
}

module.exports = { createOrderCommitments };
