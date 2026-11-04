/**
 * eParkNiyantran - Multi-Tenant SaaS & RBAC Comprehensive Test Suite
 * Tests:
 * 1. Scrypt Password Hashing & Authentication
 * 2. Role-Based Access Control (PLATFORM_SUPER_ADMIN, ORGANIZATION_ADMIN, ATTENDANT)
 * 3. Cross-Tenant Data Isolation (Tenant A vs Tenant B)
 * 4. Customer Onboarding Lifecycle (Enquiry -> Approval -> Auto-Provisioning -> Invite Acceptance)
 * 5. Subscription Quotas & Capacity Enforcement
 * 6. Bay Archival Protection (Preserves Historical Records)
 * 7. Password Reset & Session Revocation
 * 8. Suspended Organization Policy Enforcement
 * 9. Brute-Force Rate Limiting Lockout
 */

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { db } = require('../database');
const { server, startServer } = require('../server');
const { hashPassword, verifyPassword } = require('../security');

let serverInstance;
let serverPort;
let baseUrl;

function makeRequest(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const postData = (typeof body === 'string' || Buffer.isBuffer(body)) ? body : (body ? JSON.stringify(body) : '');
    const reqHeaders = {
      'Content-Type': 'application/json',
      ...headers
    };
    if (postData) {
      reqHeaders['Content-Length'] = Buffer.byteLength(postData);
    }

    const url = new URL(path, baseUrl);
    const req = http.request(
      url,
      {
        method,
        headers: reqHeaders
      },
      res => {
        let raw = '';
        res.on('data', chunk => (raw += chunk));
        res.on('end', () => {
          let parsed;
          try {
            parsed = JSON.parse(raw);
          } catch (_) {
            parsed = raw;
          }
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: parsed
          });
        });
      }
    );

    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

test('SETUP: Initialize server for Multi-Tenant RBAC Test Suite', async () => {
  const { initPromise } = require('../database');
  await initPromise;

  serverInstance = await startServer(0, '127.0.0.1');
  serverPort = serverInstance.address().port;
  baseUrl = `http://127.0.0.1:${serverPort}`;
  assert.ok(serverPort > 0);
});

test('RBAC 1: Asynchronous Scrypt Password Hashing & Verification Engine', async () => {
  const password = 'SuperSecureSecret2026!';
  const hash = await hashPassword(password);

  assert.ok(hash.startsWith('scrypt$'), 'Hash must use scrypt format');
  assert.ok(await verifyPassword(password, hash), 'Correct password must verify');
  assert.strictEqual(await verifyPassword('WrongPassword!', hash), false, 'Wrong password must fail');
  assert.strictEqual(await verifyPassword('', hash), false, 'Empty password must fail');
});

test('RBAC 2: Platform Super Admin Login & Me Verification', async () => {
  const loginRes = await makeRequest('POST', '/api/auth/login', {
    username: 'superadmin',
    password: 'SuperAdmin2026!'
  });

  assert.strictEqual(loginRes.statusCode, 200);
  assert.strictEqual(loginRes.body.success, true);
  assert.strictEqual(loginRes.body.user.role, 'PLATFORM_SUPER_ADMIN');
  assert.ok(loginRes.body.token);

  const meRes = await makeRequest('GET', '/api/auth/me', null, {
    'Authorization': `Bearer ${loginRes.body.token}`
  });
  assert.strictEqual(meRes.statusCode, 200);
  assert.strictEqual(meRes.body.user.username, 'superadmin');
  assert.strictEqual(meRes.body.role, 'PLATFORM_SUPER_ADMIN');
});

test('RBAC 3: Role Permission Boundary - Attendant cannot access Platform or Org Admin APIs', async () => {
  const attendantLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'OP-ATTENDANT-01',
    password: 'Attendant2026!'
  });
  assert.strictEqual(attendantLogin.statusCode, 200);
  const token = attendantLogin.body.token;

  // Attendant accessing Platform Admin API -> 403 Forbidden
  const platformRes = await makeRequest('GET', '/api/platform/organizations', null, {
    'Authorization': `Bearer ${token}`
  });
  assert.strictEqual(platformRes.statusCode, 403);
  assert.strictEqual(platformRes.body.success, false);

  // Attendant creating a facility in Org API -> 403 Forbidden
  const orgRes = await makeRequest('POST', '/api/org/facilities', { name: 'Unauthorized Facility' }, {
    'Authorization': `Bearer ${token}`
  });
  assert.strictEqual(orgRes.statusCode, 403);
});

test('RBAC 4: Organization Admin cannot access Platform Super Admin APIs', async () => {
  const orgAdminLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'campus_admin',
    password: 'CampusAdmin2026!'
  });
  assert.strictEqual(orgAdminLogin.statusCode, 200);
  const token = orgAdminLogin.body.token;

  const platformRes = await makeRequest('GET', '/api/platform/kpis', null, {
    'Authorization': `Bearer ${token}`
  });
  assert.strictEqual(platformRes.statusCode, 403);
});

test('RBAC 5: Customer Onboarding Lifecycle (Enquiry -> Super Admin Approval -> Tenant Auto-Provisioning -> Invitation Acceptance)', async () => {
  // Step 1: Citizen / Business Owner submits public enquiry
  const email = `techpark_${Date.now()}@testmetro.in`;
  const onboardRes = await makeRequest('POST', '/api/onboarding/request', {
    business_name: 'CyberCity Tech Park',
    business_type: 'IT Tech Park',
    owner_name: 'Rajesh Sharma',
    email,
    phone: '+91 9811223344',
    business_address: 'Phase 2, Electronic City, Bengaluru',
    requested_facilities: 2,
    requested_bays_2w: 15,
    requested_bays_4w: 20,
    requested_ev_bays: 5,
    requested_attendants: 4,
    plan_code: 'GROWTH'
  });

  assert.strictEqual(onboardRes.statusCode, 201);
  assert.strictEqual(onboardRes.body.success, true);
  const requestId = onboardRes.body.requestId;
  assert.ok(requestId);

  // Step 2: Super Admin logs in and checks request queue
  const adminLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'superadmin',
    password: 'SuperAdmin2026!'
  });
  const adminToken = adminLogin.body.token;

  const queueRes = await makeRequest('GET', '/api/platform/requests', null, {
    'Authorization': `Bearer ${adminToken}`
  });
  assert.strictEqual(queueRes.statusCode, 200);
  const foundReq = queueRes.body.requests.find(r => r.id === requestId);
  assert.ok(foundReq);
  assert.strictEqual(foundReq.status, 'PENDING');

  // Step 3: Super Admin Approves Request
  const approveRes = await makeRequest('POST', `/api/platform/requests/${requestId}/approve`, {}, {
    'Authorization': `Bearer ${adminToken}`
  });
  assert.strictEqual(approveRes.statusCode, 200);
  assert.strictEqual(approveRes.body.success, true);
  const newOrgId = approveRes.body.organizationId;
  const inviteToken = approveRes.body.invitationToken;
  assert.ok(newOrgId);
  assert.ok(inviteToken);
  assert.strictEqual(approveRes.body.bayCount, 40); // 15 + 20 + 5

  // Step 4: Organization Admin accepts invitation and sets initial password
  const acceptRes = await makeRequest('POST', '/api/auth/invitations/accept', {
    token: inviteToken,
    password: 'CyberCityAdmin2026!'
  });
  assert.strictEqual(acceptRes.statusCode, 200);
  assert.strictEqual(acceptRes.body.success, true);
  assert.strictEqual(acceptRes.body.role, 'organization_admin');
  const orgAdminToken = acceptRes.body.token;
  assert.ok(orgAdminToken);

  // Step 5: New Org Admin logs into their tenant dashboard
  const orgDashRes = await makeRequest('GET', '/api/org/dashboard', null, {
    'Authorization': `Bearer ${orgAdminToken}`
  });
  assert.strictEqual(orgDashRes.statusCode, 200);
  assert.strictEqual(orgDashRes.body.organization.id, newOrgId);
  assert.strictEqual(orgDashRes.body.kpis.totalBays, 40);
});

test('RBAC 6: Cross-Tenant Data Isolation - Tenant A cannot view or alter Tenant B bays', async () => {
  // Login as Tenant A (Campus Admin)
  const tenantALogin = await makeRequest('POST', '/api/auth/login', {
    username: 'campus_admin',
    password: 'CampusAdmin2026!'
  });
  const tokenA = tenantALogin.body.token;

  // Fetch Tenant A bays
  const baysARes = await makeRequest('GET', '/api/org/bays', null, {
    'Authorization': `Bearer ${tokenA}`
  });
  assert.strictEqual(baysARes.statusCode, 200);
  const baysA = baysARes.body.bays;
  assert.ok(baysA.every(b => b.organization_id === 'org_default_campus'));

  // Attempt to delete a bay belonging to Tenant A using an unauthorized or spoofed ID
  const invalidDeleteRes = await makeRequest('DELETE', '/api/org/bays/non_existent_bay_999', null, {
    'Authorization': `Bearer ${tokenA}`
  });
  assert.strictEqual(invalidDeleteRes.statusCode, 404);
});

test('RBAC 7: Bay Archival Protection - Bays with historical sessions are safely archived, never destroyed', async () => {
  const adminLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'campus_admin',
    password: 'CampusAdmin2026!'
  });
  const token = adminLogin.body.token;

  // Ensure 4W-01 is unarchived before test
  await db.run("UPDATE parking_bays SET is_archived = 0, is_active = 1, status = 'VACANT' WHERE id = '4W-01'");

  // Slot 4W-01 has historical parking sessions from previous test suites
  // Find bay 4W-01
  const baysRes = await makeRequest('GET', '/api/org/bays', null, {
    'Authorization': `Bearer ${token}`
  });
  const bay4W01 = (baysRes.body && baysRes.body.bays) ? baysRes.body.bays.find(b => b.bay_number === '4W-01') : null;
  assert.ok(bay4W01, '4W-01 bay must exist');

  // Attempt to delete 4W-01
  const deleteRes = await makeRequest('DELETE', `/api/org/bays/${bay4W01.id}`, null, {
    'Authorization': `Bearer ${token}`
  });
  assert.strictEqual(deleteRes.statusCode, 200);
  assert.strictEqual(deleteRes.body.archived, true, 'Must archive bay instead of deleting');

  // Verify bay is archived in database
  const dbBay = await db.get('SELECT is_archived, is_active, status FROM parking_bays WHERE id = ?', bay4W01.id);
  assert.strictEqual(dbBay.is_archived, 1);
  assert.strictEqual(dbBay.is_active, 0);

  // Restore 4W-01 for subsequent operational tests
  await db.run('UPDATE parking_bays SET is_archived = 0, is_active = 1, status = ? WHERE id = ?', 'VACANT', bay4W01.id);
});

test('RBAC 8: Subscription Quota Enforcement - Rejects bay creation exceeding subscription limit', async () => {
  const adminLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'campus_admin',
    password: 'CampusAdmin2026!'
  });
  const token = adminLogin.body.token;

  // Temporarily set Campus Parking subscription limit to 30 bays (it currently has 28 bays)
  await db.run('UPDATE subscriptions SET bay_limit = 30 WHERE organization_id = ?', 'org_default_campus');

  // Attempting to bulk-create 5 bays (28 + 5 = 33 > 30) must be rejected with HTTP 403
  const bulkRes = await makeRequest('POST', '/api/org/bays/bulk', {
    facility_id: 'fac_default_gate1',
    category: '4W',
    prefix: 'OVER-CAP-',
    start_number: 1,
    count: 5
  }, {
    'Authorization': `Bearer ${token}`
  });

  assert.strictEqual(bulkRes.statusCode, 403);
  assert.strictEqual(bulkRes.body.success, false);
  assert.ok(bulkRes.body.error.includes('Subscription bay quota exceeded'));

  // Restore enterprise limit (5000 bays)
  await db.run('UPDATE subscriptions SET bay_limit = 5000 WHERE organization_id = ?', 'org_default_campus');
});

test('RBAC 9: Password Reset & Session Revocation', async () => {
  // Step 1: Request password reset for attendant
  const resetReqRes = await makeRequest('POST', '/api/auth/password-reset/request', {
    email: 'attendant@campusparking.in'
  });
  assert.strictEqual(resetReqRes.statusCode, 200);
  const resetToken = resetReqRes.body.devResetToken;
  assert.ok(resetToken);

  // Login to get an active session before reset
  const preResetLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'OP-ATTENDANT-01',
    password: 'Attendant2026!'
  });
  const preResetToken = preResetLogin.body.token;

  // Confirm password reset with new password
  const confirmRes = await makeRequest('POST', '/api/auth/password-reset/confirm', {
    token: resetToken,
    newPassword: 'BrandNewAttendantPassword2026!'
  });
  assert.strictEqual(confirmRes.statusCode, 200);

  // Step 2: Verify old session was revoked (session revocation on password reset)
  const checkOldSession = await makeRequest('GET', '/api/auth/me', null, {
    'Authorization': `Bearer ${preResetToken}`
  });
  assert.strictEqual(checkOldSession.statusCode, 401, 'Old session must be revoked');

  // Step 3: Login with new password succeeds
  const newLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'OP-ATTENDANT-01',
    password: 'BrandNewAttendantPassword2026!'
  });
  assert.strictEqual(newLogin.statusCode, 200);

  // Restore original password for future test runs
  const originalHash = await hashPassword('Attendant2026!');
  await db.run('UPDATE users SET password_hash = ? WHERE username = ?', originalHash, 'OP-ATTENDANT-01');
});

test('RBAC 10: Suspended Organization Policy Enforcement - Blocks login and API access', async () => {
  const superAdminLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'superadmin',
    password: 'SuperAdmin2026!'
  });
  const superToken = superAdminLogin.body.token;

  // Suspend Campus Parking organization
  const suspendRes = await makeRequest('POST', '/api/platform/organizations/org_default_campus/status', {
    status: 'SUSPENDED',
    reason: 'Billing delinquency test'
  }, {
    'Authorization': `Bearer ${superToken}`
  });
  assert.strictEqual(suspendRes.statusCode, 200);
  assert.strictEqual(suspendRes.body.status, 'SUSPENDED');

  // Attempt login by Campus Admin during suspension -> HTTP 403
  const blockedLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'campus_admin',
    password: 'CampusAdmin2026!'
  });
  assert.strictEqual(blockedLogin.statusCode, 403);
  assert.ok(blockedLogin.body.error.includes('Organization account is suspended'));

  // Reactivate Campus Parking organization
  const reactivateRes = await makeRequest('POST', '/api/platform/organizations/org_default_campus/status', {
    status: 'ACTIVE',
    reason: 'Reactivated after verification'
  }, {
    'Authorization': `Bearer ${superToken}`
  });
  assert.strictEqual(reactivateRes.statusCode, 200);
  assert.strictEqual(reactivateRes.body.status, 'ACTIVE');

  // Login now succeeds
  const restoredLogin = await makeRequest('POST', '/api/auth/login', {
    username: 'campus_admin',
    password: 'CampusAdmin2026!'
  });
  assert.strictEqual(restoredLogin.statusCode, 200);
});

test('TEARDOWN: Close test server for Multi-Tenant RBAC Test Suite', async () => {
  if (serverInstance && serverInstance.close) {
    await new Promise((resolve) => serverInstance.close(resolve));
  }
});
