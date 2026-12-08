const express = require('express');
const { positiveId } = require('../rfq-input');

function createPurchaseOrderRouter(orders) {
    const router = express.Router();

    router.get('/', async (req, res) => {
        res.render('purchase-order-list', { title: 'Purchase orders', orders: await orders.list(req.user.user_id) });
    });

    router.get('/:orderId', async (req, res) => {
        const id = positiveId(req.params.orderId);
        const order = id && await orders.get(req.user.user_id, id);
        if (!order) return res.status(404).render('message', { title: 'Purchase order not found' });
        return res.render('purchase-order-detail', { title: order.po_number, order });
    });

    return router;
}

module.exports = { createPurchaseOrderRouter };
