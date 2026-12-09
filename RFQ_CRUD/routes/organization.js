const express = require('express');
const { positiveId, readFields } = require('../rfq-input');

const capabilities = ['PURCHASER', 'APPROVER', 'RECEIVER'];

function createOrganizationRouter(store) {
    const router = express.Router();
    router.use((req, res, next) => {
        if (!req.user.is_org_admin) return res.status(403).render('message', { title: 'Organization access denied' });
        next();
    });
    async function show(req, res, error) {
        const model = await store.settings(req.user.user_id);
        return res.status(error ? 422 : 200).render('organization-settings', {
            title: 'Organization settings', error, ...model,
        });
    }
    router.get('/', (req, res) => show(req, res));
    router.post('/roles', async (req, res) => {
        const { site, email, capability } = readFields(req.body, ['site', 'email', 'capability']);
        if (!positiveId(site) || !capabilities.includes(capability) || !email || email.length > 254 ||
            !await store.changeRole(req.user.user_id, positiveId(site), capability, { email: email.toLowerCase() })) {
            return show(req, res, 'Choose a jobsite you manage, a role, and an existing Contractor email.');
        }
        return res.redirect(303, '/contractor/organization');
    });
    router.post('/roles/revoke', async (req, res) => {
        const { site, user, capability } = readFields(req.body, ['site', 'user', 'capability']);
        if (!positiveId(site) || !positiveId(user) || !capabilities.includes(capability) ||
            !await store.changeRole(req.user.user_id, positiveId(site), capability, { userId: positiveId(user) })) {
            return show(req, res, 'This role cannot be changed from your organization.');
        }
        return res.redirect(303, '/contractor/organization');
    });
    return router;
}

module.exports = { createOrganizationRouter };
