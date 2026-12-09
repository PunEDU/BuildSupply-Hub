const express = require('express');
const { positiveId, readFields, validLocalDate } = require('../rfq-input');

const messages = {
    stale: 'The order changed. Review the current revision before trying again.',
    approver: 'Choose a Purchase Approver assigned to this jobsite.',
    quote: 'The source quote must be current, available, and confirmed before issue.',
    basket: 'Resolve specification or unit differences before issuing this order.',
    limit: 'No confirmed provider limit covers this order in the selected environment and currency.',
    inactive: 'The supplier must acknowledge a purchase order before delivery can be recorded.',
    closed: 'This order has been closed.',
    quantity: 'The arrival would exceed the remaining quantity for this material.',
    correction: 'Only a current receipt without inspection decisions can be corrected.',
    'inspection-quantity': 'Choose an active receipt and stay within its uninspected quantity.',
    'pending-inspection': 'Finish inspecting all recorded arrivals before closing the order.',
    'short-closure': 'Confirm the short closure and give a reason for the unfulfilled quantity.',
    'received-lines': 'Goods have already arrived. Preserve their committed specifications, quantities in custody and allocated prices and charges.',
    'response-pending': 'The issued revision needs a supplier response before receiving can be closed.',
    'provider-unavailable': 'The payment provider is unavailable in this environment. Live issue and checkout require a contracted provider.',
    'payment-quantity': 'Choose an accepted quantity that is still available for checkout.',
    'payment-pending': 'Resolve the pending checkout for this material before starting another one.',
    'payment-zero': 'No payment is due for this quantity.',
    'refund-quantity': 'Choose a paid quantity that has not already been returned.',
    'refund-pending': 'Resolve the pending return for this payment before recording another one.',
    'refund-zero': 'This quantity rounds to zero in the quoted currency. Include enough returned quantity to request a refund of at least one cent.',
};

const quantity = /^\d{1,10}(?:\.\d{1,4})?$/;
const requestKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const taipeiNow = () => new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 16);

function createPurchaseOrderRouter(orders, commitments, delivery, finance, supplier = false) {
    const router = express.Router();
    const orderPath = supplier ? '/supplier/purchase-orders' : '/contractor/purchase-orders';
    const missing = res => res.status(404).render('message', { title: 'Purchase order not found' });
    router.param('orderId', async (req, res, next, value) => {
        const id = positiveId(value);
        req.order = id && (supplier ? await orders.getIssued(req.user.supplier_company_id, id) : await orders.get(req.user.user_id, id));
        if (!req.order) return missing(res);
        next();
    });

    router.get('/', async (req, res) => {
        const list = supplier ? await orders.listIssued(req.user.supplier_company_id) : await orders.list(req.user.user_id);
        res.render('purchase-order-list', { title: 'Purchase orders', orders: list, orderPath, supplier });
    });

    async function detail(req, res, { status = 200, error } = {}) {
        let order = req.order;
        const controls = supplier ? { canRespond: order.status === 'ISSUED', effective: await commitments.effectiveIssue(order.po_id) }
            : await commitments.controls(req.user.user_id, order);
        const differs = controls.effective && controls.effective.po_revision_id !== order.po_revision_id;
        const showEffective = differs && req.method === 'GET' && req.query.view === 'effective';
        if (showEffective) {
            order = await orders.getAcknowledged(order.po_id, controls.effective.po_revision_id);
            if (!order) return missing(res);
            Object.assign(controls, { canSubmit: false, canDecide: false, canIssue: false, canRespond: false, approval: null });
        }
        const canSeePayments = Boolean(controls.effective && (supplier || controls.canPurchase));
        const canStartCheckout = controls.canPurchase && controls.effective && finance.isDemo(controls.effective);
        const [fulfillment, payments, paymentPortions] = await Promise.all([
            delivery.snapshot(order.po_id, controls.effective, supplier),
            canSeePayments ? finance.financialHistory({ orderId: order.po_id, supplierId: supplier ? req.user.supplier_company_id : null }) : [],
            canStartCheckout ? finance.availablePortions(order.po_id) : [],
        ]);
        return res.status(status).render('purchase-order-detail', {
            title: order.po_number, order, orderPath, supplier, controls, error, fulfillment,
            canDeclare: supplier && Boolean(controls.effective) && !fulfillment.outcome,
            canReceive: controls.canReceive && Boolean(controls.effective) && !fulfillment.outcome,
            localNow: taipeiNow(), payments, paymentPortions, canSeePayments, canStartCheckout, differs, showEffective,
        });
    }

    function payment(action) {
        return async (req, res) => {
            const fields = readFields(req.body, ['issue', 'inspection', 'key', 'quantity', 'reason']);
            fields.issueId = positiveId(fields.issue);
            fields.inspectionId = positiveId(fields.inspection);
            const checkoutId = positiveId(req.params.checkoutId);
            if (!requestKey.test(fields.key) || !quantity.test(fields.quantity) || Number(fields.quantity) <= 0 ||
                (action === 'checkout' ? !fields.issueId || !fields.inspectionId : !checkoutId || !fields.reason || [...fields.reason].length > 500)) {
                return detail(req, res, { status: 422, error: 'Enter a positive quantity and give a reason for any return.' });
            }
            const orderId = req.order.po_id;
            const result = action === 'checkout' ? await finance.startCheckout(req.user.user_id, orderId, fields) :
                await finance.requestReturn(req.user.user_id, orderId, checkoutId, fields);
            if (result.code === 'missing') return missing(res);
            if (result.code === 'forbidden') return res.status(403).render('message', { title: 'A designated Purchaser must perform this action' });
            if (result.code !== 'saved') return detail(req, res, { status: 409, error: messages[result.code] });
            return res.redirect(303, action === 'checkout' ? `/payments/demo/${result.id}` : `${orderPath}/${orderId}#payments`);
        };
    }

    function deliver(action) {
        return async (req, res) => {
            const fields = readFields(req.body, ['issue', 'key', 'kind', 'occurred_at', 'note', 'line', 'quantity', 'corrects',
                'receipt', 'accepted', 'rejected', 'short']);
            const invalid = error => detail(req, res, { status: 422, error });
            fields.issueId = positiveId(fields.issue);
            if (!fields.issueId || [...fields.note].length > 500 || (action !== 'close' && !requestKey.test(fields.key))) {
                return invalid('Review the acknowledged revision and use at most 500 characters for the note.');
            }
            if (action === 'declare' || action === 'receive') {
                if (!validLocalDate(fields.occurred_at) || fields.occurred_at > taipeiNow()) {
                    return invalid('Enter the date and time in Asia/Taipei, up to the current time.');
                }
            }
            if (action === 'declare' && (!['PREPARING', 'DISPATCHED', 'DELAYED'].includes(fields.kind) || !fields.note)) {
                return invalid('Choose a shipment status and add a short update.');
            }
            if (action === 'receive') {
                fields.lineId = positiveId(fields.line);
                const correctsId = positiveId(fields.corrects);
                if (!fields.lineId || !quantity.test(fields.quantity) || Number(fields.quantity) <= 0 ||
                    (fields.corrects && (!correctsId || !fields.note))) return invalid('Choose a material and enter a positive quantity. Add a reason if correcting a receipt.');
                fields.corrects = correctsId;
            }
            if (action === 'inspect') {
                fields.receiptId = positiveId(fields.receipt);
                if (!fields.receiptId || !quantity.test(fields.accepted) || !quantity.test(fields.rejected) ||
                    !(Number(fields.accepted) || Number(fields.rejected)) || (Number(fields.rejected) && !fields.note)) {
                    return invalid('Enter quantities for this receipt and provide a reason for any rejection.');
                }
            }
            fields.short = fields.short === 'yes';
            const result = await delivery[action](req.user, req.order.po_id, fields);
            if (result === 'missing') return missing(res);
            if (result === 'forbidden') return res.status(403).render('message', { title: 'You cannot record delivery activity for this order' });
            if (result !== 'saved') return detail(req, res, { status: 409, error: messages[result] });
            return res.redirect(303, `${orderPath}/${req.order.po_id}#fulfillment`);
        };
    }

    function change(action) {
        return async (req, res) => {
            const { revision, approver, decision, reason } = readFields(req.body, ['revision', 'approver', 'decision', 'reason']);
            const revisionId = positiveId(revision);
            const orderId = req.order.po_id;
            if (!revisionId || [...reason].length > 500) return detail(req, res, { status: 422, error: 'Review the revision and use at most 500 characters.' });
            let result;
            if (action === 'submit') {
                if (!positiveId(approver)) return detail(req, res, { status: 422, error: messages.approver });
                result = await commitments.requestApproval(req.user.user_id, orderId, revisionId, positiveId(approver));
            } else if (action === 'decide') {
                if (!['APPROVED', 'REJECTED'].includes(decision) || !reason) return detail(req, res, { status: 422, error: 'Choose an approval decision and enter a reason.' });
                result = await commitments.decide(req.user.user_id, orderId, revisionId, decision, reason);
            } else if (action === 'issue') {
                result = await commitments.issue(req.user.user_id, orderId, revisionId);
            } else {
                if (!['ACCEPTED', 'DECLINED'].includes(decision)) return detail(req, res, { status: 422, error: 'Choose Acknowledge or Decline.' });
                result = await commitments.respond(req.user, orderId, revisionId, decision, reason);
            }
            if (result === 'missing') return missing(res);
            if (result === 'forbidden') return res.status(403).render('message', { title: 'You cannot perform this order action' });
            if (result !== 'saved') return detail(req, res, { status: 409, error: messages[result] });
            return res.redirect(303, `${orderPath}/${orderId}`);
        };
    }

    router.get('/:orderId', (req, res) => detail(req, res));
    if (supplier) {
        router.post('/:orderId/respond', change('respond'));
        router.post('/:orderId/shipment', deliver('declare'));
    }
    else {
        router.post('/:orderId/submit', change('submit'));
        router.post('/:orderId/decision', change('decide'));
        router.post('/:orderId/issue', change('issue'));
        router.post('/:orderId/receipt', deliver('receive'));
        router.post('/:orderId/inspection', deliver('inspect'));
        router.post('/:orderId/close', deliver('close'));
        router.post('/:orderId/checkout', payment('checkout'));
        router.post('/:orderId/payments/:checkoutId/return', payment('return'));
    }

    return router;
}

module.exports = { createPurchaseOrderRouter };
