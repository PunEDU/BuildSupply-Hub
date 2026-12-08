const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { after, before, test } = require('node:test');
const { createApp } = require('../app');
const { hashPassword } = require('../accounts');
const { createPool } = require('../db');

const rfqs = '/contractor/rfqs';
const invitations = '/supplier/invitations';
const suffix = randomBytes(5).toString('hex');
const password = `workflow-${suffix}`;
let pool;
let server;
let siteId;
let unitId;
let buyer;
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
        body: data ? new URLSearchParams(data) : undefined,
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
    await pool.execute('INSERT INTO buyer_jobsite (buyer_id, jobsite_id) VALUES (?, ?)', [buyer.id, siteId]);
    for (const label of ['test-supplier-a', 'test-supplier-b']) {
        const companyId = randomBytes(4).toString('hex').toUpperCase();
        await pool.execute('INSERT INTO supplier (company_id, supplier_name) VALUES (?, ?)', [companyId, `${label}-${suffix}`]);
        suppliers.push({ companyId });
        suppliers[suppliers.length - 1] = await addUser(label, 'SUPPLIER', companyId);
    }
    server = createApp(pool).listen(0, '127.0.0.1');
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
            await pool.execute('DELETE FROM rfq_selection WHERE selected_by_user_id = ?', [buyer.id]);
            await pool.execute(`DELETE q FROM quote_version AS q JOIN invitation AS i ON i.invitation_id = q.invitation_id
                WHERE i.sent_by_user_id = ?`, [buyer.id]);
            await pool.execute('DELETE FROM invitation WHERE sent_by_user_id = ?', [buyer.id]);
            await pool.execute('DELETE FROM rfq WHERE created_by_user_id = ?', [buyer.id]);
            await pool.execute('DELETE FROM buyer_jobsite WHERE buyer_id = ?', [buyer.id]);
        }
        for (const user of users) await pool.execute('DELETE FROM app_user WHERE user_id = ?', [user.id]);
        for (const supplier of suppliers) await pool.execute('DELETE FROM supplier WHERE company_id = ?', [supplier.companyId]);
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
        base_version: 0, freight: '25.1250', tax: '0', tax_basis_text: 'Explicit zero tax for this example', valid_through: '2099-12-30',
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

    const alternative = { ...baseOffer, freight: '', [`offered_specification_${itemId}`]: 'Type II',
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

test('sign-out invalidates the existing session', async () => {
    const response = await call('/sign-out', { user: buyer, data: {} });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/sign-in');
    const withOldCookie = await call(rfqs, { user: buyer });
    assert.equal(withOldCookie.status, 303);
    assert.equal(withOldCookie.headers.get('location'), '/sign-in');
});
