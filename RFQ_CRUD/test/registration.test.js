const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { after, before, test } = require('node:test');
const { createApp } = require('../app');
const { createPool } = require('../db');

const suffix = randomBytes(5).toString('hex');
const email = name => `register-${name}-${suffix}@example.test`;
const password = `registration-${suffix}`;
let pool;
let server;

function request(path, { fields, cookie } = {}) {
    return fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        redirect: 'manual', method: fields ? 'POST' : 'GET',
        body: fields ? new URLSearchParams(fields) : undefined,
        headers: cookie ? { Cookie: cookie } : {},
    });
}

function registration(name, workspace) {
    return { email: email(name), display_name: 'Registration test', workspace_name: workspace, password, password_confirmation: password };
}

before(async () => {
    pool = createPool();
    assert.equal((await pool.query('SELECT DATABASE() AS name'))[0][0].name, 'buildsupply_assignment4');
    server = createApp(pool).listen(0, '127.0.0.1');
    await once(server, 'listening');
});

after(async () => {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    if (!pool) return;
    try {
        const [accounts] = await pool.execute('SELECT user_id, supplier_company_id FROM app_user WHERE email IN (?, ?, ?)',
            [email('contractor'), email('supplier'), email('invalid')]);
        for (const { user_id: id, supplier_company_id: company } of accounts) {
            const [sites] = await pool.execute('SELECT jobsite_id FROM buyer_jobsite WHERE buyer_id = ?', [id]);
            await pool.execute('DELETE FROM rfq WHERE created_by_user_id = ?', [id]);
            await pool.execute('DELETE FROM buyer_jobsite WHERE buyer_id = ?', [id]);
            await pool.execute('DELETE FROM jobsite_role WHERE user_id = ?', [id]);
            await pool.execute('DELETE j FROM organization_jobsite AS j JOIN buyer_organization AS o ON o.organization_id = j.organization_id WHERE o.owner_user_id = ?', [id]);
            await pool.execute('DELETE FROM organization_member WHERE user_id = ?', [id]);
            await pool.execute('DELETE FROM buyer_organization WHERE owner_user_id = ?', [id]);
            await pool.execute('DELETE FROM app_user WHERE user_id = ?', [id]);
            for (const site of sites) await pool.execute('DELETE FROM jobsite WHERE jobsite_id = ?', [site.jobsite_id]);
            if (company) {
                await pool.execute('DELETE FROM supplier_listing WHERE supplier_company_id = ?', [company]);
                await pool.execute('DELETE FROM supplier WHERE company_id = ?', [company]);
            }
        }
    } finally {
        await pool.end();
    }
});

test('registration validates account type and inputs without retaining passwords or partial accounts', async () => {
    assert.match(await (await request('/sign-in')).text(), /href="\/register"/);
    const choices = await (await request('/register')).text();
    assert.match(choices, /Register as Contractor/);
    assert.match(choices, /Register as Supplier/);
    assert.equal((await request('/register/operator', { fields: registration('invalid', 'Reserved') })).status, 404);
    const mismatch = await request('/register/supplier', { fields: { ...registration('invalid', 'Mismatch'), password_confirmation: 'different-password' } });
    assert.equal(mismatch.status, 422);
    const form = await mismatch.text();
    assert.match(form, /passwords must match/);
    assert(!form.includes(password));
    assert.equal((await request('/register/contractor', { fields: { ...registration('invalid', ''), email: 'invalid', password: 'short' } })).status, 422);
    assert.equal((await pool.execute('SELECT user_id FROM app_user WHERE email = ?', [email('invalid')]))[0].length, 0);
});

test('a new Contractor gets a private jobsite and can sign in and create an RFQ', async () => {
    const fields = registration('contractor', 'Riverside Renovation');
    const response = await request('/register/contractor', { fields: { ...fields, role: 'SUPPLIER', email: fields.email.toUpperCase() } });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/contractor');
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const [[account]] = await pool.execute('SELECT user_id, role, password_hash FROM app_user WHERE email = ?', [fields.email]);
    assert(account.user_id >= 4);
    assert.equal(account.role, 'CONTRACTOR');
    assert.notEqual(account.password_hash, password);
    const [sites] = await pool.execute(`SELECT j.jobsite_id, j.site_name FROM buyer_jobsite AS b JOIN jobsite AS j ON j.jobsite_id = b.jobsite_id
        WHERE b.buyer_id = ?`, [account.user_id]);
    assert.equal(sites.length, 1);
    const [site] = sites;
    assert.match(site.site_name, /^Riverside Renovation \([A-F0-9]+\)$/);
    assert.equal((await pool.execute('SELECT buyer_id FROM buyer_jobsite WHERE jobsite_id = ?', [site.jobsite_id]))[0].length, 1);
    assert.match(await (await request('/contractor/rfqs/new', { cookie })).text(), /Riverside Renovation/);
    assert.equal((await request('/contractor/rfqs', { cookie, fields: { jobsite_id: site.jobsite_id } })).status, 303);
    assert.equal((await request('/supplier', { cookie })).status, 403);
    assert.equal((await request('/register/supplier', { cookie, fields: registration('invalid', 'Blocked') })).status, 303);
    assert.equal((await request('/sign-out', { cookie, fields: {} })).status, 303);
    const login = await request('/sign-in', { fields: { email: fields.email, password } });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get('location'), '/contractor');
});

test('concurrent Supplier registration creates one company and never joins an existing one', async () => {
    const company = `Registration supplier ${suffix}`;
    const fields = { ...registration('supplier', company), supplier_company_id: 'DEMO0001', role: 'CONTRACTOR' };
    const attempts = await Promise.all([request('/register/supplier', { fields }), request('/register/supplier', { fields })]);
    assert.deepEqual(attempts.map(r => r.status).sort(), [303, 409]);
    const success = attempts.find(r => r.status === 303);
    assert.equal(success.headers.get('location'), '/supplier');
    const cookie = success.headers.get('set-cookie').split(';')[0];
    const [[account]] = await pool.execute('SELECT user_id, role, supplier_company_id FROM app_user WHERE email = ?', [fields.email]);
    assert(account.user_id >= 4);
    assert.equal(account.role, 'SUPPLIER');
    assert.notEqual(account.supplier_company_id, 'DEMO0001');
    const [companies] = await pool.execute('SELECT company_id FROM supplier WHERE supplier_name = ?', [company]);
    assert.deepEqual(companies, [{ company_id: account.supplier_company_id }]);
    assert.equal((await request('/supplier/shelf', { cookie, fields: { kind: 'SERVICE', title: 'Demo service', description: 'An owned listing.' } })).status, 303);
    assert.equal((await request('/contractor/rfqs', { cookie })).status, 403);
});
