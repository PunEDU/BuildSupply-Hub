const express = require('express');
const { positiveId, readFields, validLocalDate } = require('../rfq-input');
const { recommendations } = require('../supplier-ratings-store');

const ratingsPath = '/contractor/supplier-ratings';

function ratingInput(body, suppliers, sites) {
    const values = readFields(body, ['supplier_company_id', 'jobsite_id', 'purchase_reference', 'completed_on', 'score', 'recommendation', 'notes']);
    const choices = { companyId: values.supplier_company_id, siteId: positiveId(values.jobsite_id) };
    const errors = {};
    if (!suppliers.some(row => row.company_id === choices.companyId)) errors.supplier_company_id = 'Choose a supplier from the list.';
    if (!sites.some(row => row.jobsite_id === choices.siteId)) errors.jobsite_id = 'Choose a jobsite assigned to your account.';
    if (!values.purchase_reference || [...values.purchase_reference].length > 80) {
        errors.purchase_reference = 'Enter a completed purchase reference of up to 80 characters.';
    }
    if (!validLocalDate(`${values.completed_on}T00:00`) || values.completed_on > new Date().toISOString().slice(0, 10)) {
        errors.completed_on = 'Enter a completion date on or before today (UTC).';
    }
    if (!/^[1-5]$/.test(values.score)) errors.score = 'Choose a rating from 1 to 5.';
    if (!Object.hasOwn(recommendations, values.recommendation)) errors.recommendation = 'Choose a recommendation.';
    if ([...values.notes].length > 500) errors.notes = 'Use at most 500 characters for your notes.';
    return { values, errors, choices, fields: [values.purchase_reference, values.completed_on, Number(values.score), values.recommendation, values.notes || null] };
}

function createSupplierRatingsRouter(store, rfqs) {
    const router = express.Router();
    const choicesFor = buyerId => Promise.all([rfqs.listSuppliers(), rfqs.listSites(buyerId)]);

    router.param('ratingId', async (req, res, next, value) => {
        const id = positiveId(value);
        req.rating = id && await store.get(req.user.user_id, id);
        if (!req.rating) return res.status(404).render('message', { title: 'Supplier rating not found' });
        next();
    });

    function renderForm(res, { rating, suppliers, sites, values = rating || {}, errors = {}, status = 200 }) {
        return res.status(status).render('supplier-rating-form', {
            title: rating ? 'Edit supplier rating' : 'Rate a supplier',
            action: rating ? `${ratingsPath}/${rating.rating_id}/edit` : ratingsPath,
            rating, suppliers, sites, values, errors,
            scores: [1, 2, 3, 4, 5], recommendations: Object.entries(recommendations).map(([key, label]) => ({ key, label })),
        });
    }

    async function showForm(req, res) {
        const [suppliers, sites] = await choicesFor(req.user.user_id);
        return renderForm(res, { rating: req.rating, suppliers, sites });
    }

    router.get('/', async (req, res) => {
        res.render('supplier-ratings', { title: 'Supplier ratings', ratings: await store.list(req.user.user_id) });
    });
    router.get('/new', showForm);
    router.get('/:ratingId/edit', showForm);

    async function save(req, res) {
        const buyerId = req.user.user_id;
        const [suppliers, sites] = await choicesFor(buyerId);
        const rating = req.rating;
        const version = positiveId(req.body?.lock_version);
        const { values, errors, choices, fields } = ratingInput(req.body, suppliers, sites);
        if (!errors.purchase_reference) {
            const order = await store.orderReference(buyerId, values.purchase_reference);
            if (order && !order.closed_at) errors.purchase_reference = order.status === 'DRAFT'
                ? 'This purchase order is still a draft. Use a completed purchase reference.' : 'Receiving is still open for this purchase order.';
            else if (order && (order.jobsite_id !== choices.siteId || order.supplier_company_id !== choices.companyId)) {
                errors.purchase_reference = 'Select the supplier and jobsite recorded on this purchase order.';
            }
        }
        const form = { rating, suppliers, sites, values, errors };
        if (Object.keys(errors).length) return renderForm(res, { ...form, status: 422 });

        let saved;
        try {
            saved = rating
                ? await store.update(buyerId, rating.rating_id, version, choices, fields)
                : await store.create(buyerId, choices, fields);
        } catch (error) {
            if (error.code !== 'ER_DUP_ENTRY') throw error;
            errors.purchase_reference = 'You already rated this supplier for that purchase reference. Open the existing rating to edit it.';
            return renderForm(res, { ...form, status: 422 });
        }
        if (!saved) return res.status(409).render('message', {
            title: 'Rating could not be saved', message: 'The rating or your jobsite access changed. Reopen Supplier ratings and try again.',
        });
        return res.redirect(303, ratingsPath);
    }

    router.post('/', save);
    router.post('/:ratingId/edit', save);
    return router;
}

module.exports = { createSupplierRatingsRouter };
