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
    assert.match(await (await call(invitedRfq, { user: supplierA })).text(), /Concrete/);
    assert.match(await (await call(invitations, { user: supplierA })).text(), new RegExp(invitedRfq));
    assert.equal((await call(invitedRfq, { user: supplierB })).status, 404);
    assert.doesNotMatch(await (await call(invitations, { user: supplierB })).text(), new RegExp(invitedRfq));
    assert.equal((await call(`${rfq}/delete`, { user: buyer, data: { lock_version: 2 } })).status, 409);
    assert.equal((await call(`${rfq}/items`, { user: buyer, data: { material_name: 'Sand' } })).status, 409);
});
