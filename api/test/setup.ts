// Runs before every test file is imported. When invoked through
// `npm run test:integration`, default the integration env so a local run only
// needs a reachable PostgreSQL database (override with real env vars in CI).
if (process.env.npm_lifecycle_event === 'test:integration') {
  process.env.INTEGRATION = '1';
  process.env.ADMIN_TOKEN ??= 'test_admin_token';
  process.env.DATABASE_URL ??= 'postgres://relay:relay@localhost:5432/relay';
}
