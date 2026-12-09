function scaled(value, places = 4) {
    const [whole, fraction = ''] = String(value).split('.');
    return BigInt(`${whole}${fraction.padEnd(places, '0')}`);
}

function formatScaled(value, places = 2) {
    value = BigInt(value);
    const digits = (value < 0n ? -value : value).toString().padStart(places + 1, '0');
    return `${value < 0n ? '-' : ''}${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

function ratio(amount, part, whole) {
    return (amount * part * 2n + whole) / (whole * 2n);
}

module.exports = { scaled, formatScaled, ratio };
