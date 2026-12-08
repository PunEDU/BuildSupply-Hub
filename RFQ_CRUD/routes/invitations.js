const express = require('express');
const { positiveId } = require('../rfq-input');
const { quoteInput } = require('../quote-input');

function createInvitationRouter(store, quotes) {
    const router = express.Router();
    const missing = res => res.status(404).render('message', { title: 'Invitation not available' });
    router.param('invitationId', async (req, res, next, value) => {
        const id = positiveId(value);
        req.invitation = id && await store.get(req.user.supplier_company_id, id);
        if (!req.invitation) return missing(res);
        next();
    });

    router.get('/', async (req, res) => {
        res.render('invitation-list', { title: 'RFQ invitations', invitations: await store.list(req.user.supplier_company_id) });
    });
    router.get('/:submittedId/history', async (req, res) => {
        const id = positiveId(req.params.submittedId);
        const invitation = id && await store.getSubmittedInvitation(req.user.supplier_company_id, id);
        if (!invitation) return missing(res);
        return res.render('invitation-history', {
            title: 'Quotation history', invitation, versions: await quotes.versions(id),
        });
    });
    router.get('/:invitationId', async (req, res) => {
        const invitation = req.invitation;
        const [items, versions] = await Promise.all([store.listItems(invitation.rfq_id), quotes.versions(invitation.invitation_id)]);
        res.render('invitation-detail', {
            title: invitation.rfq_number, invitation, items, versions,
        });
    });

    function renderQuote(res, invitation, lines, values, version, errors = {}, status = 200) {
        return res.status(status).render('quote-form', { title: 'Quote editor', invitation, lines, values, version, errors });
    }

    router.get('/:invitationId/quote', async (req, res) => {
        const invitation = req.invitation;
        const [items, [latest]] = await Promise.all([store.listItems(invitation.rfq_id), quotes.versions(invitation.invitation_id)]);
        const existing = new Map(latest ? (await quotes.lines(latest.quote_version_id)).map(line => [line.rfq_item_id, line]) : []);
        const lines = items.map(item => ({ ...item, offered_specification: item.specification_text,
            quoted_quantity: item.requested_quantity, ...existing.get(item.rfq_item_id) }));
        const values = latest && {
            ...latest,
            promised_delivery_start: latest.promised_delivery_start.slice(0, 16).replace(' ', 'T'),
            promised_delivery_end: latest.promised_delivery_end.slice(0, 16).replace(' ', 'T'),
        };
        return renderQuote(res, invitation, lines, values, latest?.version_no || 0);
    });

    router.post('/:invitationId/quote', async (req, res) => {
        const invitation = req.invitation;
        const base = req.body?.base_version === '0' ? 0 : positiveId(req.body?.base_version);
        const { values, lines, errors } = quoteInput(req.body, await store.listItems(invitation.rfq_id));
        if (Object.keys(errors).length) return renderQuote(res, invitation, lines, values, base, errors, 422);
        const result = await quotes.submit(req.user, invitation.invitation_id, base, values, lines);
        if (result === 'missing') return missing(res);
        if (result === 'stale') return res.status(409).render('message', {
            title: 'A newer quotation exists', message: 'Reopen the quote editor to review the latest version before submitting.',
        });
        return res.redirect(303, `/supplier/invitations/${invitation.invitation_id}`);
    });

    return router;
}

module.exports = { createInvitationRouter };
