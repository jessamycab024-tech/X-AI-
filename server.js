require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

// ============================================================================
// CONFIGURATION & SECURITY SETUP
// ============================================================================

function loadConfig() {
  const requiredInProduction = ['JWT_SECRET', 'NODE_ENV'];
  const nodeEnv = process.env.NODE_ENV || 'development';
  
  if (nodeEnv === 'production') {
    requiredInProduction.forEach(key => {
      if (!process.env[key]) {
        throw new Error(`[SECURITY] Required env var missing in production: ${key}`);
      }
    });
  }

  return {
    port: Number(process.env.PORT || 3000),
    storageType: process.env.STORAGE_TYPE || 'file',
    databaseUrl: process.env.DATABASE_URL || '',
    jwtSecret: process.env.JWT_SECRET || 'dev-secret-change-in-production-min-32-chars',
    nodeEnv: nodeEnv,
    bcryptRounds: Number(process.env.BCRYPT_ROUNDS || 10),
    maxPayloadSize: Number(process.env.MAX_PAYLOAD_SIZE || 1048576), // 1MB
    tokenExpiry: process.env.TOKEN_EXPIRY || '24h',
    corsOrigin: process.env.CORS_ORIGIN || '*',
    aiApiKey: process.env.AI_API_KEY || '',
    aiBaseUrl: process.env.AI_BASE_URL || 'https://api.openai.com/v1',
    aiModel: process.env.AI_MODEL || 'gpt-4o-mini',
    aiTimeoutMs: Number(process.env.AI_TIMEOUT_MS || 45000)
  };
}

const config = loadConfig();

// Security constants
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 60;
const AUTH_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_LIMIT_MAX_REQUESTS = 5;
const MAX_EMAIL_LENGTH = 255;
const MAX_PASSWORD_LENGTH = 256;
const MAX_NAME_LENGTH = 255;
const MIN_PASSWORD_LENGTH = 8;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ============================================================================
// LOGGING
// ============================================================================

function log(level, message, data = {}) {
  const timestamp = new Date().toISOString();
  console.log(JSON.stringify({ timestamp, level, message, ...data }));
}

// ============================================================================
// SECURITY UTILITIES - FIX #1, #2, #6
// ============================================================================

async function hashPassword(password) {
  try {
    return await bcrypt.hash(password, config.bcryptRounds);
  } catch (error) {
    log('error', 'Password hashing failed', { error: error.message });
    throw new Error('Failed to hash password');
  }
}

async function comparePassword(plaintext, hash) {
  try {
    return await bcrypt.compare(plaintext, hash);
  } catch (error) {
    log('error', 'Password comparison failed', { error: error.message });
    return false;
  }
}

function validateEmail(email) {
  if (typeof email !== 'string') return 'Email must be a string.';
  const trimmed = email.trim();
  if (trimmed.length === 0) return 'Email cannot be empty.';
  if (trimmed.length > MAX_EMAIL_LENGTH) return `Email must not exceed ${MAX_EMAIL_LENGTH} characters.`;
  if (!EMAIL_REGEX.test(trimmed)) return 'Email format is invalid.';
  return null;
}

function validatePassword(password) {
  if (typeof password !== 'string') return 'Password must be a string.';
  if (password.length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Password must not exceed ${MAX_PASSWORD_LENGTH} characters.`;
  return null;
}

function validateName(name) {
  if (typeof name !== 'string') return 'Name must be a string.';
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'Name cannot be empty.';
  if (trimmed.length > MAX_NAME_LENGTH) return `Name must not exceed ${MAX_NAME_LENGTH} characters.`;
  return null;
}

function createJWTToken(payload) {
  try {
    return jwt.sign(payload, config.jwtSecret, { expiresIn: config.tokenExpiry, algorithm: 'HS256' });
  } catch (error) {
    log('error', 'JWT creation failed', { error: error.message });
    throw new Error('Failed to create token');
  }
}

function verifyJWTToken(token) {
  try {
    return jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
  } catch (error) {
    log('warn', 'Token verification failed', { error: error.message });
    return null;
  }
}

function createAIPlanGenerator(aiConfig) {
  return async function generatePlan(prompt) {
    if (!aiConfig.aiApiKey) {
      const error = new Error('AI model is not configured. Set AI_API_KEY on the server.');
      error.statusCode = 503;
      throw error;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), aiConfig.aiTimeoutMs);

    try {
      const response = await fetch(
        `${aiConfig.aiBaseUrl.replace(/\/+$/, '')}/chat/completions`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${aiConfig.aiApiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: aiConfig.aiModel,
            messages: [
              {
                role: 'system',
                content: 'You are an expert product designer and frontend engineer. Turn the user request into a polished, functional, responsive static web app that can be hosted as static files. Return only a valid JSON object with projectType (string), summary (string), blueprint containing pages, features, and techStack (arrays of strings), and files containing index.html, styles.css, and app.js (all strings). Use accessible semantic HTML and vanilla JavaScript/CSS; do not use external dependencies, remote assets, inline scripts, or placeholder TODOs. index.html must link to styles.css and app.js. Implement the requested interactions in app.js using browser APIs only. Keep the app self-contained and concise.'
              },
              { role: 'user', content: prompt }
            ],
            response_format: { type: 'json_object' }
          }),
          signal: controller.signal
        }
      );

      if (!response.ok) {
        log('warn', 'AI provider returned an error', { status: response.status });
        const error = new Error('AI provider request failed. Check the server model configuration.');
        error.statusCode = 502;
        throw error;
      }

      const result = await response.json();
      const content = result.choices?.[0]?.message?.content;
      let plan;
      try {
        plan = JSON.parse(content);
      } catch {
        const error = new Error('AI provider returned an invalid plan.');
        error.statusCode = 502;
        throw error;
      }

      const blueprint = plan?.blueprint;
      const generatedFiles = plan?.files;
      const validString = value => typeof value === 'string' && value.trim().length > 0;
      const validStringList = value =>
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= 20 &&
        value.every(item => validString(item) && item.length <= 160);
      if (
        !validString(plan.projectType) ||
        !validString(plan.summary) ||
        plan.summary.length > 2000 ||
        !blueprint ||
        !validStringList(blueprint.pages) ||
        !validStringList(blueprint.features) ||
        !validStringList(blueprint.techStack) ||
        !validateGeneratedFiles(generatedFiles)
      ) {
        const error = new Error('AI provider returned an incomplete app.');
        error.statusCode = 502;
        throw error;
      }

      return {
        projectType: plan.projectType.slice(0, 80),
        summary: plan.summary,
        blueprint: {
          pages: blueprint.pages,
          features: blueprint.features,
          techStack: blueprint.techStack
        },
        files: Object.fromEntries(
          ['index.html', 'styles.css', 'app.js'].map(filename => [filename, generatedFiles[filename]])
        )
      };
    } catch (error) {
      if (error.name === 'AbortError') {
        const timeoutError = new Error('AI provider request timed out.');
        timeoutError.statusCode = 504;
        throw timeoutError;
      }
      if (error.statusCode) throw error;
      log('error', 'AI provider request failed', { error: error.message });
      const providerError = new Error('AI provider is unavailable.');
      providerError.statusCode = 502;
      throw providerError;
    } finally {
      clearTimeout(timeout);
    }
  };
}

// ============================================================================
// RATE LIMITING - FIX #9
// ============================================================================

function createRateLimiter(windowMs, maxRequests, label) {
  const buckets = new Map();
  return ip => {
    const now = Date.now();
    const bucket = buckets.get(ip) || [];
    const recent = bucket.filter(timestamp => now - timestamp < windowMs);
    recent.push(now);
    buckets.set(ip, recent);
    if (recent.length > maxRequests) {
      log('warn', `${label} rate limit exceeded`, { ip, limit: maxRequests });
      return false;
    }
    return true;
  };
}

// ============================================================================
// SECURITY HEADERS - FIX #4
// ============================================================================

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self';");
  if (config.nodeEnv === 'production') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

// ============================================================================
// INPUT VALIDATION & SANITIZATION - FIX #5, #13
// ============================================================================

// Safer parseBody: handle pre-populated req.body string safely
function parseBody(req) {
  if (req.body) {
    if (typeof req.body === 'string') {
      try {
        return Promise.resolve(JSON.parse(req.body));
      } catch (err) {
        return Promise.reject(new Error('Invalid JSON in request body'));
      }
    }
    return Promise.resolve(req.body);
  }

  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let payloadTooLarge = false;

    req.on('data', chunk => {
      if (payloadTooLarge) return;
      size += chunk.length;
      if (size > config.maxPayloadSize) {
        payloadTooLarge = true;
        const error = new Error(`Payload exceeds maximum size of ${config.maxPayloadSize} bytes`);
        error.statusCode = 413;
        reject(error);
        return;
      }
      body += chunk.toString();
    });

    req.on('end', () => {
      if (payloadTooLarge) return;
      try {
        const parsed = body ? JSON.parse(body) : {};
        if (typeof parsed !== 'object' || parsed === null) {
          return reject(new Error('Invalid JSON structure'));
        }
        resolve(parsed);
      } catch (error) {
        reject(new Error('Failed to parse JSON: ' + error.message));
      }
    });

    req.on('error', (err) => reject(err));
  });
}

function validatePrompt(prompt) {
  if (typeof prompt !== 'string') return 'Prompt must be a string.';
  const trimmed = prompt.trim();
  if (trimmed.length < 3) return 'Prompt must be at least 3 characters long.';
  if (trimmed.length > 1200) return 'Prompt is too long.';
  return null;
}

function validateGeneratedFiles(files) {
  const allowedFiles = ['index.html', 'styles.css', 'app.js'];
  if (!files || typeof files !== 'object' || Array.isArray(files)) return false;
  if (Object.keys(files).some(filename => !allowedFiles.includes(filename))) return false;
  if (!allowedFiles.every(filename =>
    typeof files[filename] === 'string' &&
    files[filename].trim().length > 0 &&
    Buffer.byteLength(files[filename], 'utf8') <= 180000
  )) return false;
  if (
    !/<link\b[^>]*\bhref=["'](?:\.\/)?styles\.css["']/i.test(files['index.html']) ||
    !/<script\b[^>]*\bsrc=["'](?:\.\/)?app\.js["']/i.test(files['index.html'])
  ) return false;
  return allowedFiles.reduce((total, filename) =>
    total + Buffer.byteLength(files[filename], 'utf8'), 0
  ) <= 450000;
}

// ============================================================================
// AUTHENTICATION MIDDLEWARE - FIX #3
// ============================================================================

function extractToken(req) {
  const headers = req.headers || {};
  const authHeader = headers.authorization || headers.Authorization || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  return authHeader.slice(7);
}

function verifyAuthentication(req) {
  const token = extractToken(req);
  if (!token) return null;
  const payload = verifyJWTToken(token);
  return payload;
}

// ============================================================================
// DATA STORAGE
// ============================================================================

function createJsonStore(filePath, fallback = []) {
  const resolvedPath = filePath || path.join(__dirname, 'data', 'store.json');
  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });

  function read() {
    try {
      const raw = fs.readFileSync(resolvedPath, 'utf8');
      return JSON.parse(raw);
    } catch (error) {
      log('warn', 'Failed to read JSON store', { path: resolvedPath, error: error.message });
      return fallback;
    }
  }

  function write(data) {
    try {
      fs.writeFileSync(resolvedPath, JSON.stringify(data, null, 2));
    } catch (error) {
      log('error', 'Failed to write JSON store', { path: resolvedPath, error: error.message });
      throw error;
    }
  }

  return { read, write };
}

function createStorage(storageFile, storageType = 'file', databaseUrl = '') {
  if (storageType === 'database' && databaseUrl) {
    return {
      listProjects() { return []; },
      createProject(project) {
        return {
          id: `db-${Date.now()}`,
          title: project.title || 'Untitled project',
          prompt: project.prompt || '',
          projectType: project.projectType || 'app',
          createdAt: new Date().toISOString(),
          source: 'database'
        };
      }
    };
  }

  const resolvedPath = storageFile || path.join(__dirname, 'data', 'projects.json');
  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });

  function readProjects() {
    try {
      const raw = fs.readFileSync(resolvedPath, 'utf8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      log('warn', 'Failed to read projects', { error: error.message });
      return [];
    }
  }

  function writeProjects(projects) {
    try {
      fs.writeFileSync(resolvedPath, JSON.stringify(projects, null, 2));
    } catch (error) {
      log('error', 'Failed to write projects', { error: error.message });
      throw error;
    }
  }

  function listProjects(userId) {
    return readProjects().filter(project => project.userId === userId);
  }

  function createProject(project, userId) {
    const projects = readProjects();
    const normalizedProject = {
      id: project.id || `project-${Date.now()}-${projects.length + 1}`,
      title: project.title || 'Untitled project',
      prompt: project.prompt || '',
      projectType: project.projectType || 'app',
      userId,
      ...(project.files ? { files: project.files } : {}),
      createdAt: project.createdAt || new Date().toISOString()
    };
    projects.push(normalizedProject);
    writeProjects(projects);
    return normalizedProject;
  }

  return { listProjects, createProject };
}

// ============================================================================
// REQUEST HANDLER
// ============================================================================

function createHandler(options = {}) {
  const storage = createStorage(options.storageFile, config.storageType, config.databaseUrl);
  const userStore = createJsonStore(options.userStoreFile || path.join(__dirname, 'data', 'users.json'), []);
  const billingStore = createJsonStore(options.billingStoreFile || path.join(__dirname, 'data', 'billing.json'), []);
  const checkRateLimit = createRateLimiter(RATE_LIMIT_WINDOW_MS, RATE_LIMIT_MAX_REQUESTS, 'Rate limit');
  const checkAuthRateLimit = createRateLimiter(AUTH_RATE_LIMIT_WINDOW_MS, AUTH_RATE_LIMIT_MAX_REQUESTS, 'Auth rate limit');
  const generatePlan = createAIPlanGenerator({ ...config, ...options.aiConfig });

  function getUsers() {
    const users = userStore.read();
    return Array.isArray(users) ? users : [];
  }

  function saveUsers(users) {
    try {
      userStore.write(users);
    } catch (error) {
      log('error', 'Failed to save users', { error: error.message });
      throw error;
    }
  }

  async function registerUser(payload) {
    const users = getUsers();
    if (users.find(user => user.email === payload.email)) {
      throw new Error('User already exists');
    }
    const passwordHash = await hashPassword(payload.password);
    const user = {
      id: `user-${Date.now()}`,
      email: payload.email,
      name: payload.name || 'User',
      passwordHash,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    users.push(user);
    saveUsers(users);
    log('info', 'User registered', { userId: user.id, email: user.email });
    return user;
  }

  async function authenticateUser(email, password) {
    const users = getUsers();
    const user = users.find(u => u.email === email);
    if (!user) return null;
    const isValid = await comparePassword(password, user.passwordHash);
    if (!isValid) {
      log('warn', 'Authentication failed', { email });
      return null;
    }
    log('info', 'User authenticated', { email });
    return user;
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const ip = req.socket?.remoteAddress || 'unknown';

    applySecurityHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(200);
      res.end();
      return;
    }

    if (!checkRateLimit(ip)) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Too many requests' }));
      log('warn', 'Rate limit exceeded', { ip });
      return;
    }

    const logRequest = (method, path, statusCode) => {
      log('info', 'HTTP Request', { method, path, statusCode, ip });
    };

    // HEALTH CHECK
    if (req.method === 'GET' && url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        service: 'x-ai-prototype',
        aiConfigured: Boolean(config.aiApiKey),
        security: 'enabled',
        timestamp: new Date().toISOString()
      }));
      logRequest('GET', '/api/health', 200);
      return;
    }

    // GENERATE ENDPOINT
    if (req.method === 'POST' && url.pathname === '/api/generate') {
      const auth = verifyAuthentication(req);
      if (!auth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        logRequest('POST', '/api/generate', 401);
        return;
      }

      try {
        const body = await parseBody(req);
        const prompt = body.prompt || '';
        const validationError = validatePrompt(prompt);

        if (validationError) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: validationError }));
          logRequest('POST', '/api/generate', 400);
          return;
        }

        const plan = await generatePlan(prompt);
        const response = {
          success: true,
          ...plan,
          security: { headersApplied: true, rateLimiting: true, tokenValidation: true },
          timestamp: new Date().toISOString()
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(response));
        logRequest('POST', '/api/generate', 200);
      } catch (error) {
        log('error', 'Generate endpoint error', { error: error.message });
        const statusCode = error.statusCode || 400;
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
        logRequest('POST', '/api/generate', statusCode);
      }
      return;
    }

    // PROJECTS ENDPOINTS
    if (req.method === 'POST' && url.pathname === '/api/projects') {
      const auth = verifyAuthentication(req);
      if (!auth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        logRequest('POST', '/api/projects', 401);
        return;
      }

      try {
        const body = await parseBody(req);
        const validationError = validatePrompt(body.prompt || '');
        if (validationError) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: validationError }));
          logRequest('POST', '/api/projects', 400);
          return;
        }

        if (body.files !== undefined && !validateGeneratedFiles(body.files)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Generated app files are invalid.' }));
          logRequest('POST', '/api/projects', 400);
          return;
        }

        const project = storage.createProject(body, auth.userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, project }));
        logRequest('POST', '/api/projects', 200);
      } catch (error) {
        log('error', 'Projects POST error', { error: error.message });
        res.writeHead(error.statusCode === 413 ? 413 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Failed to create project' }));
        logRequest('POST', '/api/projects', error.statusCode === 413 ? 413 : 400);
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/projects') {
      const auth = verifyAuthentication(req);
      if (!auth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        logRequest('GET', '/api/projects', 401);
        return;
      }

      try {
        const projects = storage.listProjects(auth.userId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ projects }));
        logRequest('GET', '/api/projects', 200);
      } catch (error) {
        log('error', 'Projects GET error', { error: error.message });
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Failed to list projects' }));
        logRequest('GET', '/api/projects', 500);
      }
      return;
    }

    // AUTH ENDPOINTS
    if (req.method === 'POST' && url.pathname === '/api/auth/register') {
      if (!checkAuthRateLimit(ip)) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Too many registration attempts. Try again later.' }));
        logRequest('POST', '/api/auth/register', 429);
        return;
      }

      try {
        const body = await parseBody(req);
        
        const emailError = validateEmail(body.email);
        if (emailError) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: emailError }));
          logRequest('POST', '/api/auth/register', 400);
          return;
        }

        const passwordError = validatePassword(body.password);
        if (passwordError) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: passwordError }));
          logRequest('POST', '/api/auth/register', 400);
          return;
        }

        const nameError = validateName(body.name);
        if (nameError) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: nameError }));
          logRequest('POST', '/api/auth/register', 400);
          return;
        }

        const user = await registerUser(body);
        const token = createJWTToken({ userId: user.id, email: user.email, iat: Math.floor(Date.now() / 1000) });
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, user: { id: user.id, email: user.email, name: user.name }, token }));
        logRequest('POST', '/api/auth/register', 200);
      } catch (error) {
        log('error', 'Registration error', { error: error.message });
        res.writeHead(error.statusCode === 413 ? 413 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: error.message }));
        logRequest('POST', '/api/auth/register', error.statusCode === 413 ? 413 : 400);
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      if (!checkAuthRateLimit(ip)) {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Too many login attempts. Try again later.' }));
        logRequest('POST', '/api/auth/login', 429);
        return;
      }

      try {
        const body = await parseBody(req);
        if (!body.email || !body.password) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Email and password required' }));
          logRequest('POST', '/api/auth/login', 400);
          return;
        }

        const user = await authenticateUser(body.email, body.password);
        if (!user) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid credentials' }));
          logRequest('POST', '/api/auth/login', 401);
          return;
        }

        const token = createJWTToken({ userId: user.id, email: user.email, iat: Math.floor(Date.now() / 1000) });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, user: { id: user.id, email: user.email, name: user.name }, token }));
        logRequest('POST', '/api/auth/login', 200);
      } catch (error) {
        log('error', 'Login error', { error: error.message });
        res.writeHead(error.statusCode === 413 ? 413 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Login failed' }));
        logRequest('POST', '/api/auth/login', error.statusCode === 413 ? 413 : 400);
      }
      return;
    }

    // BILLING ENDPOINT
    if (req.method === 'POST' && url.pathname === '/api/billing/checkout') {
      const auth = verifyAuthentication(req);
      if (!auth) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        logRequest('POST', '/api/billing/checkout', 401);
        return;
      }

      try {
        const body = await parseBody(req);
        const planName = body.planName || 'Basic';
        const planPrices = { Basic: 30, Middle: 80, Unlimited: 200 };
        
        if (!planPrices[planName]) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid plan' }));
          logRequest('POST', '/api/billing/checkout', 400);
          return;
        }

        const invoice = {
          id: `invoice-${Date.now()}`,
          userId: auth.userId,
          planName,
          amount: planPrices[planName],
          currency: 'USD',
          status: 'pending',
          issuedAt: new Date().toISOString()
        };
        
        const invoices = billingStore.read();
        invoices.push(invoice);
        billingStore.write(invoices);
        
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, invoice }));
        logRequest('POST', '/api/billing/checkout', 200);
      } catch (error) {
        log('error', 'Billing error', { error: error.message });
        res.writeHead(error.statusCode === 413 ? 413 : 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Checkout failed' }));
        logRequest('POST', '/api/billing/checkout', error.statusCode === 413 ? 413 : 400);
      }
      return;
    }

    // STATIC FILES
    if (req.method === 'GET' && url.pathname === '/') {
      try {
        const content = fs.readFileSync(path.join(__dirname, 'frontend', 'index.html'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(content);
        logRequest('GET', '/', 200);
      } catch (error) {
        log('error', 'Failed to serve index.html', { error: error.message });
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Failed to load page' }));
        logRequest('GET', '/', 500);
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/styles.css') {
      try {
        const content = fs.readFileSync(path.join(__dirname, 'frontend', 'styles.css'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
        res.end(content);
        logRequest('GET', '/styles.css', 200);
      } catch (error) {
        log('error', 'Failed to serve styles.css', { error: error.message });
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        logRequest('GET', '/styles.css', 404);
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/app.js') {
      try {
        const content = fs.readFileSync(path.join(__dirname, 'frontend', 'app.js'), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(content);
        logRequest('GET', '/app.js', 200);
      } catch (error) {
        log('error', 'Failed to serve app.js', { error: error.message });
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not found' }));
        logRequest('GET', '/app.js', 404);
      }
      return;
    }

    // FIX #12: Log 404 errors
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    logRequest(req.method, url.pathname, 404);
  };
}

// ============================================================================
// SERVER STARTUP
// ============================================================================

function startServer(port = 3000) {
  const handler = createHandler();
  const server = http.createServer(handler);
  
  server.listen(port || config.port, () => {
    log('info', 'X AI prototype started', {
      port: port || config.port,
      nodeEnv: config.nodeEnv,
      corsOrigin: config.corsOrigin
    });
  });

  server.on('error', (error) => {
    log('error', 'Server error', { error: error.message });
  });

  return server;
}

if (require.main === module) {
  startServer(process.env.PORT || 3000);
}

module.exports = { createHandler, startServer };
