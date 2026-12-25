const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {
  analyzeCryptoCandles,
  createHandler,
  decryptExchangeCredentials,
  encryptExchangeCredentials
} = require('../server');

function createMockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name] = value;
    },
    writeHead(statusCode, headers) {
      this.statusCode = statusCode;
      this.headers = { ...this.headers, ...headers };
    },
    end(payload) {
      this.body = payload || '';
    }
  };
}

test('health endpoint returns ok', async () => {
  const handler = createHandler();
  const req = { method: 'GET', url: '/api/health' };
  const res = createMockResponse();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  assert.match(res.body, /"status":"ok"/);
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(res.headers['X-Frame-Options'], 'DENY');
});

test('crypto market analysis uses the published SMA signal rules', () => {
  const rising = analyzeCryptoCandles(Array.from({ length: 20 }, (_, index) => index + 1));
  const falling = analyzeCryptoCandles(Array.from({ length: 20 }, (_, index) => 20 - index));
  const flat = analyzeCryptoCandles(Array.from({ length: 20 }, () => 10));

  assert.equal(rising.signal, 'BUY');
  assert.equal(falling.signal, 'SELL');
  assert.equal(flat.signal, 'HOLD');
  assert.equal(rising.candlesAnalyzed, 20);
  assert.throws(() => analyzeCryptoCandles(Array(19).fill(10)), /At least 20 daily candles/);
});

test('exchange credentials are encrypted and authenticated with the vault key', () => {
  const key = require('node:crypto').randomBytes(32).toString('base64');
  const credentials = { apiKey: 'key', secret: 'secret', password: 'passphrase' };
  const encrypted = encryptExchangeCredentials(credentials, key);

  assert.notEqual(encrypted.ciphertext, Buffer.from(JSON.stringify(credentials)).toString('base64'));
  assert.deepEqual(decryptExchangeCredentials(encrypted, key), credentials);
  assert.throws(() => decryptExchangeCredentials(encrypted, require('node:crypto').randomBytes(32).toString('base64')), /Unable to decrypt/);
});

test('exchange catalog is public and exchange connection listing requires authentication', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-exchanges-'));
  const handler = createHandler({
    userStoreFile: path.join(tempDir, 'users.json'),
    exchangeCredentialsStoreFile: path.join(tempDir, 'exchanges.json')
  });
  const catalogRes = createMockResponse();
  await handler({ method: 'GET', url: '/api/exchanges/catalog' }, catalogRes);
  assert.equal(catalogRes.statusCode, 200);
  assert.ok(JSON.parse(catalogRes.body).exchanges.includes('binance'));

  const connectionsRes = createMockResponse();
  await handler({ method: 'GET', url: '/api/exchanges' }, connectionsRes);
  assert.equal(connectionsRes.statusCode, 401);
});

test('oversized request bodies receive a 413 response', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-payload-'));
  const handler = createHandler({ userStoreFile: path.join(tempDir, 'users.json') });
  const registerRes = createMockResponse();
  await handler({
    method: 'POST',
    url: '/api/auth/register',
    body: { email: 'payload@example.com', password: 'secretpass', name: 'Payload User' }
  }, registerRes);
  const { token } = JSON.parse(registerRes.body);

  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/generate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'x'.repeat(1024 * 1024) })
    });

    assert.equal(response.status, 413);
    assert.match((await response.json()).error, /Payload exceeds maximum size/);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

const liveProviderTest =
  process.env.AI_LIVE_TEST === '1' && process.env.AI_API_KEY ? test : test.skip;

liveProviderTest('live provider generates a hostable app', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-live-generate-'));
  const server = http.createServer(createHandler({
    userStoreFile: path.join(tempDir, 'users.json')
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  try {
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const registerResponse = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'live-provider@example.com',
        password: 'secretpass',
        name: 'Live Provider Test'
      })
    });
    const { token } = await registerResponse.json();
    assert.equal(registerResponse.status, 200);

    const response = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        prompt: 'Build a simple recipe planner with filtering by cuisine and a form to add recipes.'
      })
    });

    const responseText = await response.text();
    assert.equal(response.status, 200, responseText);
    const result = JSON.parse(responseText);
    assert.ok(result.summary);
    assert.ok(result.files['index.html'].includes('styles.css'));
    assert.ok(result.files['index.html'].includes('app.js'));
    assert.ok(result.files['styles.css'].length > 0);
    assert.ok(result.files['app.js'].length > 0);
  } finally {
    await new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())
    );
  }
});

test('generation reports missing AI configuration instead of returning a fake plan', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-unconfigured-ai-'));
  const handler = createHandler({
    userStoreFile: path.join(tempDir, 'users.json'),
    aiConfig: { aiApiKey: '' }
  });
  const registerRes = createMockResponse();
  await handler({
    method: 'POST',
    url: '/api/auth/register',
    body: { email: 'unconfigured@example.com', password: 'secretpass', name: 'No Model' }
  }, registerRes);

  const generateRes = createMockResponse();
  await handler({
    method: 'POST',
    url: '/api/generate',
    headers: { authorization: `Bearer ${JSON.parse(registerRes.body).token}` },
    body: { prompt: 'Build a task manager app' }
  }, generateRes);

  assert.equal(generateRes.statusCode, 503);
  assert.match(JSON.parse(generateRes.body).error, /AI_API_KEY/);
});

test('projects are persisted and retrievable', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-'));
  const storageFile = path.join(tempDir, 'projects.json');
  const handler = createHandler({
    storageFile,
    userStoreFile: path.join(tempDir, 'users.json')
  });
  const registerRes = createMockResponse();
  await handler({
    method: 'POST',
    url: '/api/auth/register',
    body: { email: 'projects@example.com', password: 'secretpass', name: 'Project User' }
  }, registerRes);
  const { token } = JSON.parse(registerRes.body);
  const createReq = {
    method: 'POST',
    url: '/api/projects',
    headers: { authorization: `Bearer ${token}` },
    body: {
      title: 'Sample app',
      prompt: 'Build a landing page',
      projectType: 'app',
      files: {
        'index.html': '<!doctype html><link rel="stylesheet" href="styles.css"><script src="app.js"></script>',
        'styles.css': 'body { color: black; }',
        'app.js': 'document.title = "Sample app";'
      }
    }
  };
  const createRes = createMockResponse();

  await handler(createReq, createRes);

  assert.equal(createRes.statusCode, 200);
  const created = JSON.parse(createRes.body);
  assert.equal(created.project.title, 'Sample app');

  const listReq = { method: 'GET', url: '/api/projects', headers: { authorization: `Bearer ${token}` } };
  const listRes = createMockResponse();
  await handler(listReq, listRes);

  assert.equal(listRes.statusCode, 200);
  const list = JSON.parse(listRes.body);
  assert.equal(list.projects.length, 1);
  assert.equal(list.projects[0].id, created.project.id);
  assert.equal(list.projects[0].files['app.js'], 'document.title = "Sample app";');

  const otherRegisterRes = createMockResponse();
  await handler({
    method: 'POST',
    url: '/api/auth/register',
    body: { email: 'another@example.com', password: 'secretpass', name: 'Another User' }
  }, otherRegisterRes);
  const otherToken = JSON.parse(otherRegisterRes.body).token;
  const otherProjectsRes = createMockResponse();
  await handler({
    method: 'GET',
    url: '/api/projects',
    headers: { authorization: `Bearer ${otherToken}` }
  }, otherProjectsRes);

  assert.deepEqual(JSON.parse(otherProjectsRes.body).projects, []);
});

test('paper portfolio is private and starts with virtual cash', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-paper-'));
  const handler = createHandler({
    paperTradingStoreFile: path.join(tempDir, 'paper.json'),
    userStoreFile: path.join(tempDir, 'users.json')
  });
  const registerRes = createMockResponse();
  await handler({
    method: 'POST',
    url: '/api/auth/register',
    body: { email: 'paper@example.com', password: 'secretpass', name: 'Paper Trader' }
  }, registerRes);

  const portfolioRes = createMockResponse();
  await handler({
    method: 'GET',
    url: '/api/trading/paper',
    headers: { authorization: `Bearer ${JSON.parse(registerRes.body).token}` }
  }, portfolioRes);
  const portfolio = JSON.parse(portfolioRes.body);

  assert.equal(portfolioRes.statusCode, 200);
  assert.equal(portfolio.account.cash, 10000);
  assert.equal(portfolio.isPaperTrading, true);
  assert.deepEqual(portfolio.markets, ['BTCUSDT', 'ETHUSDT']);
  assert.match(portfolio.disclaimer, /Simulated trading only/);

  const unauthorizedRes = createMockResponse();
  await handler({ method: 'GET', url: '/api/trading/paper' }, unauthorizedRes);
  assert.equal(unauthorizedRes.statusCode, 401);
});

test('auth register and login flow works', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-auth-'));
  const handler = createHandler({ userStoreFile: path.join(tempDir, 'users.json') });
  const registerReq = {
    method: 'POST',
    url: '/api/auth/register',
    body: { email: 'user@example.com', password: 'secretpass', name: 'Test User' }
  };
  const registerRes = createMockResponse();

  await handler(registerReq, registerRes);

  assert.equal(registerRes.statusCode, 200);
  const registerBody = JSON.parse(registerRes.body);
  assert.equal(registerBody.user.email, 'user@example.com');
  assert.ok(registerBody.token);

  const loginReq = {
    method: 'POST',
    url: '/api/auth/login',
    body: { email: 'user@example.com', password: 'secretpass' }
  };
  const loginRes = createMockResponse();
  await handler(loginReq, loginRes);

  assert.equal(loginRes.statusCode, 200);
  const loginBody = JSON.parse(loginRes.body);
  assert.equal(loginBody.user.email, 'user@example.com');
});

test('billing checkout returns invoice data', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-billing-'));
  const handler = createHandler({
    billingStoreFile: path.join(tempDir, 'billing.json'),
    userStoreFile: path.join(tempDir, 'users.json')
  });
  const registerRes = createMockResponse();
  await handler({
    method: 'POST',
    url: '/api/auth/register',
    body: { email: 'billing@example.com', password: 'secretpass', name: 'Billing User' }
  }, registerRes);
  const { token } = JSON.parse(registerRes.body);
  const req = {
    method: 'POST',
    url: '/api/billing/checkout',
    headers: { authorization: `Bearer ${token}` },
    body: { planName: 'Basic' }
  };
  const res = createMockResponse();

  await handler(req, res);

  assert.equal(res.statusCode, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.invoice.planName, 'Basic');
  assert.equal(body.invoice.amount, 30);
  assert.equal(body.invoice.currency, 'USD');
});
