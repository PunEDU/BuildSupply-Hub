const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { engine } = require('express-handlebars');
const { createPool } = require('./db');
const { createRfqStore } = require('./rfq-store');
const { createRfqRouter } = require('./routes/rfqs');
const { createAccounts, requireRole } = require('./accounts');
const { createInvitationStore } = require('./invitation-store');
const { createInvitationRouter } = require('./routes/invitations');
const { createQuoteStore } = require('./quote-store');
const { createWorkspaces } = require('./routes/workspaces');
const { createPurchaseOrderStore } = require('./purchase-order-store');
const { createPurchaseOrderRouter } = require('./routes/purchase-orders');
const { createShelfStore } = require('./shelf-store');
const { createSupplierShelfRouter, serveShelfImage } = require('./routes/shelf');
const { createSupplierRatingsStore } = require('./supplier-ratings-store');
const { createSupplierRatingsRouter } = require('./routes/supplier-ratings');
const { createRegistrationRouter } = require('./routes/registration');
const { createOrganizationStore } = require('./organization-store');
const { createOrganizationRouter } = require('./routes/organization');
const { createOrderCommitments } = require('./order-commitments');
const { createDeliveryStore } = require('./delivery-store');
const { createSupplierHistoryStore } = require('./supplier-history-store');
const { createSupplierHistoryRouter } = require('./routes/supplier-history');
const { createFinanceStore } = require('./finance-store');
const { createFinanceRouters } = require('./routes/finance');
const { formatScaled } = require('./decimal');

function formatMoney(value) {
    const [whole, fraction = ''] = String(value).split('.');
    return `${whole}.${fraction.replace(/0+$/, '').padEnd(2, '0')}`;
}

function createApp(pool, { demoProvider = process.env.REVIEW_PAYMENT_MODE === 'DEMO' } = {}) {
    const app = express();
    app.disable('x-powered-by');
    app.engine('hbs', engine({ extname: '.hbs', helpers: {
        equal: (left, right) => String(left) === String(right),
        money: formatMoney,
        requestKey: () => randomUUID(),
        cents: value => formatScaled(value ?? 0),
    } }));
    app.set('view engine', 'hbs');
    app.set('views', path.join(__dirname, 'views'));

    app.use((req, res, next) => {
        const host = req.get('host');
        const origin = req.get('origin');
        if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host || '') ||
            (req.method === 'POST' && (req.get('sec-fetch-site') === 'cross-site' || (origin && origin !== `http://${host}`)))) {
            return res.sendStatus(403);
        }
        next();
    });
    app.use(express.urlencoded({ extended: false, limit: '16kb' }));
    app.use('/assets', express.static(path.join(__dirname, 'public')));
    app.get('/assets/bootstrap.css', (_req, res) => res.sendFile(require.resolve('bootstrap/dist/css/bootstrap.min.css')));
    app.get('/assets/htmx.js', (_req, res) => res.sendFile(path.join(
        path.dirname(require.resolve('htmx.org/package.json')), 'dist', 'htmx.min.js',
    )));
    const accounts = createAccounts(pool, { demoAdminEnabled: demoProvider });
    app.use(accounts.attachUser);
    app.get('/', (req, res) => res.redirect(req.demoAdmin && !req.demoActor ? '/admin' :
        req.user ? (req.user.role === 'CONTRACTOR' ? '/contractor' : '/supplier') : '/sign-in'));
    app.get('/sign-in', (req, res) => req.user ? res.redirect('/') : res.render('sign-in', { title: 'Sign in' }));
    app.post('/sign-in', accounts.signIn);
    app.post('/sign-out', accounts.signOut);
    app.get('/admin', accounts.demoWorkspaceList);
    app.post('/admin/workspace', accounts.switchDemoWorkspace);
    app.use('/register', createRegistrationRouter(accounts));
    const invitations = createInvitationStore(pool);
    const rfqs = createRfqStore(pool);
    const quotes = createQuoteStore(pool, invitations, rfqs);
    const purchaseOrders = createPurchaseOrderStore(pool, rfqs, quotes);
    const commitments = createOrderCommitments(pool, { demoProvider });
    const delivery = createDeliveryStore(pool, commitments);
    const finance = createFinanceStore(pool, commitments, { demoProvider });
    const financeRoutes = createFinanceRouters(finance);
    const history = createSupplierHistoryStore(pool);
    const shelf = createShelfStore(pool);
    const ratings = createSupplierRatingsStore(pool);
    const workspace = createWorkspaces(rfqs, invitations);
    app.get('/contractor', requireRole('CONTRACTOR'), workspace.contractor);
    app.get('/supplier', requireRole('SUPPLIER'), workspace.supplier);
    app.use('/contractor/rfqs', requireRole('CONTRACTOR'), createRfqRouter(rfqs, quotes, purchaseOrders, ratings, history));
    app.use('/contractor/purchase-orders', requireRole('CONTRACTOR'), createPurchaseOrderRouter(purchaseOrders, commitments, delivery, finance));
    app.use('/supplier/purchase-orders', requireRole('SUPPLIER'), createPurchaseOrderRouter(purchaseOrders, commitments, delivery, finance, true));
    app.use('/payments/demo', requireRole('CONTRACTOR'), financeRoutes.sandbox);
    app.use('/supplier/payouts', requireRole('SUPPLIER'), financeRoutes.supplier);
    app.use('/operator/finance', requireRole('CONTRACTOR'), financeRoutes.operator);
    app.use('/supplier/invitations', requireRole('SUPPLIER'), createInvitationRouter(invitations, quotes));
    app.use('/supplier/shelf', requireRole('SUPPLIER'), createSupplierShelfRouter(shelf));
    app.get('/shelf/images/:listingId', serveShelfImage(shelf));
    app.get('/contractor/shelf', requireRole('CONTRACTOR'), async (_req, res) => {
        res.render('contractor-shelf', { title: 'Supplier Shelf', listings: await shelf.listPublished() });
    });
    app.use('/contractor/supplier-ratings', requireRole('CONTRACTOR'), createSupplierRatingsRouter(ratings, rfqs));
    app.use('/contractor/supplier-history', requireRole('CONTRACTOR'), createSupplierHistoryRouter(history));
    app.use('/contractor/organization', requireRole('CONTRACTOR'), createOrganizationRouter(createOrganizationStore(pool)));
    app.use((_req, res) => res.status(404).render('message', { title: 'Page not found' }));
    app.use((error, _req, res, next) => {
        if (res.headersSent) return next(error);
        if (error.status === 413) return res.status(413).render('message', { title: 'The form is too large' });
        console.error(error.code || error.message);
        res.status(500).render('message', { title: 'Something went wrong', message: 'Check that MySQL is running, then try again.' });
    });
    return app;
}

if (require.main === module) {
    const pool = createPool();
    const port = Number(process.env.PORT || 3104);
    pool.query('SELECT user_id FROM demo_administrator LIMIT 1').then(() => {
        const server = createApp(pool).listen(port, '127.0.0.1', () => {
            console.log(`BuildSupply Hub: http://127.0.0.1:${port}/`);
        });
        server.on('error', async error => {
            console.error(error.message);
            await pool.end();
            process.exitCode = 1;
        });
    }).catch(async error => {
        console.error(`Cannot open the BuildSupply Hub MySQL schema (${error.code || error.message}). Run npm run setup first.`);
        await pool.end();
        process.exitCode = 1;
    });
}

module.exports = { createApp };
