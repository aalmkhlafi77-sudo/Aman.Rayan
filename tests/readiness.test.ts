import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { validateStartup } from '../server/config/env';
import { decryptBatch } from '../src/services/decryptBatch';

const random = () => randomBytes(32).toString('hex');
const origin = 'https://vault.fixture.test';
const env = {
  isProduction: true, nodeEnv: 'production', port: 3000, publicOrigin: origin,
  dbHost: 'localhost', dbPort: 3306, dbName: 'fixture', dbUser: 'app', dbPassword: random(),
  sessionSecret: random(), amanBootstrapToken: '', webauthnRpName: 'Fixture',
  webauthnOrigin: origin, webauthnRpId: 'vault.fixture.test',
};
const raw = {
  NODE_ENV: 'production', VITE_APP_MODE: 'production', PUBLIC_ORIGIN: origin,
  DB_HOST: env.dbHost, DB_PORT: '3306', DB_NAME: env.dbName, DB_USER: env.dbUser,
  DB_PASSWORD: env.dbPassword, SESSION_SECRET: env.sessionSecret, AMAN_AUTH_PEPPER: random(),
  AMAN_DB_TARGET: 'localhost|3306|fixture|app',
};

test('startup requires explicit deployment target, origin, client mode and independent secrets', () => {
  validateStartup(env, raw);
  for (const key of Object.keys(raw)) {
    assert.throws(() => validateStartup(env, {...raw, [key]: undefined}), Error, key);
  }
  for (const change of [
    {dbPort: NaN}, {dbPort: 65536}, {publicOrigin: 'http://vault.fixture.test'},
    {publicOrigin: origin + '/'}, {webauthnRpId: ''}, {webauthnOrigin: ''},
    {webauthnRpId: 'fixture.test'}, {dbUser: 'other'}, {sessionSecret: 'x'.repeat(64)},
    {sessionSecret: raw.AMAN_AUTH_PEPPER}, {dbPassword: 'CHANGE_ME'},
  ]) assert.throws(() => validateStartup({...env,...change},raw));
  for (const change of [
    {AMAN_AUTH_PEPPER: '0'.repeat(64)}, {AMAN_AUTH_PEPPER: random().slice(1)},
    {AMAN_MIGRATION_TOKEN: env.sessionSecret}, {AMAN_TRUST_PROXY: 'yes'},
    {VITE_APP_MODE: 'preview'}, {NODE_ENV: 'prod'}, {AMAN_PEPPER_ID:'1:2'},
  ]) assert.throws(() => validateStartup(env,{...raw,...change}));
  const sentinel = random();
  assert.throws(() => validateStartup(env,{...raw,VITE_APP_MODE:sentinel}),
    (err: Error) => !err.message.includes(sentinel));
});

test('development server requires explicit loopback origin and database', () => {
  const dev = {...env,isProduction:false,nodeEnv:'development',publicOrigin:'http://localhost:3000'};
  const local = {...raw,NODE_ENV:'development',PUBLIC_ORIGIN:dev.publicOrigin};
  validateStartup(dev,local);
  assert.throws(() => validateStartup({...dev,dbHost:'remote.test'},local));
  assert.throws(() => validateStartup({...dev,publicOrigin:origin},local));
});

test('bounded decryption preserves ordering, stops after lock and rejects partial results', async () => {
  const rows = Array.from({length: 300}, (_, i) => i);
  let active = 0, peak = 0, calls = 0;
  const result = await decryptBatch(rows, async i => {
    calls++;
    peak = Math.max(++active, peak);
    await Promise.resolve();
    active--;
    return i;
  }, () => true);
  assert.deepEqual(result,rows);
  assert.equal(calls,rows.length);
  assert.equal(peak,16);
  calls = 0;
  await assert.rejects(decryptBatch(rows,async i => {calls++;return i},() => calls === 0));
  assert.equal(calls,16);
  await assert.rejects(decryptBatch(rows,async i => {if(i===55)throw Error('invalid');return i},()=>true),/invalid/);
});
