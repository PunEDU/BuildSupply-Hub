const { validLocalDate } = require('./rfq-input');
const { scaled } = require('./decimal');

const decimal = /^(?:0|[1-9]\d{0,9})(?:\.\d{1,4})?$/;
const textField = (body, key) => typeof body?.[key] === 'string' ? body[key].trim() : '';

function quoteInput(body, items) {
    const values = Object.fromEntries(['freight', 'tax', 'tax_basis_text', 'valid_through',
        'promised_delivery_start', 'promised_delivery_end', 'other_charge', 'other_charge_label', 'commercial_terms'].map(name => [name, textField(body, name)]));
    const errors = {};
    for (const [key, label] of [['freight', 'freight'], ['tax', 'tax'], ['other_charge', 'other charge']]) {
        if (values[key] && !decimal.test(values[key])) errors[key] = `Enter a non-negative ${label} amount with up to four decimal places.`;
    }
    if ([...values.tax_basis_text].length > 255) errors.tax_basis_text = 'Use at most 255 characters for the tax basis.';
    if (Number(values.tax) > 0 && !values.tax_basis_text) errors.tax_basis_text = 'Describe the basis for the quoted tax amount.';
    if ([...values.other_charge_label].length > 255) errors.other_charge_label = 'Use at most 255 characters for the charge description.';
    if (Number(values.other_charge) > 0 && !values.other_charge_label) errors.other_charge_label = 'Describe the charge so it can be reviewed separately.';
    if ([...values.commercial_terms].length > 1000) errors.commercial_terms = 'Use at most 1,000 characters for the commercial terms.';
    const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (!validLocalDate(`${values.valid_through}T00:00`) || values.valid_through < today) {
        errors.valid_through = 'Enter a validity date on or after today (Asia/Taipei).';
    }
    const start = values.promised_delivery_start;
    const end = values.promised_delivery_end;
    if (!validLocalDate(start)) errors.promised_delivery_start = 'Enter the delivery start.';
    if (!validLocalDate(end) || (!errors.promised_delivery_start && end < start)) {
        errors.promised_delivery_end = 'Enter a delivery end on or after the start.';
    }

    const allowed = new Set();
    const lines = items.map(item => {
        const suffix = item.rfq_item_id;
        const fields = [`offered_specification_${suffix}`, `quantity_${suffix}`, `unit_price_${suffix}`, `discount_${suffix}`];
        fields.forEach(key => allowed.add(key));
        const [offered_specification, quoted_quantity, unit_price, discountText] = fields.map(key => textField(body, key));
        const discount = discountText || '0';
        const lineErrors = {};
        if (!offered_specification || [...offered_specification].length > 500) lineErrors.specification = 'Enter a specification of up to 500 characters.';
        if (!decimal.test(quoted_quantity) || Number(quoted_quantity) <= 0) lineErrors.quantity = 'Enter a positive quantity with up to four decimal places.';
        if (!decimal.test(unit_price)) lineErrors.price = 'Enter a non-negative unit price with up to four decimal places.';
        if (!decimal.test(discount) || (!lineErrors.quantity && !lineErrors.price && scaled(discount) * 10000n > scaled(quoted_quantity) * scaled(unit_price))) {
            lineErrors.discount = 'Enter a non-negative line discount that does not exceed its goods subtotal.';
        }
        if (Object.keys(lineErrors).length) errors.lines = 'Check the highlighted fields for each material.';
        return { ...item, offered_specification, quoted_quantity, unit_price, discount, lineErrors };
    });
    if (!items.length || Object.keys(body || {}).some(key => /^(offered_specification_|quantity_|unit_price_|discount_)/.test(key) && !allowed.has(key))) {
        errors.lines = 'Quote only the materials shown on this RFQ.';
    }
    return { values, lines, errors };
}

module.exports = { quoteInput };
