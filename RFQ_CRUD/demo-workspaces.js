const demoAdminEmail = 'admin@example.test';
const demoWorkspaces = [
    { key: 'contractor', email: 'contractor@example.test', title: 'Contractor', href: '/contractor' },
    { key: 'supplier-a', email: 'supplier-a@example.test', title: 'Supplier · Harbor Materials', href: '/supplier' },
    { key: 'supplier-b', email: 'supplier-b@example.test', title: 'Supplier · Summit Supply', href: '/supplier' },
    { key: 'approver', email: 'approver@example.test', title: 'Purchase Approver', href: '/contractor/purchase-orders' },
    { key: 'receiver', email: 'receiver@example.test', title: 'Site Receiver', href: '/contractor/purchase-orders' },
    { key: 'operator', email: 'operator@example.test', title: 'Platform Operator', href: '/operator/finance' },
];

module.exports = { demoAdminEmail, demoWorkspaces };
