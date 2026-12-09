const { scaled, ratio } = require('./decimal');

const components = ['goods_cents', 'freight_cents', 'tax_cents', 'other_cents'];
const sum = values => values.reduce((total, value) => total + value, 0n);
const cents = row => components.map(key => BigInt(row[key] || 0));
const CENT_SCALE = 1000000n;

async function orderPricing(connection, revisionId) {
    const [lines] = await connection.execute(`SELECT line.po_line_id, line.quantity, line.line_total, line.unit_id, line.unit_price,
        line.offered_specification, line.discount, cost.freight, cost.tax, cost.other_charge, cost.delivered_total
        FROM priced_po_line AS line JOIN po_line AS stable ON stable.po_line_id = line.po_line_id
        JOIN po_cost AS cost ON cost.po_revision_id = line.po_revision_id
        WHERE line.po_revision_id = ? ORDER BY stable.line_no`, [revisionId]);
    return { lines, charges: lines[0] };
}

function lineAmounts(lines, orderCharges, lineId) {
    const netGoods = lines.map(line => scaled(line.line_total, 8));
    const goodsTotal = sum(netGoods);
    const subtotalCents = ratio(goodsTotal, 1n, CENT_SCALE);
    let cumulative = goodsTotal;
    let rounded = subtotalCents;
    const charges = ['freight', 'tax', 'other_charge'].map(key => {
        cumulative += scaled(orderCharges[key], 8);
        const next = ratio(cumulative, 1n, CENT_SCALE);
        const charge = next - rounded;
        rounded = next;
        return charge;
    });
    const weights = goodsTotal > 0n ? netGoods : lines.map(line => scaled(line.quantity));
    const index = lines.findIndex(line => line.po_line_id === lineId);
    const before = sum(weights.slice(0, index));
    const through = before + weights[index];
    const weightTotal = sum(weights);
    return [subtotalCents, ...charges].map(amount => ratio(amount, through, weightTotal) - ratio(amount, before, weightTotal));
}

function portionAmounts(whole, quantity, cumulativeQuantity, priorAmounts) {
    return whole.map((amount, index) => {
        const delta = ratio(amount, cumulativeQuantity, quantity) - priorAmounts[index];
        return delta > 0n ? delta : 0n;
    });
}

module.exports = { cents, sum, lineAmounts, portionAmounts, orderPricing };
