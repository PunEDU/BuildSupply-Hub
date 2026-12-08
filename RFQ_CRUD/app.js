const path = require('node:path');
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

function formatMoney(value) {
    const [whole, fraction = ''] = String(value).split('.');
    return `${whole}.${fraction.replace(/0+$/, '').padEnd(2, '0')}`;
}

function createApp(pool) {
    const app = express();
    app.disable('x-powered-by');
    app.engine('hbs', engine({ extname: '.hbs', helpers: {
        equal: (left, right) => String(left) === String(right),
        money: formatMoney,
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
    const accounts = createAccounts(pool);
    app.use(accounts.attachUser);
    app.get('/', (req, res) => res.redirect(req.user ? (req.user.role === 'CONTRACTOR' ? '/contractor' : '/supplier') : '/sign-in'));
    app.get('/sign-in', (req, res) => req.user ? res.redirect('/') : res.render('sign-in', { title: 'Sign in' }));
    app.post('/sign-in', accounts.signIn);
    app.post('/sign-out', accounts.signOut);
    const invitations = createInvitationStore(pool);
    const rfqs = createRfqStore(pool);
    const quotes = createQuoteStore(pool, invitations, rfqs);
    const purchaseOrders = createPurchaseOrderStore(pool, rfqs, quotes);
    const workspace = createWorkspaces(rfqs, invitations);
    app.get('/contractor', requireRole('CONTRACTOR'), workspace.contractor);
    app.get('/supplier', requireRole('SUPPLIER'), workspace.supplier);
    app.use('/contractor/rfqs', requireRole('CONTRACTOR'), createRfqRouter(rfqs, quotes, purchaseOrders));
    app.use('/contractor/purchase-orders', requireRole('CONTRACTOR'), createPurchaseOrderRouter(purchaseOrders));
    app.use('/supplier/invitations', requireRole('SUPPLIER'), createInvitationRouter(invitations, quotes));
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
    pool.query('SELECT po_revision_id FROM po_revision LIMIT 1').then(() => {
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
