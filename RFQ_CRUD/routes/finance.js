const express = require('express');
const { positiveId, readFields } = require('../rfq-input');

const requestKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const paymentMethods = [
    { id: 'card', label: 'Credit or debit card' },
    { id: 'bank-transfer', label: 'Bank transfer' },
    { id: 'mobile-wallet', label: 'Mobile wallet' },
];

function createFinanceRouters(finance) {
    const sandbox = express.Router();
    const supplier = express.Router();
    const operator = express.Router();

    sandbox.param('checkoutId', async (req, res, next, value) => {
        const id = positiveId(value);
        req.checkout = id && await finance.checkoutForPurchaser(req.user.user_id, id);
        if (!req.checkout || !finance.isDemo(req.checkout)) return res.status(404).render('message', { title: 'Demo checkout not found' });
        req.checkoutPath = `/payments/demo/${req.checkout.checkout_id}`;
        res.set('Cache-Control', 'no-store');
        next();
    });
    function showCheckout(req, res, status = 200, error) {
        return res.status(status).render('demo-checkout', { title: 'Demo checkout', checkout: req.checkout,
            checkoutPath: req.checkoutPath, pending: req.checkout.status === 'PENDING', paymentMethods, error });
    }
    sandbox.get('/:checkoutId', (req, res) => showCheckout(req, res));
    sandbox.post('/:checkoutId/method', (req, res) => {
        if (req.checkout.status !== 'PENDING') return showCheckout(req, res, 409, 'This checkout already has a provider result.');
        const { method } = readFields(req.body, ['method']);
        const selected = paymentMethods.find(option => option.id === method);
        if (!selected) return showCheckout(req, res, 422, 'Choose one of the listed payment methods.');
        return res.redirect(303, `${req.checkoutPath}/redirect/${selected.id}`);
    });
    sandbox.get('/:checkoutId/redirect/:method', (req, res) => {
        const method = paymentMethods.find(option => option.id === req.params.method);
        if (!method) return res.status(404).render('message', { title: 'Payment method not found' });
        if (req.checkout.status !== 'PENDING') return res.redirect(req.checkoutPath);
        return res.render('payment-destination', { title: method.label, method, checkoutPath: req.checkoutPath });
    });
    sandbox.post('/:checkoutId', async (req, res) => {
        const { decision } = readFields(req.body, ['decision']);
        if (!['confirm', 'fail'].includes(decision)) return res.status(422).render('message', { title: 'Choose a demo payment result' });
        const result = await finance.demoCheckout(req.user.user_id, req.checkout.checkout_id, decision === 'confirm');
        if (result.code !== 'saved') return showCheckout(req, res, 409, 'This checkout already has a provider result.');
        return res.redirect(303, `/contractor/purchase-orders/${result.orderId}#payments`);
    });

    supplier.get('/', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        res.render('supplier-payouts', { title: 'Supplier payments and payouts', payments: await finance.financialHistory({ supplierId: req.user.supplier_company_id }) });
    });

    operator.use((req, res, next) => {
        if (!req.user?.is_operator) return res.status(403).render('message', { title: 'Platform Operator access required' });
        res.set('Cache-Control', 'no-store');
        next();
    });
    async function view(res, status = 200, error) {
        const [ledger, payments] = await Promise.all([finance.ledger(), finance.financialHistory()]);
        return res.status(status).render('operator-finance', { title: 'Payment events and Hub fee ledger', ledger, payments, error });
    }
    operator.get('/', (_req, res) => view(res));
    operator.post('/checkout/:checkoutId', async (req, res) => {
        const checkoutId = positiveId(req.params.checkoutId);
        const { action, returned, key } = readFields(req.body, ['action', 'returned', 'key']);
        const returnId = positiveId(returned);
        const valid = action === 'PAYOUT_CONFIRMED' || (['REFUND_CONFIRMED', 'REFUND_FAILED'].includes(action) && returnId) ||
            (['DISPUTE_OPENED', 'DISPUTE_RESOLVED'].includes(action) && requestKey.test(key));
        if (!checkoutId || !valid) {
            return view(res, 422, 'Choose a valid settlement action.');
        }
        const result = await finance.demoSettlement(req.user.user_id, checkoutId, action, returnId, key);
        if (result.code === 'missing') return res.status(404).render('message', { title: 'Settlement record not found' });
        if (result.code === 'payout-on-hold') return view(res, 409, 'The unresolved payment dispute is holding this payout.');
        if (result.code !== 'saved') return view(res, 409, 'This settlement cannot be applied. Review its current state.');
        return res.redirect(303, '/operator/finance');
    });

    return { sandbox, supplier, operator };
}

module.exports = { createFinanceRouters };
