/**
 * eParkNiyantran - Neon PostgreSQL Credential Rotation & Role Separation
 * 
 * 1. Connects as neondb_owner (using current credentials)
 * 2. Generates new high-entropy passwords for both neondb_owner and epark_app
 * 3. Creates/configures epark_app with least-privilege DML permissions (no DDL)
 * 4. Rotates neondb_owner password (invalidating the compromised password)
 * 5. Verifies epark_app can connect and perform DML
 * 6. Verifies epark_app is blocked from DDL (CREATE TABLE fails with permission denied)
 * 7. Verifies the old neondb_owner password no longer authenticates
 * 8. Never prints raw credentials or connection strings
 */

const { Client } = require('pg');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns');
const { execSync } = require('node:child_process');

const OLD_PASSWORD = process.env.COMPROMISED_PASSWORD;
if (!OLD_PASSWORD) {
  console.error('❌ COMPROMISED_PASSWORD environment variable required for initial authentication');
  process.exit(1);
}

const NEON_HOST = 'ep-royal-star-a1k8v5ih-pooler.ap-southeast-1.aws.neon.tech';
const NEON_DB = 'neondb';

// Helper for DNS fallback
async function resolveHost(hostname) {
  const isResolvable = await new Promise(r => dns.lookup(hostname, err => r(!err)));
  if (isResolvable) return hostname;
  const resolver = new dns.promises.Resolver();
  resolver.setServers(['8.8.8.8', '1.1.1.1']);
  const ips = await resolver.resolve4(hostname);
  return ips[0];
}

function generateSecurePassword() {
  // 32-character high-entropy alphanumeric string safe for URI encoding without special character ambiguities
  return 'epark_' + crypto.randomBytes(24).toString('base64url');
}

async function createClient(user, password, hostIp, servername) {
  const client = new Client({
    host: hostIp,
    port: 5432,
    user,
    password,
    database: NEON_DB,
    ssl: {
      servername,
      rejectUnauthorized: false
    },
    connectionTimeoutMillis: 10000
  });
  await client.connect();
  return client;
}

async function run() {
  console.log('=================================================================');
  console.log('eParkNiyantran — Neon Credential Rotation & Role Separation');
  console.log('Target Endpoint: postgresql://••••:••••@ep-r••••.tech:5432/neondb');
  console.log('=================================================================');

  const resolvedIp = await resolveHost(NEON_HOST);
  console.log('\n--> [1] Connecting with current owner credentials...');
  const adminClient = await createClient('neondb_owner', OLD_PASSWORD, resolvedIp, NEON_HOST);
  console.log('    ✓ Connected as neondb_owner');

  const newOwnerPassword = generateSecurePassword();
  const newAppPassword = generateSecurePassword();

  console.log('\n--> [2] Provisioning dedicated least-privilege role: epark_app...');
  // SQL to create or update epark_app
  await adminClient.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'epark_app') THEN
        CREATE ROLE epark_app WITH LOGIN PASSWORD '${newAppPassword}';
      ELSE
        ALTER ROLE epark_app WITH LOGIN PASSWORD '${newAppPassword}';
      END IF;
    END
    $$;
  `);
  console.log('    ✓ Role epark_app created/updated with new credential');

  console.log('\n--> [3] Granting least-privilege DML permissions to epark_app...');
  await adminClient.query('GRANT CONNECT ON DATABASE neondb TO epark_app;');
  await adminClient.query('GRANT USAGE ON SCHEMA public TO epark_app;');
  await adminClient.query('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO epark_app;');
  await adminClient.query('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO epark_app;');

  // Configure default privileges for future migrations run by neondb_owner
  await adminClient.query(`
    ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
      GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO epark_app;
  `);
  await adminClient.query(`
    ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
      GRANT USAGE, SELECT ON SEQUENCES TO epark_app;
  `);
  console.log('    ✓ DML permissions granted (SELECT, INSERT, UPDATE, DELETE)');
  console.log('    ✓ Default privileges configured for future migrations');

  console.log('\n--> [4] Rotating neondb_owner password (invalidating compromised credential)...');
  await adminClient.query(`ALTER ROLE neondb_owner WITH PASSWORD '${newOwnerPassword}';`);
  console.log('    ✓ neondb_owner password rotated successfully');
  await adminClient.end();

  // ---------------------------------------------------------------------------
  // Verification 1: Verify epark_app connects and can perform DML
  // ---------------------------------------------------------------------------
  console.log('\n--> [5] Verifying epark_app authentication and DML operations...');
  const appClient = await createClient('epark_app', newAppPassword, resolvedIp, NEON_HOST);
  const whoami = await appClient.query('SELECT current_user, current_database();');
  console.log(`    ✓ Authenticated as: [${whoami.rows[0].current_user}] in [${whoami.rows[0].current_database}]`);

  const slotsCount = await appClient.query('SELECT count(*) as count FROM slots;');
  console.log(`    ✓ DML SELECT verified: ${slotsCount.rows[0].count} slots read`);

  // Test insert & delete on audit_events
  const testAuditId = 'AUDIT-ROTATION-TEST-' + Date.now();
  await appClient.query(
    "INSERT INTO audit_events (audit_id, entity_type, entity_id, action, operator_id, timestamp) VALUES ($1, 'SECURITY', 'CREDENTIAL_ROTATION', 'ROLE_VERIFIED', 'PROVISIONING_AGENT', NOW());",
    [testAuditId]
  );
  console.log('    ✓ DML INSERT verified: audit record created');
  await appClient.query("DELETE FROM audit_events WHERE audit_id = $1;", [testAuditId]);
  console.log('    ✓ DML DELETE verified: test record removed');

  // ---------------------------------------------------------------------------
  // Verification 2: Verify epark_app is BLOCKED from DDL (Principle of Least Privilege)
  // ---------------------------------------------------------------------------
  console.log('\n--> [6] Verifying epark_app is blocked from DDL (least-privilege enforcement)...');
  let ddlBlocked = false;
  try {
    await appClient.query('CREATE TABLE fail_security_check (id int);');
  } catch (ddlErr) {
    if (ddlErr.code === '42501' || ddlErr.message.includes('permission denied')) {
      ddlBlocked = true;
      console.log(`    ✓ DDL CREATE TABLE successfully BLOCKED: ${ddlErr.message}`);
    } else {
      throw ddlErr;
    }
  }
  await appClient.end();
  if (!ddlBlocked) {
    throw new Error('SECURITY VIOLATION: epark_app was able to execute DDL CREATE TABLE! Must be restricted to DML only.');
  }

  // ---------------------------------------------------------------------------
  // Verification 3: Verify old compromised neondb_owner password is REJECTED
  // ---------------------------------------------------------------------------
  console.log('\n--> [7] Verifying old compromised neondb_owner password is now REJECTED...');
  let oldAuthRejected = false;
  try {
    await createClient('neondb_owner', OLD_PASSWORD, resolvedIp, NEON_HOST);
  } catch (authErr) {
    if (authErr.code === '28P01' || authErr.message.includes('password authentication failed')) {
      oldAuthRejected = true;
      console.log(`    ✓ Old exposed password successfully REJECTED: ${authErr.message}`);
    } else {
      throw authErr;
    }
  }
  if (!oldAuthRejected) {
    throw new Error('CRITICAL SECURITY ERROR: Old neondb_owner password is still accepted!');
  }

  // ---------------------------------------------------------------------------
  // Verification 4: Verify NEW neondb_owner password connects
  // ---------------------------------------------------------------------------
  console.log('\n--> [8] Verifying NEW neondb_owner password authenticates...');
  const newOwnerClient = await createClient('neondb_owner', newOwnerPassword, resolvedIp, NEON_HOST);
  const ownerCheck = await newOwnerClient.query('SELECT current_user;');
  console.log(`    ✓ New neondb_owner password verified: authenticated as [${ownerCheck.rows[0].current_user}]`);
  await newOwnerClient.end();

  // ---------------------------------------------------------------------------
  // Secure Storage for Secret Manager & GitHub Secrets
  // ---------------------------------------------------------------------------
  console.log('\n--> [9] Saving rotated connection strings to secure staging directory...');
  const stagingDir = path.join(__dirname, '../.secure_staging');
  if (!fs.existsSync(stagingDir)) {
    fs.mkdirSync(stagingDir, { mode: 0o700, recursive: true });
  }

  const appConnectionUrl = `postgresql://epark_app:${newAppPassword}@${NEON_HOST}/neondb?sslmode=require&channel_binding=require`;
  const ownerConnectionUrl = `postgresql://neondb_owner:${newOwnerPassword}@${NEON_HOST}/neondb?sslmode=require&channel_binding=require`;

  const appSecretPath = path.join(stagingDir, 'epark-database-url.secret');
  fs.writeFileSync(appSecretPath, appConnectionUrl, { mode: 0o600 });

  const ownerSecretPath = path.join(stagingDir, 'neondb_owner.secret');
  fs.writeFileSync(ownerSecretPath, ownerConnectionUrl, { mode: 0o600 });

  console.log('    ✓ Staged rotated epark_app URL to .secure_staging/epark-database-url.secret (chmod 600)');
  console.log('    ✓ Staged rotated neondb_owner URL to .secure_staging/neondb_owner.secret (chmod 600)');

  // Update GitHub Actions secret DATABASE_URL with the new owner connection string
  console.log('\n--> [10] Updating GitHub Actions repository secret DATABASE_URL with rotated owner URL...');
  execSync(`gh secret set DATABASE_URL < "${ownerSecretPath}"`, { stdio: 'inherit' });
  console.log('    ✓ GitHub Actions secret DATABASE_URL successfully updated via stdin');

  console.log('\n=================================================================');
  console.log('🎉 CREDENTIAL ROTATION & ROLE SEPARATION COMPLETED SUCCESSFULLY!');
  console.log('=================================================================\n');
}

run().catch(err => {
  console.error('\n❌ ROTATION FAILED:', err.message);
  process.exit(1);
});
