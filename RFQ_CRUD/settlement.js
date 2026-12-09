const { scaled, ratio } = require('./decimal');
const { cents, sum } = require('./payment-allocation');

function expectedHubFee(checkout) {
    return ratio(BigInt(checkout.goods_cents), scaled(checkout.hub_fee_rate, 6), 1000000n);
}

function capturePosting(checkout, evidence) {
    const amounts = cents(checkout);
    const gross = sum(amounts);
    if (evidence.checkoutReference !== checkout.provider_reference || evidence.currency !== checkout.currency_code ||
        evidence.gross !== gross || evidence.hubFee !== expectedHubFee(checkout) || evidence.processorFee < 0n ||
        evidence.supplierPayable < 0n || evidence.hubFee + evidence.processorFee + evidence.supplierPayable !== gross) return null;
    return { amounts, hubFee: evidence.hubFee, processorFee: evidence.processorFee, supplierPayable: evidence.supplierPayable };
}

function refundPosting(checkout, returned, evidence) {
    const amounts = cents(returned);
    const gross = sum(amounts);
    const hubFee = BigInt(returned.hub_fee_cents);
    if (evidence.checkoutReference !== checkout.provider_reference || evidence.returnReference !== returned.provider_reference ||
        evidence.currency !== checkout.currency_code || evidence.gross !== gross || gross <= 0n || hubFee < 0n || hubFee > amounts[0] || evidence.hubFee !== hubFee ||
        evidence.supplierAdjustment + hubFee !== gross) return null;
    return { amounts: amounts.map(value => -value), hubFee: -hubFee, supplierPayable: -evidence.supplierAdjustment };
}

module.exports = { capturePosting, expectedHubFee, refundPosting };
