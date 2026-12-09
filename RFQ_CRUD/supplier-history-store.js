const { activeReceipt } = require('./delivery-store');

function summarize(rows) {
    const eligible = rows.filter(row => ['ON_TIME', 'LATE', 'CLOSED_SHORT'].includes(row.outcome_status));
    const onTime = eligible.filter(row => row.outcome_status === 'ON_TIME').length;
    return {
        eligible: eligible.length, onTime, latestClosure: eligible[0]?.closed_at,
        metric: !eligible.length ? 'N/A' : eligible.length < 5 ? 'Insufficient history' : `${Math.round(100 * onTime / eligible.length)}%`,
        open: rows.filter(row => row.outcome_status === 'OPEN').length,
        overdue: rows.filter(row => row.outcome_status === 'OVERDUE').length,
        disputed: rows.filter(row => Number(row.open_disputes) > 0).length,
        cancelled: rows.filter(row => row.outcome_status === 'CANCELLED').length,
        missingEvidence: rows.filter(row => row.outcome_status === 'MISSING_EVIDENCE').length,
    };
}

function createSupplierHistoryStore(pool) {
    async function organizations(userId) {
        const [rows] = await pool.execute(`SELECT DISTINCT o.organization_id, o.organization_name
            FROM buyer_organization AS o JOIN organization_member AS m ON m.organization_id = o.organization_id AND m.user_id = ?
            JOIN organization_jobsite AS j ON j.organization_id = o.organization_id
            JOIN jobsite_role AS g ON g.jobsite_id = j.jobsite_id AND g.user_id = m.user_id AND g.capability = 'PURCHASER'
            ORDER BY o.organization_name`, [userId]);
        return rows;
    }

    async function organizationForSite(userId, siteId) {
        const [[row]] = await pool.execute(`SELECT j.organization_id FROM organization_jobsite AS j
            JOIN organization_member AS m ON m.organization_id = j.organization_id AND m.user_id = ?
            JOIN jobsite_role AS g ON g.jobsite_id = j.jobsite_id AND g.user_id = m.user_id AND g.capability = 'PURCHASER'
            WHERE j.jobsite_id = ?`, [userId, siteId]);
        return row?.organization_id;
    }

    async function outcomes(userId, organizationId) {
        const [rows] = await pool.execute(`WITH scoped AS (
            SELECT po.po_id, po.po_number, po.supplier_company_id, po.jobsite_id, s.supplier_name, job.site_name,
                outcome.closure_kind, outcome.closed_at
            FROM purchase_order AS po JOIN organization_jobsite AS j ON j.jobsite_id = po.jobsite_id
            JOIN rfq_organization AS membership ON membership.rfq_id = po.rfq_id AND membership.organization_id = j.organization_id
            JOIN organization_member AS m ON m.organization_id = j.organization_id AND m.user_id = ?
            JOIN jobsite_role AS g ON g.jobsite_id = j.jobsite_id AND g.user_id = m.user_id AND g.capability = 'PURCHASER'
            JOIN supplier AS s ON s.company_id = po.supplier_company_id JOIN jobsite AS job ON job.jobsite_id = po.jobsite_id
            LEFT JOIN po_outcome AS outcome ON outcome.po_id = po.po_id
            WHERE j.organization_id = ? AND (outcome.closed_at IS NULL OR outcome.closed_at BETWEEN UTC_TIMESTAMP() - INTERVAL 12 MONTH AND UTC_TIMESTAMP())
        ), promises AS (
            SELECT r.po_id, MIN(r.revision_no) AS original_revision, MAX(r.revision_no) AS effective_revision
            FROM scoped AS s JOIN po_revision AS r ON r.po_id = s.po_id
            JOIN po_issue AS i ON i.po_revision_id = r.po_revision_id AND i.response_decision = 'ACCEPTED' GROUP BY r.po_id
        ), receipts AS (
            SELECT stable.po_id, p.po_line_id, p.arrived_at, p.quantity,
                COALESCE(SUM(d.accepted), 0) AS accepted, COALESCE(SUM(d.rejected), 0) AS rejected, MAX(d.decided_at) AS last_inspection
            FROM scoped AS s JOIN po_line AS stable ON stable.po_id = s.po_id
            JOIN receipt_portion AS p ON p.po_line_id = stable.po_line_id
            LEFT JOIN inspection_decision AS d ON d.receipt_portion_id = p.receipt_portion_id
            WHERE ${activeReceipt} GROUP BY stable.po_id, p.receipt_portion_id
        ), arrivals AS (
            SELECT po_id, MIN(arrived_at) AS first_arrival, MAX(arrived_at) AS last_arrival,
                MAX(CASE WHEN accepted > 0 THEN arrived_at END) AS last_accepted_arrival, MAX(last_inspection) AS last_inspection,
                SUM(quantity - accepted - rejected) AS pending_inspection
            FROM receipts GROUP BY po_id
        ), inspected_lines AS (
            SELECT po_id, po_line_id, SUM(accepted) AS accepted FROM receipts GROUP BY po_id, po_line_id
        ), disputes AS (
            SELECT s.po_id, COUNT(*) AS open_disputes FROM scoped AS s
            JOIN po_revision AS revision ON revision.po_id = s.po_id
            JOIN po_issue AS issued ON issued.po_revision_id = revision.po_revision_id
            JOIN checkout_attempt AS checkout ON checkout.po_issue_id = issued.po_issue_id
            JOIN payment_dispute AS dispute ON dispute.checkout_id = checkout.checkout_id AND dispute.resolved_event_id IS NULL
            GROUP BY s.po_id
        ) SELECT s.*, original.promised_delivery_end AS original_deadline, effective.promised_delivery_end AS effective_deadline,
            p.original_revision, p.effective_revision, a.first_arrival, a.last_arrival, a.last_accepted_arrival, a.last_inspection,
            COALESCE(disputes.open_disputes, 0) AS open_disputes,
            CASE
                WHEN s.closed_at IS NULL AND effective.promised_delivery_end < UTC_TIMESTAMP() + INTERVAL 8 HOUR THEN 'OVERDUE'
                WHEN s.closed_at IS NULL THEN 'OPEN'
                WHEN original.promised_delivery_end IS NULL THEN 'MISSING_EVIDENCE'
                WHEN s.closure_kind = 'CLOSED_SHORT' AND a.first_arrival IS NULL THEN 'CANCELLED'
                WHEN a.pending_inspection > 0 THEN 'MISSING_EVIDENCE'
                WHEN s.closure_kind = 'CLOSED_SHORT' AND a.last_inspection IS NOT NULL THEN 'CLOSED_SHORT'
                WHEN s.closure_kind <> 'COMPLETE' OR a.last_accepted_arrival IS NULL THEN 'MISSING_EVIDENCE'
                WHEN EXISTS (SELECT 1 FROM po_revision_line AS line LEFT JOIN inspected_lines AS inspected
                    ON inspected.po_id = s.po_id AND inspected.po_line_id = line.po_line_id
                    WHERE line.po_revision_id = effective.po_revision_id AND COALESCE(inspected.accepted, 0) < line.quantity) THEN 'MISSING_EVIDENCE'
                WHEN a.last_accepted_arrival <= original.promised_delivery_end THEN 'ON_TIME'
                ELSE 'LATE'
            END AS outcome_status
        FROM scoped AS s LEFT JOIN promises AS p ON p.po_id = s.po_id
        LEFT JOIN po_revision AS original ON original.po_id = s.po_id AND original.revision_no = p.original_revision
        LEFT JOIN po_revision AS effective ON effective.po_id = s.po_id AND effective.revision_no = p.effective_revision
        LEFT JOIN arrivals AS a ON a.po_id = s.po_id
        LEFT JOIN disputes ON disputes.po_id = s.po_id
        WHERE p.po_id IS NOT NULL OR s.closed_at IS NOT NULL ORDER BY s.closed_at DESC, s.po_id DESC`, [userId, organizationId]);
        return rows.map(row => ({ ...row, open_disputes: Number(row.open_disputes) }));
    }

    async function summaries(userId, organizationId) {
        const grouped = new Map();
        for (const row of await outcomes(userId, organizationId)) {
            const related = grouped.get(row.supplier_company_id) || [];
            related.push(row);
            grouped.set(row.supplier_company_id, related);
        }
        return new Map(Array.from(grouped, ([company, rows]) => [company, summarize(rows)]));
    }

    return { organizations, organizationForSite, outcomes, summaries };
}

module.exports = { createSupplierHistoryStore, summarize };
