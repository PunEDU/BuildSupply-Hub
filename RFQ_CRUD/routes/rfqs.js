const express = require('express');
const { positiveId, rfqInput, itemInput } = require('../rfq-input');

const listPath = '/contractor/rfqs';
const missing = res => res.status(404).render('message', { title: 'RFQ or material not found' });
const locked = 'This RFQ can no longer be changed because it is not a draft.';
const stale = 'This record changed after you opened it. Review the latest data and try again.';

function dateInput(value) {
    return value ? value.slice(0, 16).replace(' ', 'T') : '';
}

function createRfqRouter(store, quotes, purchaseOrders, ratings, history) {
    const router = express.Router();
    router.use((_req, res, next) => {
        res.set('Cache-Control', 'no-store').vary('HX-Request');
        next();
    });
    router.param('rfqId', async (req, res, next, value) => {
        const id = positiveId(value);
        req.rfq = id && await store.getRfq(req.user.user_id, id);
        if (!req.rfq) return missing(res);
        req.rfqPath = `${listPath}/${id}`;
        next();
    });
    router.param('itemId', (req, res, next, value) => {
        req.itemId = positiveId(value);
        if (!req.itemId) return missing(res);
        next();
    });

    function draftForm(res, { sites, rfq, values = {}, errors = {}, status = 200 }) {
        const action = rfq ? `${listPath}/${rfq.rfq_id}/edit` : listPath;
        return res.status(status).render('rfq-form', {
            title: rfq ? 'Edit RFQ draft' : 'Create RFQ draft',
            action, rfq, sites, values, errors,
        });
    }

    async function detail(req, res, options = {}) {
        const rfq = req.rfq;
        const fragment = options.fragment && req.get('HX-Request') === 'true';
        const isDraft = rfq.status === 'DRAFT';
        const [items, units, suppliers, invitations, receivedQuotes, quoteSelection, purchaseOrder, notes] = await Promise.all([
            store.listItems(rfq.rfq_id), store.listUnits(),
            !fragment && isDraft ? store.listSuppliers() : [],
            !fragment && !isDraft ? store.listInvitedSuppliers(rfq.rfq_id) : [],
            !fragment && !isDraft ? quotes.received(rfq.rfq_id) : [],
            !fragment && !isDraft ? quotes.selection(rfq.rfq_id) : null,
            !fragment && !isDraft ? purchaseOrders.findForRfq(req.user.user_id, rfq.rfq_id) : null,
            !fragment && isDraft ? ratings.latest(req.user.user_id) : null,
        ]);
        const editing = options.editId ? items.find(item => item.rfq_item_id === options.editId) : null;
        if (options.editId && !editing) return missing(res);
        const organization = receivedQuotes.length && await history.organizationForSite(req.user.user_id, rfq.jobsite_id);
        const outcomes = organization && await history.summaries(req.user.user_id, organization);
        const itemsPath = `${req.rfqPath}/items`;
        const context = {
            title: rfq.rfq_number,
            rfq, items, units, itemsPath, editing,
            values: options.values || editing || {},
            errors: options.errors,
            notice: options.notice,
            rfqPath: req.rfqPath,
            itemAction: editing ? `${itemsPath}/${editing.rfq_item_id}/edit` : itemsPath,
            isDraft,
            suppliers: suppliers.map(supplier => ({ ...supplier, selected: options.selected?.includes(supplier.company_id),
                past_rating: notes?.get(supplier.company_id) })),
            invitations,
            sendError: options.sendError,
            receivedQuotes: receivedQuotes.map(quote => ({ ...quote,
                outcomes: outcomes && (outcomes.get(quote.supplier_company_id) || { eligible: 0, onTime: 0, metric: 'N/A' }),
                historyUrl: organization && `/contractor/supplier-history?org=${organization}&supplier=${encodeURIComponent(quote.supplier_company_id)}`,
            })),
            quoteSelection,
            purchaseOrder,
            purchaseError: options.purchaseError,
        };
        res.status(options.status || 200);
        if (fragment) {
            return res.render('partials/rfq-items', { ...context, layout: false });
        }
        return res.render('rfq-detail', context);
    }

    async function conflict(req, res, outcome, fragment = false) {
        if (outcome === 'missing') return missing(res);
        req.rfq = await store.getRfq(req.user.user_id, req.rfq.rfq_id);
        if (!req.rfq) return missing(res);
        return detail(req, res, { status: 409, notice: outcome === 'locked' ? locked : stale, fragment });
    }

    router.get('/', async (req, res) => {
        res.render('rfq-list', { title: 'Requests for quotation', rfqs: await store.listRfqs(req.user.user_id) });
    });

    router.get('/new', async (req, res) => draftForm(res, { sites: await store.listSites(req.user.user_id) }));

    router.post('/', async (req, res) => {
        const sites = await store.listSites(req.user.user_id);
        const { values, errors, fields } = rfqInput(req.body, sites);
        if (Object.keys(errors).length) return draftForm(res, { sites, values, errors, status: 422 });
        const id = await store.addRfq(req.user.user_id, fields);
        if (!id) return draftForm(res, { sites: await store.listSites(req.user.user_id), values, errors: { jobsite_id: 'Choose an available jobsite.' }, status: 409 });
        res.redirect(303, `${listPath}/${id}`);
    });

    router.get('/:rfqId', (req, res) => detail(req, res));

    router.get('/:rfqId/edit', async (req, res) => {
        const rfq = req.rfq;
        if (rfq.status !== 'DRAFT') return conflict(req, res, 'locked');
        const values = {
            ...rfq,
            requested_delivery_start: dateInput(rfq.requested_delivery_start),
            requested_delivery_end: dateInput(rfq.requested_delivery_end),
        };
        return draftForm(res, { sites: await store.listSites(req.user.user_id), rfq, values });
    });

    router.post('/:rfqId/edit', async (req, res) => {
        const rfq = req.rfq;
        if (rfq.status !== 'DRAFT') return conflict(req, res, 'locked');
        const version = positiveId(req.body?.lock_version);
        if (rfq.lock_version !== version) return conflict(req, res, 'stale');
        const sites = await store.listSites(req.user.user_id);
        const { values, errors, fields } = rfqInput(req.body, sites);
        if (Object.keys(errors).length) return draftForm(res, { sites, rfq, values, errors, status: 422 });
        const outcome = await store.updateRfq(req.user.user_id, rfq.rfq_id, version, fields);
        if (outcome === 'organization') return draftForm(res, { sites, rfq, values, errors: { jobsite_id: 'Choose an assigned jobsite within this request’s organization.' }, status: 409 });
        if (outcome !== 'saved') return conflict(req, res, outcome);
        res.redirect(303, req.rfqPath);
    });

    router.post('/:rfqId/delete', async (req, res) => {
        const outcome = await store.deleteRfq(req.user.user_id, req.rfq.rfq_id, positiveId(req.body?.lock_version));
        if (outcome !== 'saved') return conflict(req, res, outcome);
        res.redirect(303, listPath);
    });

    router.post('/:rfqId/send', async (req, res) => {
        if (req.rfq.status !== 'DRAFT') return conflict(req, res, 'locked');
        const selected = [...new Set([req.body?.supplier ?? []].flat())];
        if (!selected.length || selected.some(id => typeof id !== 'string' || !/^[A-Z0-9]{8}$/.test(id))) {
            return detail(req, res, { status: 422, sendError: 'Choose at least one supplier from the list.', selected });
        }
        const outcome = await store.sendRfq(req.user.user_id, req.rfq.rfq_id, positiveId(req.body?.lock_version), selected);
        if (outcome.error) return detail(req, res, { status: 422, sendError: outcome.error, selected });
        if (outcome !== 'saved') return conflict(req, res, outcome);
        res.redirect(303, req.rfqPath);
    });

    router.post('/:rfqId/invitations/:invitationId/revoke', async (req, res) => {
        const id = positiveId(req.params.invitationId);
        if (!id || !await store.revokeInvitation(req.user.user_id, req.rfq.rfq_id, id)) {
            return detail(req, res, { status: 409, sendError: 'The invitation is no longer active for this RFQ.' });
        }
        return res.redirect(303, `${req.rfqPath}#sent-heading`);
    });

    async function viewQuote(req, res, status = 200, error, reason) {
        const quote = await quotes.getForBuyer(req.rfq.rfq_id, positiveId(req.params.versionId));
        if (!quote) return res.status(404).render('message', { title: 'Quotation not found' });
        return res.status(status).render('received-quote', { title: 'Supplier quotation', quote, rfqPath: req.rfqPath, error, reason });
    }

    router.get('/:rfqId/quotes/:versionId', (req, res) => viewQuote(req, res));

    router.post('/:rfqId/quotes/:versionId/select', async (req, res) => {
        const versionId = positiveId(req.params.versionId);
        const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
        if (!reason || [...reason].length > 500) return viewQuote(req, res, 422, 'Enter a selection reason of up to 500 characters.', reason);
        if (!versionId || !await quotes.select(req.user.user_id, req.rfq.rfq_id, versionId, reason)) {
            return viewQuote(req, res, 409, 'Review the latest available quote and confirm its charges before selecting it.', reason);
        }
        return res.redirect(303, `${req.rfqPath}#quotes-heading`);
    });

    router.post('/:rfqId/purchase-order', async (req, res) => {
        const revisionReason = typeof req.body?.revision_reason === 'string' ? req.body.revision_reason.trim() : '';
        if ([...revisionReason].length > 500) return detail(req, res, { status: 422, purchaseError: 'Use at most 500 characters for the revision reason.' });
        const outcome = await purchaseOrders.prepareDraft(req.user.user_id, req.rfq.rfq_id, positiveId(req.body?.quote_version_id), revisionReason);
        if (outcome.status === 'ready') return res.redirect(303, `/contractor/purchase-orders/${outcome.id}`);
        if (outcome.status === 'missing') return missing(res);
        const messages = {
            'selection-required': 'Select a supplier quotation before preparing a purchase order.',
            'selection-changed': 'Review and select the latest quote version before preparing the purchase order.',
            unavailable: 'The selected quotation is no longer available or has incomplete charges. Review the received quotes.',
            'response-pending': 'Wait for the supplier to respond to the issued revision before preparing another revision.',
            closed: 'A closed order cannot be revised.',
            'different-supplier': 'This purchase order has a fixed supplier. Select a new quotation from that supplier to revise it.',
            'same-version': 'Select a newer quotation before preparing a new revision.',
            forbidden: 'A Purchaser assigned to this jobsite must prepare the revision.',
        };
        return detail(req, res, { status: 409, purchaseError: messages[outcome.status] });
    });

    router.get('/:rfqId/items', (req, res) => detail(req, res, { fragment: true }));

    router.get('/:rfqId/items/:itemId/edit', (req, res) => {
        if (req.rfq.status !== 'DRAFT') return conflict(req, res, 'locked', true);
        return detail(req, res, { editId: req.itemId, fragment: true });
    });

    async function saveItem(req, res) {
        if (req.rfq.status !== 'DRAFT') return conflict(req, res, 'locked', true);
        const version = positiveId(req.body?.lock_version);
        const rfqId = req.rfq.rfq_id;
        if (req.itemId) {
            const item = (await store.listItems(rfqId)).find(row => row.rfq_item_id === req.itemId);
            if (!item) return missing(res);
            if (item.lock_version !== version) return conflict(req, res, 'stale', true);
        }
        const { values, errors, fields } = itemInput(req.body, await store.listUnits());
        if (Object.keys(errors).length) {
            return detail(req, res, { values, errors, editId: req.itemId, fragment: true, status: 422 });
        }
        const outcome = req.itemId
            ? await store.updateItem(req.user.user_id, rfqId, req.itemId, version, fields)
            : await store.addItem(req.user.user_id, rfqId, fields);
        if (outcome !== 'saved') return conflict(req, res, outcome, true);
        return itemSaved(req, res, req.itemId ? 'Material updated.' : 'Material added.');
    }

    function itemSaved(req, res, notice) {
        if (req.get('HX-Request') !== 'true') return res.redirect(303, `${req.rfqPath}#rfq-items`);
        return detail(req, res, { fragment: true, notice });
    }

    router.post('/:rfqId/items', saveItem);
    router.post('/:rfqId/items/:itemId/edit', saveItem);
    router.post('/:rfqId/items/:itemId/delete', async (req, res) => {
        const outcome = await store.deleteItem(req.user.user_id, req.rfq.rfq_id, req.itemId, positiveId(req.body?.lock_version));
        if (outcome !== 'saved') return conflict(req, res, outcome, true);
        return itemSaved(req, res, 'Material removed.');
    });

    return router;
}

module.exports = { createRfqRouter };
