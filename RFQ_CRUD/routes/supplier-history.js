const express = require('express');
const { positiveId } = require('../rfq-input');
const { summarize } = require('../supplier-history-store');

const labels = {
    ON_TIME: 'On time against original promise', LATE: 'Late against original promise', CLOSED_SHORT: 'Closed short',
    CANCELLED: 'Closed before any arrival', OPEN: 'Open', OVERDUE: 'Open past current promise', MISSING_EVIDENCE: 'Missing evidence',
};

function createSupplierHistoryRouter(history) {
    const router = express.Router();
    router.get('/', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const userId = req.user.user_id;
        const organizations = await history.organizations(userId);
        const org = req.query.org === undefined ? organizations[0] : organizations.find(row => row.organization_id === positiveId(req.query.org));
        if (!org && req.query.org !== undefined) return res.status(404).render('message', { title: 'Organization not found' });
        const records = org ? await history.outcomes(userId, org.organization_id) : [];
        const company = typeof req.query.supplier === 'string' ? req.query.supplier : '';
        const suppliers = new Map(records.map(row => [row.supplier_company_id, row.supplier_name]));
        const rows = company ? records.filter(row => row.supplier_company_id === company) : records;
        return res.render('supplier-history', {
            title: 'Supplier outcome history', org, company, organizations,
            suppliers: Array.from(suppliers, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
            summary: summarize(rows), rows: rows.map(row => ({ ...row, statusLabel: labels[row.outcome_status] })),
        });
    });
    return router;
}

module.exports = { createSupplierHistoryRouter };
