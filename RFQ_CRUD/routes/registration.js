const express = require('express');
const { readFields } = require('../rfq-input');
const { finishSignIn } = require('../accounts');

const accountTypes = Object.freeze({
    contractor: { role: 'CONTRACTOR', label: 'Contractor', workspaceLabel: 'First jobsite name', workspaceMax: 120 },
    supplier: { role: 'SUPPLIER', label: 'Supplier', workspaceLabel: 'Company name', workspaceMax: 255 },
});

function createRegistrationRouter(accounts) {
    const router = express.Router();
    router.use((req, res, next) => {
        if (req.user) return res.redirect(303, '/');
        next();
    });
    router.get('/', (_req, res) => res.render('register-choice', { title: 'Create an account' }));
    router.param('accountType', (req, res, next, value) => {
        if (!Object.hasOwn(accountTypes, value)) return res.status(404).render('message', { title: 'Account type not found' });
        req.registration = accountTypes[value];
        next();
    });

    function form(req, res, { values = {}, errors = {}, status = 200 } = {}) {
        return res.status(status).render('register', {
            title: `Create a ${req.registration.label} account`,
            action: `/register/${req.params.accountType}`, ...req.registration, values, errors,
        });
    }

    router.get('/:accountType', (req, res) => form(req, res));
    router.post('/:accountType', async (req, res) => {
        const values = readFields(req.body, ['display_name', 'email', 'workspace_name']);
        values.email = values.email.toLowerCase();
        const { role, workspaceLabel, workspaceMax } = req.registration;
        const password = req.body?.password;
        const errors = {};
        if (!values.display_name || [...values.display_name].length > 120) errors.display_name = 'Enter a name of up to 120 characters.';
        if (values.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)) errors.email = 'Enter a valid email address.';
        if (!values.workspace_name || [...values.workspace_name].length > workspaceMax) {
            errors.workspace_name = `Enter a ${workspaceLabel.toLowerCase()} of up to ${workspaceMax} characters.`;
        }
        if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
            errors.password = 'Enter a password of 12–128 characters.';
        } else if (password !== req.body?.password_confirmation) {
            errors.password_confirmation = 'The passwords must match.';
        }
        if (Object.keys(errors).length) return form(req, res, { values, errors, status: 422 });
        const token = await accounts.register(role, { ...values, password });
        if (!token) {
            return form(req, res, { values, errors: { email: 'An account already uses this email. Sign in or use another email.' }, status: 409 });
        }
        return finishSignIn(res, role, token);
    });

    return router;
}

module.exports = { createRegistrationRouter };
