const express = require('express');
const { positiveId } = require('../rfq-input');

function createInvitationRouter(store) {
    const router = express.Router();
    router.param('invitationId', async (req, res, next, value) => {
        const id = positiveId(value);
        req.invitation = id && await store.get(req.user.supplier_company_id, id);
        if (!req.invitation) return res.status(404).render('message', { title: 'Invitation not available' });
        next();
    });

    router.get('/', async (req, res) => {
        res.render('invitation-list', { title: 'RFQ invitations', invitations: await store.list(req.user.supplier_company_id) });
    });
    router.get('/:invitationId', async (req, res) => {
        const invitation = req.invitation;
        res.render('invitation-detail', {
            title: invitation.rfq_number, invitation, items: await store.listItems(invitation.rfq_id),
        });
    });

    return router;
}

module.exports = { createInvitationRouter };
