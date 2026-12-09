const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes, randomUUID } = require('node:crypto');
const { after, before, test } = require('node:test');
const sharp = require('sharp');
const { createApp } = require('../app');
const { hashPassword } = require('../accounts');
const { createPool } = require('../db');
const { provisionOrganization } = require('../organization-store');

const rfqs = '/contractor/rfqs';
const invitations = '/supplier/invitations';
const suffix = randomBytes(5).toString('hex');
const password = `workflow-${suffix}`;
let pool;
let server;
let siteId;
let unitId;
let buyer;
let otherBuyer;
let receivingSiteId;
let testLimitId;
let testOperatorId;
const suppliers = [];
const users = [];

async function addUser(label, role, companyId = null) {
    const email = `${label}-${suffix}@example.test`;
    const [result] = await pool.execute(`INSERT INTO app_user (email, display_name, password_hash, role, supplier_company_id)
        VALUES (?, ?, ?, ?, ?)`, [email, label, await hashPassword(password), role, companyId]);
    const user = { id: result.insertId, email, companyId, label };
    users.push(user);
    return user;
}

async function call(path, { user, data, headers } = {}) {
    return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        redirect: 'manual',
        method: data ? 'POST' : 'GET',
        body: data instanceof FormData ? data : data ? new URLSearchParams(data) : undefined,
        headers: { ...(user?.cookie && { Cookie: user.cookie }), ...headers },
    });
}

before(async () => {
    pool = createPool();
    assert.equal((await pool.query('SELECT DATABASE() AS name'))[0][0].name, 'buildsupply_assignment4',
        'Run tests against the dedicated local review database.');
    [[{ jobsite_id: siteId }]] = await pool.query('SELECT jobsite_id FROM jobsite ORDER BY jobsite_id LIMIT 1');
    [[{ unit_id: unitId }]] = await pool.query('SELECT unit_id FROM unit ORDER BY unit_id LIMIT 1');
    buyer = await addUser('test-contractor', 'CONTRACTOR');
    otherBuyer = await addUser('other-contractor', 'CONTRACTOR');
    await pool.execute('INSERT INTO buyer_jobsite (buyer_id, jobsite_id) VALUES (?, ?), (?, ?)', [buyer.id, siteId, otherBuyer.id, siteId]);
    for (const label of ['test-supplier-a', 'test-supplier-b']) {
        const companyId = randomBytes(4).toString('hex').toUpperCase();
        await pool.execute('INSERT INTO supplier (company_id, supplier_name) VALUES (?, ?)', [companyId, `${label}-${suffix}`]);
        suppliers.push({ companyId });
        suppliers[suppliers.length - 1] = await addUser(label, 'SUPPLIER', companyId);
    }
    server = createApp(pool, { demoProvider: true }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    for (const user of users) {
        const login = await call('/sign-in', { data: { email: user.email, password } });
        assert.equal(login.status, 303);
        assert.equal(login.headers.get('location'), user.companyId ? '/supplier' : '/contractor');
        user.cookie = login.headers.get('set-cookie').split(';')[0];
    }
});

after(async () => {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (!pool) return;
    try {
        if (buyer) {
            await pool.execute('DELETE FROM supplier_rating WHERE buyer_user_id = ?', [buyer.id]);
            if (receivingSiteId) {
                for (const [table, join] of [
                    ['finance_ledger', 'JOIN finance_provider_event AS e ON e.event_id = target.event_id JOIN checkout_attempt AS a ON a.checkout_id = e.checkout_id'],
                    ['payment_dispute', 'JOIN checkout_attempt AS a ON a.checkout_id = target.checkout_id'],
                    ['finance_provider_event', 'JOIN checkout_attempt AS a ON a.checkout_id = target.checkout_id'],
                    ['paid_return', 'JOIN checkout_attempt AS a ON a.checkout_id = target.checkout_id'],
                ]) await pool.execute(`DELETE target FROM ${table} AS target ${join} JOIN po_issue AS i ON i.po_issue_id = a.po_issue_id
                    JOIN po_revision AS r ON r.po_revision_id = i.po_revision_id JOIN purchase_order AS o ON o.po_id = r.po_id WHERE o.jobsite_id = ?`, [receivingSiteId]);
                await pool.execute(`DELETE a FROM checkout_attempt AS a JOIN po_issue AS i ON i.po_issue_id = a.po_issue_id
                    JOIN po_revision AS r ON r.po_revision_id = i.po_revision_id JOIN purchase_order AS o ON o.po_id = r.po_id WHERE o.jobsite_id = ?`, [receivingSiteId]);
                await pool.execute(`DELETE p FROM po_outcome AS p JOIN purchase_order AS o ON o.po_id = p.po_id WHERE o.jobsite_id = ?`, [receivingSiteId]);
                await pool.execute(`DELETE d FROM inspection_decision AS d JOIN receipt_portion AS p ON p.receipt_portion_id = d.receipt_portion_id
                    JOIN po_line AS l ON l.po_line_id = p.po_line_id JOIN purchase_order AS o ON o.po_id = l.po_id WHERE o.jobsite_id = ?`, [receivingSiteId]);
                const [receipts] = await pool.execute(`SELECT p.receipt_portion_id FROM receipt_portion AS p JOIN po_line AS l ON l.po_line_id = p.po_line_id
                    JOIN purchase_order AS o ON o.po_id = l.po_id WHERE o.jobsite_id = ? ORDER BY p.receipt_portion_id DESC`, [receivingSiteId]);
                for (const receipt of receipts) await pool.execute('DELETE FROM receipt_portion WHERE receipt_portion_id = ?', [receipt.receipt_portion_id]);
                await pool.execute(`DELETE d FROM shipment_declaration AS d JOIN po_issue AS i ON i.po_issue_id = d.po_issue_id
                    JOIN po_revision AS r ON r.po_revision_id = i.po_revision_id JOIN purchase_order AS o ON o.po_id = r.po_id WHERE o.jobsite_id = ?`, [receivingSiteId]);
                for (const table of ['po_issue', 'po_approval', 'po_revision_change']) {
                    await pool.execute(`DELETE e FROM ${table} AS e JOIN po_revision AS r ON r.po_revision_id = e.po_revision_id
                        JOIN purchase_order AS o ON o.po_id = r.po_id WHERE o.jobsite_id = ?`, [receivingSiteId]);
                }
            }
            await pool.execute(`DELETE charge FROM po_revision_charge AS charge JOIN po_revision AS rev ON rev.po_revision_id = charge.po_revision_id
                JOIN purchase_order AS o ON o.po_id = rev.po_id WHERE o.created_by_user_id = ?`, [buyer.id]);
            await pool.execute(`DELETE l FROM po_revision_line AS l JOIN po_revision AS rev ON rev.po_revision_id = l.po_revision_id
                JOIN purchase_order AS o ON o.po_id = rev.po_id WHERE o.created_by_user_id = ?`, [buyer.id]);
            await pool.execute('DELETE l FROM po_line AS l JOIN purchase_order AS o ON o.po_id = l.po_id WHERE o.created_by_user_id = ?', [buyer.id]);
            await pool.execute('DELETE rev FROM po_revision AS rev JOIN purchase_order AS o ON o.po_id = rev.po_id WHERE o.created_by_user_id = ?', [buyer.id]);
            await pool.execute('DELETE FROM purchase_order WHERE created_by_user_id = ?', [buyer.id]);
            await pool.execute('DELETE FROM rfq_selection WHERE selected_by_user_id = ?', [buyer.id]);
            await pool.execute(`DELETE q FROM quote_version AS q JOIN invitation AS i ON i.invitation_id = q.invitation_id
                WHERE i.sent_by_user_id = ?`, [buyer.id]);
            await pool.execute('DELETE FROM invitation WHERE sent_by_user_id = ?', [buyer.id]);
            await pool.execute('DELETE FROM rfq WHERE created_by_user_id = ?', [buyer.id]);
            await pool.execute('DELETE FROM buyer_jobsite WHERE buyer_id = ?', [buyer.id]);
        }
        if (otherBuyer) {
            await pool.execute('DELETE FROM rfq WHERE created_by_user_id = ?', [otherBuyer.id]);
            await pool.execute('DELETE FROM buyer_jobsite WHERE buyer_id = ?', [otherBuyer.id]);
        }
        if (receivingSiteId) {
            await pool.execute('DELETE FROM jobsite_role WHERE jobsite_id = ?', [receivingSiteId]);
            await pool.execute('DELETE FROM organization_jobsite WHERE jobsite_id = ?', [receivingSiteId]);
            await pool.execute('DELETE m FROM organization_member AS m JOIN buyer_organization AS o ON o.organization_id = m.organization_id WHERE o.owner_user_id = ?', [buyer.id]);
            await pool.execute('DELETE FROM buyer_organization WHERE owner_user_id = ?', [buyer.id]);
            await pool.execute('DELETE FROM jobsite WHERE jobsite_id = ?', [receivingSiteId]);
        }
        if (testLimitId) await pool.execute('DELETE FROM provider_order_limit WHERE provider_limit_id = ?', [testLimitId]);
        if (testOperatorId) await pool.execute('DELETE FROM platform_operator WHERE user_id = ?', [testOperatorId]);
        for (const user of users) await pool.execute('DELETE FROM app_user WHERE user_id = ?', [user.id]);
        for (const supplier of suppliers) {
            await pool.execute('DELETE FROM supplier_listing WHERE supplier_company_id = ?', [supplier.companyId]);
            await pool.execute('DELETE FROM supplier WHERE company_id = ?', [supplier.companyId]);
        }
    } finally {
        await pool.end();
    }
});

async function createRfq(fields) {
    const response = await call(rfqs, { user: buyer, data: fields });
    assert.equal(response.status, 303);
    return response.headers.get('location');
}

const delivery = { requested_delivery_start: '2026-12-18T09:00', requested_delivery_end: '2026-12-18T12:00' };
const sendFields = companies => new URLSearchParams([['lock_version', '1'], ...companies.map(id => ['supplier', id])]);

function queue(html, id) {
    const start = html.indexOf(`aria-labelledby="${id}"`);
    assert.notEqual(start, -1, `Dashboard queue ${id} exists`);
    return html.slice(start, html.indexOf('</section>', start));
}

test('sign-in and role menus guard the shared workspace', async () => {
    const anonymous = await call(rfqs);
    assert.equal(anonymous.status, 303);
    assert.equal(anonymous.headers.get('location'), '/sign-in');
    assert.equal((await call('/sign-in', { data: { email: buyer.email, password: 'invalid' } })).status, 401);
    assert.equal((await call(rfqs, { user: suppliers[0] })).status, 403);
    assert.equal((await call(invitations, { user: buyer })).status, 403);
    assert.match(await (await call('/contractor', { user: buyer })).text(), /href="\/contractor\/rfqs"/);
    assert.match(await (await call('/supplier', { user: suppliers[0] })).text(), /href="\/supplier\/invitations"/);
});

test('sending requires complete draft data and creates one private invitation', async () => {
    const [supplierA, supplierB] = suppliers;
    const empty = await createRfq({});
    assert(queue(await (await call('/contractor', { user: buyer })).text(), 'draft-rfqs').includes(`href="${empty}"`));
    const incomplete = await call(`${empty}/send`, { user: buyer, data: sendFields([supplierA.companyId]) });
    assert.equal(incomplete.status, 422);
    assert.match(await incomplete.text(), /Choose a jobsite/);

    const rfq = await createRfq({ ...delivery, jobsite_id: siteId, delivery_address_text: 'North gate' });
    const send = () => call(`${rfq}/send`, { user: buyer, data: sendFields([supplierA.companyId, supplierA.companyId]) });
    const noMaterials = await send();
    assert.equal(noMaterials.status, 422);
    assert.match(await noMaterials.text(), /Add at least one material/);
    await call(`${rfq}/items`, { user: buyer, data: { material_name: 'Concrete' } });
    const missingFields = await send();
    assert.equal(missingFields.status, 422);
    assert.match(await missingFields.text(), /material line 1/);

    const rfqId = Number(rfq.split('/').at(-1));
    const [[item]] = await pool.execute('SELECT rfq_item_id FROM rfq_item WHERE rfq_id = ?', [rfqId]);
    assert.equal((await call(`${rfq}/items/${item.rfq_item_id}/edit`, { user: buyer, data: {
        lock_version: 1, material_name: 'Concrete', specification_text: 'C30', requested_quantity: 10, unit_id: unitId,
    } })).status, 303);
    const submissions = await Promise.all([send(), send()]);
    assert.deepEqual(submissions.map(result => result.status).sort(), [303, 409]);
    const [rows] = await pool.execute('SELECT invitation_id FROM invitation WHERE rfq_id = ?', [rfqId]);
    assert.equal(rows.length, 1);
    const invitedRfq = `${invitations}/${rows[0].invitation_id}`;
    assert(queue(await (await call('/contractor', { user: buyer })).text(), 'awaiting-quotes').includes(`href="${rfq}"`));
    assert(queue(await (await call('/supplier', { user: supplierA })).text(), 'invitations-to-answer').includes(`href="${invitedRfq}"`));
    assert(!(await (await call('/supplier', { user: supplierB })).text()).includes(`href="${invitedRfq}"`));
    assert.match(await (await call(invitedRfq, { user: supplierA })).text(), /Concrete/);
    assert.match(await (await call(invitations, { user: supplierA })).text(), new RegExp(invitedRfq));
    assert.equal((await call(invitedRfq, { user: supplierB })).status, 404);
    assert.doesNotMatch(await (await call(invitations, { user: supplierB })).text(), new RegExp(invitedRfq));
    assert.equal((await call(`${rfq}/delete`, { user: buyer, data: { lock_version: 2 } })).status, 409);
    assert.equal((await call(`${rfq}/items`, { user: buyer, data: { material_name: 'Sand' } })).status, 409);
});

test('two suppliers submit private versioned quotes and the contractor compares complete costs and timing', async () => {
    const [supplierA, supplierB] = suppliers;
    const rfq = await createRfq({ ...delivery, jobsite_id: siteId });
    const rfqId = Number(rfq.split('/').at(-1));
    const material = { material_name: 'Portland cement', specification_text: 'Type I', requested_quantity: 10, unit_id: unitId };
    assert.equal((await call(`${rfq}/items`, { user: buyer, data: material })).status, 303);
    const [[item]] = await pool.execute('SELECT rfq_item_id FROM rfq_item WHERE rfq_id = ?', [rfqId]);
    const itemId = item.rfq_item_id;
    assert.equal((await call(`${rfq}/send`, { user: buyer, data: sendFields(suppliers.map(s => s.companyId)) })).status, 303);

    const [invited] = await pool.execute('SELECT invitation_id, supplier_company_id FROM invitation WHERE rfq_id = ?', [rfqId]);
    const offerPath = supplier => `${invitations}/${invited.find(row => row.supplier_company_id === supplier.companyId).invitation_id}/quote`;
    const aPath = offerPath(supplierA);
    const bPath = offerPath(supplierB);
    const form = await call(aPath, { user: supplierA });
    assert.equal(form.status, 200);
    assert.match(await form.text(), /Portland cement/);
    assert.equal((await call(aPath, { user: supplierB })).status, 404);

    const baseOffer = {
        base_version: 0, freight: '25.1250', tax: '0', other_charge: '0', tax_basis_text: 'Explicit zero tax for this example', valid_through: '2099-12-30',
        promised_delivery_start: delivery.requested_delivery_start, promised_delivery_end: delivery.requested_delivery_end,
        [`offered_specification_${itemId}`]: 'Type I', [`quantity_${itemId}`]: '10.0000', [`unit_price_${itemId}`]: '10.1234',
    };
    const invalid = await call(aPath, { user: supplierA, data: { ...baseOffer, [`quantity_${itemId}`]: '0' } });
    assert.equal(invalid.status, 422);
    assert.match(await invalid.text(), /positive quantity/);
    const submitted = await call(aPath, { user: supplierA, data: baseOffer });
    assert.equal(submitted.status, 303);
    const inviteUrl = submitted.headers.get('location');
    const supplierDashboard = await (await call('/supplier', { user: supplierA })).text();
    assert(queue(supplierDashboard, 'submitted-quotes').includes(`href="${inviteUrl}"`));
    assert(!queue(supplierDashboard, 'invitations-to-answer').includes(`href="${inviteUrl}"`));
    const contractorDashboard = await (await call('/contractor', { user: buyer })).text();
    assert(queue(contractorDashboard, 'ready-to-review').includes(`href="${rfq}#quotes-heading"`));
    assert(!queue(contractorDashboard, 'awaiting-quotes').includes(`href="${rfq}"`));
    assert.equal((await call(aPath, { user: supplierA, data: baseOffer })).status, 409);
    const revision = { ...baseOffer, base_version: 1, [`unit_price_${itemId}`]: '11.1234' };
    assert.equal((await call(aPath, { user: supplierA, data: revision })).status, 303);
    const history = await (await call(submitted.headers.get('location'), { user: supplierA })).text();
    assert.match(history, /Version 1/);
    assert.match(history, /Version 2/);

    const alternative = { ...baseOffer, other_charge: '', [`offered_specification_${itemId}`]: 'Type II',
        promised_delivery_start: '2026-12-18T13:00', promised_delivery_end: '2026-12-18T14:00' };
    assert.equal((await call(bPath, { user: supplierB, data: alternative })).status, 303);
    const detail = await (await call(rfq, { user: buyer })).text();
    assert.match(detail, /Received quotes/);
    assert.match(detail, /TWD 136\.36/);
    assert.match(detail, /TWD 0\.00/);
    assert.match(detail, /Incomplete costs/);
    assert.match(detail, /Outside the requested delivery window/);
    assert.match(detail, /An offered specification or quantity differs from the request/);
    assert.doesNotMatch(detail, /TWD 126\.36/);

    const [versions] = await pool.execute(`SELECT q.quote_version_id, q.version_no, i.supplier_company_id
        FROM quote_version AS q JOIN invitation AS i ON i.invitation_id = q.invitation_id WHERE i.rfq_id = ?`, [rfqId]);
    const reviewPath = (supplier, version) => `${rfq}/quotes/${versions.find(row =>
        row.supplier_company_id === supplier.companyId && row.version_no === version).quote_version_id}`;
    const latestA = reviewPath(supplierA, 2);
    assert.match(await (await call(latestA, { user: buyer })).text(), /11\.1234/);
    assert.equal((await call(`${reviewPath(supplierA, 1)}/select`, { user: buyer, data: { reason: 'Old offer' } })).status, 409);
    assert.equal((await call(`${reviewPath(supplierB, 1)}/select`, { user: buyer, data: { reason: 'Incomplete offer' } })).status, 409);
    assert.equal((await call(`${latestA}/select`, { user: buyer, data: { reason: '' } })).status, 422);
    assert.equal((await call(`${latestA}/select`, { user: buyer, data: { reason: 'Complete cost and on-time delivery' } })).status, 303);
    assert.match(await (await call(rfq, { user: buyer })).text(), /Complete cost and on-time delivery/);
    assert(queue(await (await call('/contractor', { user: buyer })).text(), 'selected-quotes').includes(`href="${latestA}"`));
    assert.equal((await call(aPath, { user: supplierA, data: { ...revision, base_version: 2 } })).status, 303);
    assert.match(await (await call(rfq, { user: buyer })).text(), /The supplier has submitted a newer version/);

    await pool.execute(`UPDATE invitation SET expires_at = DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 SECOND)
        WHERE rfq_id = ? AND supplier_company_id = ?`, [rfqId, supplierB.companyId]);
    assert.equal((await call(bPath, { user: supplierB, data: { ...alternative, base_version: 1 } })).status, 404);
    const archivePath = bPath.replace(/\/quote$/, '/history');
    assert(queue(await (await call('/supplier', { user: supplierB })).text(), 'submitted-quotes').includes(`href="${archivePath}"`));
    assert.match(await (await call(archivePath, { user: supplierB })).text(), /Version 1/);
    assert.equal((await call(archivePath, { user: supplierA })).status, 404);
});

test('the contractor creates one PO draft from the current selection and preserves its exact quote snapshot', async () => {
    const supplier = suppliers[0];
    const rfq = await createRfq({ ...delivery, jobsite_id: siteId, delivery_address_text: 'South gate' });
    const rfqId = Number(rfq.split('/').at(-1));
    const prepareUrl = `${rfq}/purchase-order`;
    const prepare = version => call(prepareUrl, { user: buyer, data: { quote_version_id: version } });
    assert.equal((await prepare(1)).status, 409);
    assert.equal((await call(`${rfq}/items`, { user: buyer, data: {
        material_name: 'Grout', specification_text: 'Non-shrink grout', requested_quantity: '2.5', unit_id: unitId,
    } })).status, 303);
    assert.equal((await call(`${rfq}/send`, { user: buyer, data: sendFields([supplier.companyId]) })).status, 303);
    const [[item]] = await pool.execute('SELECT rfq_item_id FROM rfq_item WHERE rfq_id = ?', [rfqId]);
    const [[invitation]] = await pool.execute('SELECT invitation_id FROM invitation WHERE rfq_id = ?', [rfqId]);
    const quoteUrl = `${invitations}/${invitation.invitation_id}/quote`;
    const priceField = `unit_price_${item.rfq_item_id}`;
    const terms = {
        valid_through: '2099-01-01', promised_delivery_start: delivery.requested_delivery_start,
        promised_delivery_end: delivery.requested_delivery_end, freight: '5', tax: '0', other_charge: '0', tax_basis_text: 'Zero tax',
        [`offered_specification_${item.rfq_item_id}`]: 'Non-shrink grout', [`quantity_${item.rfq_item_id}`]: '2.5',
    };
    async function submit(base, price) {
        const response = await call(quoteUrl, { user: supplier, data: { ...terms, base_version: base, [priceField]: price } });
        assert.equal(response.status, 303);
        const [[latest]] = await pool.execute('SELECT quote_version_id FROM quote_version WHERE invitation_id = ? ORDER BY version_no DESC LIMIT 1', [invitation.invitation_id]);
        return latest.quote_version_id;
    }
    const select = (version, reason) => call(`${rfq}/quotes/${version}/select`, { user: buyer, data: { reason } });
    const first = await submit(0, '10');
    assert.equal((await select(first, 'Original offer')).status, 303);
    const selected = await submit(1, '12.34');
    const stale = await prepare(first);
    assert.equal(stale.status, 409);
    assert.match(await stale.text(), /select the latest quote version/);
    assert.equal((await select(selected, 'Verified price and delivery')).status, 303);

    const attempts = await Promise.all([prepare(selected), prepare(selected)]);
    assert.deepEqual(attempts.map(response => response.status), [303, 303]);
    const orderUrl = attempts[0].headers.get('location');
    assert.equal(attempts[1].headers.get('location'), orderUrl);
    const [orders] = await pool.execute('SELECT o.status, v.quote_version_id, v.selection_reason FROM purchase_order AS o JOIN po_revision AS v ON v.po_id = o.po_id WHERE o.rfq_id = ?', [rfqId]);
    assert.deepEqual(orders, [{ status: 'DRAFT', quote_version_id: selected, selection_reason: 'Verified price and delivery' }]);

    const poHtml = await (await call(orderUrl, { user: buyer })).text();
    assert.match(poHtml, /DRAFT/);
    assert.match(poHtml, /Quote version 2/);
    assert.match(poHtml, /South gate/);
    assert.match(poHtml, /Non-shrink grout/);
    assert.match(poHtml, /2\.5000/);
    assert.match(poHtml, /TWD 35\.85/);
    const draftNumber = poHtml.match(/PO-[A-F0-9]{16}/)[0];
    const invalidRating = await call('/contractor/supplier-ratings', { user: buyer, data: {
        supplier_company_id: supplier.companyId, jobsite_id: siteId, purchase_reference: draftNumber,
        completed_on: new Date().toISOString().slice(0, 10), score: 5, recommendation: 'PREFER',
    } });
    assert.equal(invalidRating.status, 422);
    assert.match(await invalidRating.text(), /purchase order is still a draft/);
    assert(poHtml.includes(`href="${rfq}/quotes/${selected}"`));
    assert(queue(await (await call('/contractor', { user: buyer })).text(), 'selected-quotes').includes(`href="${orderUrl}"`));
    assert((await (await call('/contractor/purchase-orders', { user: buyer })).text()).includes(`href="${orderUrl}"`));
    assert.equal((await call(orderUrl, { user: supplier })).status, 403);
    assert.equal((await call(orderUrl, { user: otherBuyer })).status, 404);
    assert.equal((await call(prepareUrl, { user: otherBuyer, data: { quote_version_id: selected } })).status, 404);
    assert(!(await (await call('/contractor/purchase-orders', { user: otherBuyer })).text()).includes(`href="${orderUrl}"`));

    const latest = await submit(2, '25.00');
    assert.equal((await select(latest, 'Newer offer')).status, 303);
    const unchanged = await (await call(orderUrl, { user: buyer })).text();
    assert.equal(unchanged, poHtml);
    assert((await (await call(rfq, { user: buyer })).text()).includes(`href="${orderUrl}"`));
});

test('the Supplier Shelf publishes goods and services while protecting listings owned by another company', async () => {
    const [a, b] = suppliers;
    const manage = '/supplier/shelf';
    const browse = '/contractor/shelf';
    const goods = { kind: 'GOODS', title: `Cement batch ${suffix}`, description: 'Type I Portland cement', unit_label: 'bag',
        indicative_price: '0', availability: 'Available this week' };
    const service = { kind: 'SERVICE', title: `Pump rental ${suffix}`, description: 'Concrete pump with an operator' };
    assert.equal((await call(manage, { user: buyer })).status, 403);
    assert.equal((await call(browse)).status, 303);
    const invalid = await call(manage, { user: a, data: { ...goods, indicative_price: '-1' } });
    assert.equal(invalid.status, 422);
    const first = await call(manage, { user: a, data: goods });
    const second = await call(manage, { user: b, data: service });
    assert.deepEqual([first.status, second.status], [303, 303]);
    const location = response => `${manage}/${response.headers.get('location').match(/#listing-(\d+)$/)[1]}`;
    const goodsPath = location(first);
    const servicePath = location(second);
    assert(!(await (await call(browse, { user: buyer })).text()).includes(goods.title));
    assert(!(await (await call(manage, { user: b })).text()).includes(goods.title));
    assert.equal((await call(`${goodsPath}/edit`, { user: b })).status, 404);
    const publish = { action: 'publish', lock_version: 1 };
    assert.equal((await call(`${goodsPath}/visibility`, { user: b, data: publish })).status, 404);
    assert.equal((await call(`${goodsPath}/visibility`, { user: a, data: publish })).status, 303);
    assert.equal((await call(`${servicePath}/visibility`, { user: b, data: publish })).status, 303);
    const catalog = await (await call(browse, { user: buyer })).text();
    assert(catalog.includes(goods.title) && catalog.includes(service.title));
    assert.match(catalog, /TWD 0\.00 per bag/);
    assert.match(catalog, /On request/);
    assert.equal((await call(`${goodsPath}/delete`, { user: a, data: { lock_version: 2 } })).status, 409);

    assert.equal((await call(`${goodsPath}/edit`, { user: a, data: { ...goods, lock_version: 2, indicative_price: '99.95' } })).status, 303);
    assert.equal((await call(`${goodsPath}/edit`, { user: a, data: { ...goods, lock_version: 2 } })).status, 409);
    assert.match(await (await call(browse, { user: buyer })).text(), /TWD 99\.95 per bag/);
    assert.equal((await call(`${goodsPath}/visibility`, { user: a, data: { action: 'unpublish', lock_version: 3 } })).status, 303);
    assert(!(await (await call(browse, { user: buyer })).text()).includes(goods.title));
    assert.equal((await call(`${goodsPath}/delete`, { user: a, data: { lock_version: 4 } })).status, 303);
    assert.equal((await call(`${goodsPath}/edit`, { user: a })).status, 404);
});

test('Shelf image uploads follow listing ownership, publication, and version changes', async () => {
    const [owner, otherSupplier] = suppliers;
    const shelf = '/supplier/shelf';
    const catalog = '/contractor/shelf';
    const listing = { kind: 'GOODS', title: `Uploaded image ${suffix}`, description: 'Galvanized fasteners' };
    const picture = (background, format) => sharp({ create: { width: 32, height: 24, channels: 3, background } })
        .toFormat(format).toBuffer();
    const first = await picture('#ba7b10', 'png');
    const second = await picture('#188760', 'jpeg');
    function upload(bytes, extra = {}) {
        const form = new FormData();
        for (const [key, value] of Object.entries({ ...listing, ...extra })) form.set(key, value);
        form.set('image', new Blob([bytes], { type: 'image/png' }), 'fasteners.png');
        return form;
    }

    const tooLarge = await call(shelf, { user: owner, data: upload(Buffer.alloc(5 * 1024 * 1024 + 1)) });
    assert.equal(tooLarge.status, 413);
    assert.match(await tooLarge.text(), /5 MB or smaller/);
    const invalid = await call(shelf, { user: owner, data: upload(first.subarray(0, 20)) });
    assert.equal(invalid.status, 422);
    assert.match(await invalid.text(), /Choose a valid JPEG/);
    assert(!(await (await call(shelf, { user: owner })).text()).includes(listing.title));

    const saved = await call(shelf, { user: owner, data: upload(first) });
    assert.equal(saved.status, 303);
    const id = saved.headers.get('location').match(/#listing-(\d+)$/)[1];
    const path = `${shelf}/${id}`;
    const image = `/shelf/images/${id}`;
    const ownerImage = await call(image, { user: owner });
    assert.equal(ownerImage.status, 200);
    assert.equal(ownerImage.headers.get('content-type'), 'image/webp');
    assert.equal(ownerImage.headers.get('cache-control'), 'private, no-store');
    const original = await ownerImage.arrayBuffer();
    assert.equal((await call(image, { user: buyer })).status, 404);
    assert.equal((await call(image, { user: otherSupplier })).status, 404);
    assert.equal((await call(image)).status, 404);
    assert.equal((await call(`${path}/edit`, { user: otherSupplier, data: upload(second, { lock_version: 1 }) })).status, 404);
    assert.equal((await call(`${path}/visibility`, { user: owner, data: { action: 'publish', lock_version: 1 } })).status, 303);
    assert((await (await call(catalog, { user: buyer })).text()).includes(`src="${image}"`));
    assert.deepEqual(await (await call(image, { user: buyer })).arrayBuffer(), original);

    assert.equal((await call(`${path}/edit`, { user: owner, data: upload(second, { lock_version: 1 }) })).status, 409);
    assert.equal((await call(`${path}/edit`, { user: owner, data: { ...listing, lock_version: 2 } })).status, 303);
    assert.deepEqual(await (await call(image, { user: buyer })).arrayBuffer(), original);
    assert.equal((await call(`${path}/edit`, { user: owner, data: upload(second, { lock_version: 3 }) })).status, 303);
    assert.notDeepEqual(await (await call(image, { user: buyer })).arrayBuffer(), original);
    assert.equal((await call(`${path}/visibility`, { user: owner, data: { action: 'unpublish', lock_version: 4 } })).status, 303);
    assert.equal((await call(image, { user: buyer })).status, 404);
    assert.equal((await call(`${path}/delete`, { user: owner, data: { lock_version: 5 } })).status, 303);
    assert.equal((await call(image, { user: owner })).status, 404);
});

test('scoped purchasing runs through quote terms, revision approval, receiving, checkout, refunds, payouts and private history', async () => {
    const [supplier, competingSupplier] = suppliers;
    const [site] = await pool.execute('INSERT INTO jobsite (site_name) VALUES (?)', [`Private receiving site ${suffix}`]);
    receivingSiteId = site.insertId;
    await pool.execute('INSERT INTO buyer_jobsite (buyer_id, jobsite_id) VALUES (?, ?)', [buyer.id, receivingSiteId]);
    await provisionOrganization(pool, buyer.id, `Test organization ${suffix}`, receivingSiteId);
    await pool.execute('INSERT INTO buyer_jobsite (buyer_id, jobsite_id) VALUES (?, ?)', [otherBuyer.id, receivingSiteId]);
    const approver = await addUser('test-approver', 'CONTRACTOR');
    const receiver = await addUser('test-receiver', 'CONTRACTOR');
    const operator = await addUser('test-operator', 'CONTRACTOR');
    await pool.execute('INSERT INTO platform_operator (user_id) VALUES (?)', [operator.id]);
    testOperatorId = operator.id;
    async function check(path, user, data, status) {
        const response = await call(path, { user, data });
        if (response.status !== status) assert.fail(`${path}: expected ${status}, got ${response.status}\n${(await response.text()).slice(-2500)}`);
        return response;
    }
    for (const [member, capability] of [[approver, 'APPROVER'], [receiver, 'RECEIVER']]) {
        const signIn = await check('/sign-in', null, { email: member.email, password }, 303);
        member.cookie = signIn.headers.get('set-cookie').split(';')[0];
        await check('/contractor/organization/roles', buyer, { email: member.email, site: receivingSiteId, capability }, 303);
    }
    const operatorSignIn = await check('/sign-in', null, { email: operator.email, password }, 303);
    operator.cookie = operatorSignIn.headers.get('set-cookie').split(';')[0];
    await check('/contractor/organization/roles', otherBuyer, { email: otherBuyer.email, site: receivingSiteId, capability: 'APPROVER' }, 403);

    const [limit] = await pool.execute(`INSERT INTO provider_order_limit (provider_code, account_reference, currency_code, gross_order_limit,
        hub_fee_rate, valid_from, confirmed_at, evidence_reference, is_demo)
        VALUES ('TEST', ?, 'TWD', 2000, 0.025, UTC_TIMESTAMP(), UTC_TIMESTAMP(), ?, TRUE)`, [suffix, `Test limit ${suffix}`]);
    testLimitId = limit.insertId;
    const rfq = await createRfq({ ...delivery, jobsite_id: receivingSiteId });
    const rfqId = Number(rfq.split('/').at(-1));
    const privateLegacyDraft = await check(rfqs, otherBuyer, { ...delivery, jobsite_id: receivingSiteId }, 303);
    await check(privateLegacyDraft.headers.get('location'), buyer, null, 404);
    await check(rfq, otherBuyer, null, 404);
    await check(`${rfq}/items`, buyer, { material_name: 'Receiving test aggregate', specification_text: 'Grade A', requested_quantity: 100, unit_id: unitId }, 303);
    await check(`${rfq}/items`, buyer, { material_name: 'Reusable shipping pallet', specification_text: 'Standard pallet', requested_quantity: 2, unit_id: unitId }, 303);
    await check(`${rfq}/send`, buyer, sendFields(suppliers.map(user => user.companyId)), 303);
    const [[{ rfq_item_id: item }, { rfq_item_id: pallet }]] = await pool.execute('SELECT rfq_item_id FROM rfq_item WHERE rfq_id = ? ORDER BY line_no', [rfqId]);
    const [invited] = await pool.execute('SELECT invitation_id, supplier_company_id FROM invitation WHERE rfq_id = ?', [rfqId]);
    const ownInvitation = invited.find(row => row.supplier_company_id === supplier.companyId).invitation_id;
    const revoked = invited.find(row => row.supplier_company_id === competingSupplier.companyId).invitation_id;
    await check(`${invitations}/${revoked}`, competingSupplier, null, 200);
    await check(`${rfq}/invitations/${revoked}/revoke`, buyer, {}, 303);
    await check(`${invitations}/${revoked}`, competingSupplier, null, 404);

    async function newRevision(base, price, revisionReason = '', promised = delivery, palletQuantity = 2) {
        await check(`${invitations}/${ownInvitation}/quote`, supplier, {
            base_version: base, freight: '15', tax: '5', tax_basis_text: 'Quoted tax', valid_through: '2099-12-30',
            other_charge: '10', other_charge_label: 'Site gate handling', commercial_terms: 'Net 30 after inspection',
            promised_delivery_start: promised.requested_delivery_start, promised_delivery_end: promised.requested_delivery_end,
            [`offered_specification_${item}`]: 'Grade A', [`quantity_${item}`]: 100, [`unit_price_${item}`]: price, [`discount_${item}`]: 10,
            [`offered_specification_${pallet}`]: 'Standard pallet', [`quantity_${pallet}`]: palletQuantity, [`unit_price_${pallet}`]: 0,
        }, 303);
        const [[{ quote_version_id: version }]] = await pool.execute('SELECT quote_version_id FROM quote_version WHERE invitation_id = ? ORDER BY version_no DESC LIMIT 1', [ownInvitation]);
        await check(`${rfq}/quotes/${version}/select`, buyer, { reason: 'Reviewed quoted terms and promised arrival' }, 303);
        const result = await check(`${rfq}/purchase-order`, buyer, { quote_version_id: version, revision_reason: revisionReason }, 303);
        const path = result.headers.get('location');
        const [[{ po_revision_id: revision }]] = await pool.execute('SELECT po_revision_id FROM po_revision WHERE quote_version_id = ?', [version]);
        return { path, supplierPath: path.replace('/contractor/', '/supplier/'), revision };
    }

    async function approve({ path, revision }) {
        await check(`${path}/submit`, buyer, { revision, approver: buyer.id }, 409);
        await check(`${path}/submit`, buyer, { revision, approver: approver.id }, 303);
        await check(`${path}/decision`, buyer, { revision, decision: 'APPROVED', reason: 'Incorrect role' }, 403);
        await check(`${path}/decision`, approver, { revision, decision: 'APPROVED', reason: 'Verified scope, cost and timing' }, 303);
    }

    const high = await newRevision(0, 25);
    await approve(high);
    assert.match(await (await check(`${high.path}/issue`, buyer, { revision: high.revision }, 409)).text(), /No confirmed provider limit/);
    const original = await newRevision(1, 10, 'Supplier reduced price', {
        requested_delivery_start: '2026-01-01T09:00', requested_delivery_end: '2026-01-01T12:00',
    });
    const termsPage = await (await check(original.path, buyer, null, 200)).text();
    assert.match(termsPage, /Site gate handling/);
    assert.match(termsPage, /Net 30 after inspection/);
    assert.match(termsPage, /TWD 1020\.00/);
    await check(`${original.path}/issue`, buyer, { revision: high.revision }, 409);
    await check(`${original.path}/issue`, buyer, { revision: original.revision }, 409);
    await approve(original);
    await check(`${original.path}/issue`, buyer, { revision: original.revision }, 303);
    await check(original.supplierPath, competingSupplier, null, 404);
    await check(original.path, otherBuyer, null, 404);
    await check(original.path, receiver, null, 404);
    await check(`${original.supplierPath}/respond`, supplier, { revision: original.revision, decision: 'ACCEPTED' }, 303);

    const successor = await newRevision(2, 11, 'Proposed price revision');
    await approve(successor);
    await check(`${successor.path}/issue`, buyer, { revision: successor.revision }, 303);
    await check(`${successor.supplierPath}/respond`, supplier, { revision: successor.revision, decision: 'DECLINED', reason: 'Maintain agreed price' }, 303);
    const [[{ po_issue_id: issue }]] = await pool.execute('SELECT po_issue_id FROM po_issue WHERE po_revision_id = ?', [original.revision]);
    const [[{ po_line_id: line }, { po_line_id: palletLine }]] = await pool.execute(`SELECT line.po_line_id FROM po_revision_line AS line
        JOIN po_line AS stable ON stable.po_line_id = line.po_line_id WHERE line.po_revision_id = ? ORDER BY stable.line_no`, [original.revision]);
    const when = '2026-01-02T10:00';
    const shipment = { issue, key: randomUUID(), kind: 'DISPATCHED', occurred_at: when, note: 'First truck dispatched' };
    await check(`${original.supplierPath}/shipment`, supplier, shipment, 303);
    await check(`${original.supplierPath}/shipment`, supplier, shipment, 303);
    const deliveryPage = async () => (await check(original.path, receiver, null, 200)).text();
    let page = await deliveryPage();
    assert.match(page, /Effective order · Revision 2/);
    assert.match(await (await check(`${original.path}?view=effective`, buyer, null, 200)).text(), /TWD 1020\.00/);
    assert.equal(page.match(/First truck dispatched/g).length, 1);
    assert.match(page, /No arrivals recorded/);
    assert.match(page, /Record arrival/);
    await check(`${original.path}/receipt`, buyer, { issue, line, key: randomUUID(), quantity: 50, occurred_at: when }, 403);
    const arrival = { issue, line, key: randomUUID(), quantity: 59, occurred_at: when };
    await check(`${original.path}/receipt`, receiver, arrival, 303);
    await check(`${original.path}/receipt`, receiver, arrival, 303);
    const [[{ receipt_portion_id: firstReceipt }]] = await pool.execute('SELECT receipt_portion_id FROM receipt_portion WHERE request_key = ?', [arrival.key]);
    const correction = { ...arrival, key: randomUUID(), quantity: 60, corrects: firstReceipt, note: 'Corrected scale count' };
    await check(`${original.path}/receipt`, receiver, correction, 303);
    const [[{ receipt_portion_id: corrected }]] = await pool.execute('SELECT receipt_portion_id FROM receipt_portion WHERE request_key = ?', [correction.key]);
    page = await deliveryPage();
    assert.match(page, /<td>60\.0000<\/td><td>40\.0000<\/td>/);
    assert.match(page, new RegExp(`Corrects receipt ${firstReceipt}`));
    assert.match(page, /Superseded by a correction/);
    const inspect = { issue, receipt: corrected, key: randomUUID(), accepted: 40, rejected: 20, note: 'Damaged in transit' };
    await check(`${original.path}/inspection`, receiver, { ...inspect, accepted: 41 }, 409);
    await check(`${original.path}/inspection`, receiver, inspect, 303);
    await check(`${original.path}/inspection`, receiver, inspect, 303);
    assert.match(await deliveryPage(), /Accepted 40\.0000 · Rejected 20\.0000/);
    const [[{ inspection_id: inspection }]] = await pool.execute('SELECT inspection_id FROM inspection_decision WHERE request_key = ?', [inspect.key]);
    const startCheckout = { issue, inspection, key: randomUUID(), quantity: 30 };
    await check(`${original.path}/checkout`, buyer, { ...startCheckout, quantity: 41 }, 409);
    await check(`${original.path}/checkout`, receiver, startCheckout, 403);
    const opened = await check(`${original.path}/checkout`, buyer, startCheckout, 303);
    const failedPath = opened.headers.get('location');
    const failedId = Number(failedPath.split('/').at(-1));
    assert.equal((await check(`${original.path}/checkout`, buyer, startCheckout, 303)).headers.get('location'), failedPath);
    await check(failedPath, otherBuyer, null, 404);
    const checkoutPage = await (await check(failedPath, buyer, null, 200)).text();
    assert.match(checkoutPage, /TWD 306\.00/);
    assert.match(checkoutPage, /TWD 297\.00/);
    assert.match(checkoutPage, /Continue to payment/);
    for (const [method, label] of [['card', 'Credit or debit card'], ['bank-transfer', 'Bank transfer'], ['mobile-wallet', 'Mobile wallet']]) {
        const destination = `${failedPath}/redirect/${method}`;
        const redirect = await check(`${failedPath}/method`, buyer, { method }, 303);
        assert.equal(redirect.headers.get('location'), destination);
        const landing = await (await check(destination, buyer, null, 200)).text();
        assert(landing.includes(label));
        assert(landing.includes('Demo payment destination'));
        assert.doesNotMatch(landing, /<form[^>]+action="\/payments\/demo/);
        await check(destination, otherBuyer, null, 404);
    }
    await check(`${failedPath}/method`, buyer, { method: 'unsupported' }, 422);
    await check(`${failedPath}/redirect/unsupported`, buyer, null, 404);
    const [[redirected]] = await pool.execute(`SELECT a.status, f.buyer_paid_cents, f.hub_fee_cents FROM checkout_attempt AS a
        JOIN checkout_financial_position AS f ON f.checkout_id = a.checkout_id WHERE a.checkout_id = ?`, [failedId]);
    assert.deepEqual(redirected, { status: 'PENDING', buyer_paid_cents: '0', hub_fee_cents: '0' });
    await check(`${original.path}/checkout`, buyer, { ...startCheckout, quantity: 1, key: randomUUID() }, 409);
    await check(failedPath, buyer, { decision: 'fail' }, 303);
    await check(failedPath, buyer, { decision: 'fail' }, 303);
    await check(failedPath, buyer, { decision: 'confirm' }, 409);
    const [[failed]] = await pool.execute('SELECT buyer_paid_cents, hub_fee_cents, paid_out_cents FROM checkout_financial_position WHERE checkout_id = ?', [failedId]);
    assert.deepEqual(failed, { buyer_paid_cents: '0', hub_fee_cents: '0', paid_out_cents: '0' });

    const retry = await check(`${original.path}/checkout`, buyer, { ...startCheckout, key: randomUUID() }, 303);
    const paidPath = retry.headers.get('location');
    const paidId = Number(paidPath.split('/').at(-1));
    await check(paidPath, buyer, { decision: 'confirm' }, 303);
    await check(paidPath, buyer, { decision: 'confirm' }, 303);
    const pendingPayout = await (await check('/supplier/payouts', supplier, null, 200)).text();
    assert.match(pendingPayout, /Payout pending/);
    assert.match(pendingPayout, /TWD 295\.51/);
    assert.doesNotMatch(await (await check('/supplier/payouts', competingSupplier, null, 200)).text(), /Receiving test aggregate/);
    const settlementPath = `/operator/finance/checkout/${paidId}`;
    await check('/operator/finance', buyer, null, 403);
    await check(settlementPath, buyer, { action: 'PAYOUT_CONFIRMED' }, 403);
    const dispute = { action: 'DISPUTE_OPENED', key: randomUUID() };
    await check(settlementPath, buyer, dispute, 403);
    await check(settlementPath, operator, dispute, 303);
    await check(settlementPath, operator, dispute, 303);
    const heldPayout = await (await check('/supplier/payouts', supplier, null, 200)).text();
    assert.match(heldPayout, /Unresolved payment dispute/);
    assert.match(heldPayout, /Payout on hold/);
    assert.doesNotMatch(heldPayout, /Payout pending/);
    assert.doesNotMatch(await (await check('/supplier/payouts', competingSupplier, null, 200)).text(), /Unresolved payment dispute/);
    await check(settlementPath, operator, { action: 'PAYOUT_CONFIRMED' }, 409);
    const [[held]] = await pool.execute('SELECT buyer_paid_cents, hub_fee_cents, paid_out_cents FROM checkout_financial_position WHERE checkout_id = ?', [paidId]);
    assert.deepEqual(held, { buyer_paid_cents: '30600', hub_fee_cents: '743', paid_out_cents: '0' });
    await check(settlementPath, operator, { action: 'DISPUTE_RESOLVED', key: dispute.key }, 409);
    const resolution = { action: 'DISPUTE_RESOLVED', key: randomUUID() };
    await check(settlementPath, operator, resolution, 303);
    await check(settlementPath, operator, resolution, 303);
    const released = await (await check('/supplier/payouts', supplier, null, 200)).text();
    assert.match(released, /Resolved/);
    assert.match(released, /Payout pending/);
    await check(settlementPath, operator, { action: 'PAYOUT_CONFIRMED' }, 303);
    await check(settlementPath, operator, { action: 'PAYOUT_CONFIRMED' }, 303);

    const refundPath = `${original.path}/payments/${paidId}/return`;
    await check(refundPath, buyer, { key: randomUUID(), quantity: 31, reason: 'Excess return' }, 409);
    const requestReturn = { key: randomUUID(), quantity: 10, reason: 'Defect found after acceptance' };
    await check(refundPath, buyer, requestReturn, 303);
    await check(refundPath, buyer, requestReturn, 303);
    const [[{ return_id: returned }]] = await pool.execute('SELECT return_id FROM paid_return WHERE request_key = ?', [requestReturn.key]);
    const [[beforeRefund]] = await pool.execute('SELECT buyer_paid_cents, hub_fee_cents FROM checkout_financial_position WHERE checkout_id = ?', [paidId]);
    assert.deepEqual(beforeRefund, { buyer_paid_cents: '30600', hub_fee_cents: '743' });
    await check(settlementPath, operator, { action: 'REFUND_CONFIRMED', returned }, 303);
    await check(settlementPath, operator, { action: 'REFUND_CONFIRMED', returned }, 303);
    const [[afterRefund]] = await pool.execute(`SELECT buyer_paid_cents, retained_goods_cents, hub_fee_cents, processor_fee_cents, paid_out_cents,
        payout_balance_cents FROM checkout_financial_position WHERE checkout_id = ?`, [paidId]);
    assert.deepEqual(afterRefund, { buyer_paid_cents: '20400', retained_goods_cents: '19800', hub_fee_cents: '495', processor_fee_cents: '306',
        paid_out_cents: '29551', payout_balance_cents: '-9952' });
    const financePage = await (await check('/operator/finance', operator, null, 200)).text();
    assert.match(financePage, /PAYMENT_CONFIRMED/);
    assert.match(financePage, /REFUND_CONFIRMED/);
    assert.match(financePage, /TWD -2\.48/);

    const revisedPrice = await newRevision(3, 12, 'Attempted price change after receipt');
    await approve(revisedPrice);
    assert.match(await (await check(`${original.path}/issue`, buyer, { revision: revisedPrice.revision }, 409)).text(), /Goods have already arrived/);
    const revisedSchedule = await newRevision(4, 10, 'Updated deadline and reduced unreceived pallets', delivery, 1);
    await approve(revisedSchedule);
    await check(`${original.path}/issue`, buyer, { revision: revisedSchedule.revision }, 303);
    await check(`${original.supplierPath}/respond`, supplier, { revision: revisedSchedule.revision, decision: 'ACCEPTED' }, 303);
    const [[{ po_issue_id: currentIssue }]] = await pool.execute('SELECT po_issue_id FROM po_issue WHERE po_revision_id = ?', [revisedSchedule.revision]);
    await check(`${original.path}/receipt`, receiver, { ...arrival, key: randomUUID(), quantity: 1 }, 409);
    await check(`${original.path}/receipt`, receiver, { ...arrival, issue: currentIssue, key: randomUUID(), quantity: 71 }, 409);
    const replacement = { ...arrival, issue: currentIssue, key: randomUUID(), quantity: 70 };
    await check(`${original.path}/receipt`, receiver, replacement, 303);
    await check(`${original.path}/close`, receiver, { issue: currentIssue }, 409);
    const [[{ receipt_portion_id: secondReceipt }]] = await pool.execute('SELECT receipt_portion_id FROM receipt_portion WHERE request_key = ?', [replacement.key]);
    await check(`${original.path}/inspection`, receiver, { issue: currentIssue, receipt: secondReceipt, key: randomUUID(), accepted: 70, rejected: 0 }, 303);
    const palletReceipt = { ...arrival, line: palletLine, issue: currentIssue, key: randomUUID(), quantity: 1 };
    await check(`${original.path}/receipt`, receiver, palletReceipt, 303);
    const [[{ receipt_portion_id: palletReceiptId }]] = await pool.execute('SELECT receipt_portion_id FROM receipt_portion WHERE request_key = ?', [palletReceipt.key]);
    await check(`${original.path}/inspection`, receiver, { issue: currentIssue, receipt: palletReceiptId, key: randomUUID(), accepted: 1, rejected: 0 }, 303);
    await check(`${original.path}/close`, receiver, { issue: currentIssue }, 303);
    await check(`${original.path}/receipt`, receiver, { ...arrival, issue: currentIssue, key: randomUUID(), quantity: 1 }, 409);
    assert.match(await deliveryPage(), /COMPLETE/);
    const [[{ organization_id: org }]] = await pool.execute('SELECT organization_id FROM organization_jobsite WHERE jobsite_id = ?', [receivingSiteId]);
    const historyPath = `/contractor/supplier-history?org=${org}`;
    const history = await (await check(historyPath, buyer, null, 200)).text();
    assert.match(history, /Insufficient history/);
    assert.match(history, /0 on time out of 1 eligible closed orders/);
    assert.match(history, /Late against original promise/);
    assert.match(history, /Revision 5/);
    assert.doesNotMatch(history, /Unresolved payment disputes 0<\/a>/);
    await check(historyPath, otherBuyer, null, 404);
    await check(historyPath, supplier, null, 403);
    const compare = await (await check(rfq, buyer, null, 200)).text();
    assert.match(compare, /Private fulfilment history<\/a> · Insufficient history · 0 on time out of 1/);

    const closedDispute = { action: 'DISPUTE_OPENED', key: randomUUID() };
    await check(settlementPath, operator, closedDispute, 303);
    const disputedHistory = await (await check(historyPath, buyer, null, 200)).text();
    assert.match(disputedHistory, /Orders with unresolved payment disputes 1/);
    assert.match(disputedHistory, /Unresolved payment disputes 1<\/a>/);
    assert.match(disputedHistory, /0 on time out of 1 eligible closed orders/);
    assert.match(await (await check(rfq, buyer, null, 200)).text(), /Orders with unresolved payment disputes 1/);
    await check(historyPath, otherBuyer, null, 404);
    await check(settlementPath, operator, { action: 'DISPUTE_RESOLVED', key: randomUUID() }, 303);
    assert.doesNotMatch(await (await check(historyPath, buyer, null, 200)).text(), /Unresolved payment disputes 1<\/a>/);

    const poId = Number(original.path.split('/').at(-1));
    const [[{ closed_at: closedAt }]] = await pool.execute('SELECT closed_at FROM po_outcome WHERE po_id = ?', [poId]);
    await pool.execute('UPDATE po_outcome SET closed_at = UTC_TIMESTAMP() - INTERVAL 13 MONTH WHERE po_id = ?', [poId]);
    assert.match(await (await check(historyPath, buyer, null, 200)).text(), /0 on time out of 0 eligible closed orders/);
    await pool.execute('UPDATE po_outcome SET closed_at = ? WHERE po_id = ?', [closedAt, poId]);
    await pool.execute('UPDATE po_revision_line SET quantity = 120 WHERE po_revision_id = ? AND po_line_id = ?', [revisedSchedule.revision, line]);
    const incompleteEvidence = await (await check(historyPath, buyer, null, 200)).text();
    assert.match(incompleteEvidence, /Missing evidence 1/);
    assert.match(incompleteEvidence, /0 on time out of 0 eligible closed orders/);
    await pool.execute('UPDATE po_revision_line SET quantity = 100 WHERE po_revision_id = ? AND po_line_id = ?', [revisedSchedule.revision, line]);
    await check('/contractor/organization/roles/revoke', buyer, { user: receiver.id, site: receivingSiteId, capability: 'RECEIVER' }, 303);
    await check(original.path, receiver, null, 404);
});

test('the contractor privately rates completed purchases and sees the latest recommendation when inviting suppliers', async () => {
    const [a, b] = suppliers;
    const path = '/contractor/supplier-ratings';
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
    const older = { supplier_company_id: a.companyId, jobsite_id: siteId, purchase_reference: `DONE-${suffix}-1`,
        completed_on: yesterday, score: 5, recommendation: 'PREFER', notes: 'Delivered on the agreed day' };
    const newer = { ...older, purchase_reference: `DONE-${suffix}-2`, completed_on: today, score: 2,
        recommendation: 'AVOID', notes: 'Private delivery notes' };
    assert.equal((await call(path, { user: a })).status, 403);
    assert.equal((await call(path, { user: buyer, data: { ...older, score: 6 } })).status, 422);
    assert.equal((await call(path, { user: buyer, data: { ...older, completed_on: '2099-02-05' } })).status, 422);
    assert.equal((await call(path, { user: buyer, data: { ...older, jobsite_id: 4294967295 } })).status, 422);
    assert.equal((await call(path, { user: buyer, data: older })).status, 303);
    assert.equal((await call(path, { user: buyer, data: newer })).status, 303);
    const duplicate = await call(path, { user: buyer, data: newer });
    assert.equal(duplicate.status, 422);
    assert.match(await duplicate.text(), /already rated this supplier/);

    const page = await (await call(path, { user: buyer })).text();
    assert(page.includes(older.purchase_reference) && page.includes(newer.purchase_reference));
    assert.match(page, /2\/5 · Avoid/);
    assert(!(await (await call(path, { user: otherBuyer })).text()).includes(newer.notes));
    const [[rating]] = await pool.execute('SELECT rating_id FROM supplier_rating WHERE buyer_user_id = ? AND purchase_reference = ?',
        [buyer.id, newer.purchase_reference]);
    const edit = `${path}/${rating.rating_id}/edit`;
    assert.equal((await call(edit, { user: otherBuyer })).status, 404);
    assert.equal((await call(edit, { user: b })).status, 403);
    assert.equal((await call(edit, { user: otherBuyer, data: { ...newer, lock_version: 1 } })).status, 404);

    const rfq = await createRfq({});
    assert.match(await (await call(rfq, { user: buyer })).text(), /Your rating 2\/5 · Avoid/);
    const otherRfq = await call(rfqs, { user: otherBuyer, data: {} });
    const otherRfqPath = otherRfq.headers.get('location');
    try {
        assert.doesNotMatch(await (await call(otherRfqPath, { user: otherBuyer })).text(), /Your rating 2\/5 · Avoid/);
    } finally {
        await call(`${otherRfqPath}/delete`, { user: otherBuyer, data: { lock_version: 1 } });
    }

    const amended = { ...newer, recommendation: 'NEUTRAL', lock_version: 1 };
    assert.equal((await call(edit, { user: buyer, data: amended })).status, 303);
    assert.equal((await call(edit, { user: buyer, data: amended })).status, 409);
    assert.match(await (await call(rfq, { user: buyer })).text(), /Your rating 2\/5 · Neutral/);
    await pool.execute('DELETE FROM buyer_jobsite WHERE buyer_id = ? AND jobsite_id = ?', [buyer.id, siteId]);
    try {
        assert.equal((await call(edit, { user: buyer })).status, 404);
        assert.doesNotMatch(await (await call(rfq, { user: buyer })).text(), /Your rating 2\/5 · Neutral/);
    } finally {
        await pool.execute('INSERT INTO buyer_jobsite (buyer_id, jobsite_id) VALUES (?, ?)', [buyer.id, siteId]);
    }
});

test('sign-out invalidates the existing session', async () => {
    const response = await call('/sign-out', { user: buyer, data: {} });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/sign-in');
    const withOldCookie = await call(rfqs, { user: buyer });
    assert.equal(withOldCookie.status, 303);
    assert.equal(withOldCookie.headers.get('location'), '/sign-in');
});
