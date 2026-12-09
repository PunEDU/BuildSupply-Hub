const contractorSections = [
    ['draft-rfqs', 'Draft RFQs', 'draft'],
    ['awaiting-quotes', 'Awaiting quotes', 'awaiting'],
    ['ready-to-review', 'Quotes ready to review', 'review'],
    ['selected-quotes', 'Selected quotes', 'selected'],
];

function createWorkspaces(rfqs, invitations) {
    async function contractor(req, res) {
        const rows = await rfqs.listDashboardRfqs(req.user.user_id);
        const sections = contractorSections.map(([id, title, queue]) => ({ id, title,
            tasks: rows.filter(row => row.queue === queue).map(row => {
                const path = `/contractor/rfqs/${row.rfq_id}`;
                let destination = queue === 'review' ? `${path}#quotes-heading` : path;
                if (row.quote_version_id) destination = `${path}/quotes/${row.quote_version_id}`;
                if (row.po_id) destination = `/contractor/purchase-orders/${row.po_id}`;
                return { number: row.rfq_number, site: row.site_name, status: row.po_number || row.status, destination };
            }),
        }));
        return res.render('workspace', { title: 'Contractor dashboard', sections });
    }

    async function supplier(req, res) {
        const rows = await invitations.listDashboardInvitations(req.user.supplier_company_id);
        const pending = [];
        const submitted = [];
        for (const row of rows) {
            const path = `/supplier/invitations/${row.invitation_id}`;
            const task = { number: row.rfq_number, site: row.site_name,
                destination: row.is_active ? path : `${path}/history`,
                status: row.latest_version ? `Version ${row.latest_version} submitted` : 'Open invitation',
            };
            (row.latest_version ? submitted : pending).push(task);
        }
        const sections = [
            { id: 'invitations-to-answer', title: 'Invitations to answer', tasks: pending },
            { id: 'submitted-quotes', title: 'Submitted quotes', tasks: submitted },
        ];
        return res.render('workspace', { title: 'Supplier dashboard', sections });
    }

    return { contractor, supplier };
}

module.exports = { createWorkspaces };
