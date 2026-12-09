const assert = require('node:assert/strict');
const { test } = require('node:test');
const { lineAmounts, portionAmounts } = require('../payment-allocation');
const { summarize } = require('../supplier-history-store');
const { capturePosting, refundPosting } = require('../settlement');

test('partial and multi-line allocations reconcile to the quoted gross cents without mixing the fee base with charges', () => {
    const lines = [
        { po_line_id: 1, quantity: '3.0000', line_total: '11.00550000' },
        { po_line_id: 2, quantity: '1.0000', line_total: '6.00680000' },
    ];
    const charges = { freight: '0.0040', tax: '0.0050', other_charge: '0.0070' };
    const first = lineAmounts(lines, charges, 1);
    const second = lineAmounts(lines, charges, 2);
    assert.deepEqual(first.map((amount, index) => amount + second[index]), [1701n, 1n, 0n, 1n]);
    const paid = [0n, 0n, 0n, 0n];
    for (const position of [10000n, 20000n, 30000n]) {
        const next = portionAmounts(first, 30000n, position, paid);
        next.forEach((amount, index) => { paid[index] += amount; });
    }
    assert.deepEqual(paid, first);

    const waived = lines.map(line => ({ ...line, line_total: '0.00000000' }));
    assert.deepEqual(lineAmounts(waived, { freight: '2.00', tax: '0.00', other_charge: '0.00' }, 1), [0n, 150n, 0n, 0n]);
});

test('supplier history uses eligible closure counts and applies its five-order percentage threshold', () => {
    const rows = ['ON_TIME', 'LATE', 'CLOSED_SHORT', 'ON_TIME', 'ON_TIME', 'CANCELLED', 'OPEN', 'OVERDUE', 'MISSING_EVIDENCE']
        .map((outcome_status, index) => ({ outcome_status, closed_at: '2026-12-08 10:00:00', open_disputes: index === 1 ? 2 : 0 }));
    assert.equal(summarize([]).metric, 'N/A');
    assert.equal(summarize(rows.slice(0, 4)).metric, 'Insufficient history');
    assert.deepEqual(summarize(rows), { eligible: 5, onTime: 3, latestClosure: '2026-12-08 10:00:00', metric: '60%',
        open: 1, overdue: 1, disputed: 1, cancelled: 1, missingEvidence: 1 });
});

test('settlement refuses mismatched checkout, split, currency and refund evidence', () => {
    const checkout = { provider_reference: 'attempt-1', currency_code: 'TWD', hub_fee_rate: '0.025000',
        goods_cents: '29700', freight_cents: '450', tax_cents: '150', other_cents: '300' };
    const payment = { checkoutReference: 'attempt-1', currency: 'TWD', gross: 30600n, hubFee: 743n,
        processorFee: 306n, supplierPayable: 29551n };
    const capture = capturePosting(checkout, payment);
    assert.deepEqual(capture, { amounts: [29700n, 450n, 150n, 300n], hubFee: 743n, processorFee: 306n, supplierPayable: 29551n });
    assert.equal(capturePosting(checkout, { ...payment, checkoutReference: 'attempt-2' }), null);
    assert.equal(capturePosting(checkout, { ...payment, currency: 'USD' }), null);
    assert.equal(capturePosting(checkout, { ...payment, gross: 30601n }), null);
    assert.equal(capturePosting(checkout, { ...payment, hubFee: 765n, supplierPayable: 29529n }), null);
    assert.equal(capturePosting(checkout, { ...payment, supplierPayable: 29550n }), null);

    const returned = { provider_reference: 'return-1', goods_cents: '9900', freight_cents: '150', tax_cents: '50',
        other_cents: '100', hub_fee_cents: '248' };
    const refund = { checkoutReference: 'attempt-1', returnReference: 'return-1', currency: 'TWD', gross: 10200n,
        hubFee: 248n, supplierAdjustment: 9952n };
    assert.deepEqual(refundPosting(checkout, returned, refund), { amounts: [-9900n, -150n, -50n, -100n], hubFee: -248n, supplierPayable: -9952n });
    assert.equal(refundPosting(checkout, returned, { ...refund, returnReference: 'return-2' }), null);
    assert.equal(refundPosting(checkout, returned, { ...refund, supplierAdjustment: 9951n }), null);
    assert.equal(refundPosting(checkout, { ...returned, goods_cents: '0', hub_fee_cents: '1' },
        { ...refund, gross: 300n, hubFee: 1n, supplierAdjustment: 299n }), null);
});
