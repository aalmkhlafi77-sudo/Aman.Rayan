import {checkPin,makeVerifier,digest} from '../security/verifier';
import {parseBundle,matches} from '../security/bundle';
import {activeSessionSQL} from '../db/pool';
import {pinGate,resetPinGate,clearPinReservations} from '../middleware/security';
import crypto from 'node:crypto';
import { Router, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import { serverEnv } from '../config/env';
import { pool, toSqlDateTime, withTransaction } from '../db/pool';
import {
  createRateLimiter,
  requireCsrf,
  requireSession,
  SESSION_COOKIE_NAME,
  type AuthenticatedRequest,
} from '../middleware/security';
import {
  generateRandomToken,
  validateBootstrapToken,
} from '../security/crypto';
import { migration } from './migration';
import { biometricRouter } from './biometric';

interface OwnerRow extends RowDataPacket {
  id: number;
  pin_salt: string;
  pin_verifier: string;
  wrapped_master_key: string;
}

interface SessionRow extends RowDataPacket {
  id: string;
  csrf_token: string;
}

export const authRouter = Router();
authRouter.use('/migration',migration);
authRouter.use('/biometric', biometricRouter);


const setupRateLimiter = createRateLimiter(5, 15 * 60 * 1000);

function setSessionCookie(res: Response, sessionId: string): void {
  res.cookie(SESSION_COOKIE_NAME, sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: serverEnv.isProduction,
    maxAge: 12 * 60 * 60 * 1000,
    path: '/',
  });
}

authRouter.get('/status', async (req, res) => {
  try {
    const [owners] = await pool.execute<OwnerRow[]>(
      'SELECT id FROM owner_security WHERE id = 1 LIMIT 1'
    );
    const initialized = owners.length > 0;
    let unlocked = false;
    let csrfToken: string | undefined;

    const sessionId = req.cookies?.[SESSION_COOKIE_NAME];
    if (initialized && typeof sessionId === 'string' && sessionId) {
      const [sessions] = await pool.execute<SessionRow[]>(
        activeSessionSQL,[digest(sessionId)]
      );
      if (sessions[0]) {
        unlocked = true;
        csrfToken = sessions[0].csrf_token;
      }
    }

    res.json({ initialized, unlocked, csrfToken });
  } catch {
    res.status(503).json({ error: 'تعذر الاتصال بقاعدة البيانات' });
  }
});

async function handleOwnerBootstrapSetup(
  req: import('express').Request,
  res: Response
): Promise<void> {
  try {
    const [existingBefore] = await pool.execute<OwnerRow[]>(
      'SELECT id FROM owner_security WHERE id = 1 LIMIT 1'
    );
    if (existingBefore.length > 0) {
      res.status(409).json({ error: 'تم تهيئة الخزنة مسبقاً' });
      return;
    }

    const tokenCheck = validateBootstrapToken(
      req.headers['x-aman-bootstrap-token'],
      serverEnv.amanBootstrapToken
    );
    if (!tokenCheck.valid) {
      res.status(403).json({ error: tokenCheck.error });
      return;
    }

    const {pin,bundle}=req.body;
    if(typeof pin!=='string'||!/^\d{6}$/.test(pin)){
      res.status(400).json({error:'رمز غير صالح'});return;
    }
    const wrappedMasterKey=JSON.stringify(parseBundle(bundle));
    const {salt:pinSalt,hash:pinVerifier}=await makeVerifier(pin);
    await withTransaction(async (conn) => {
      const [existing] = await conn.execute<OwnerRow[]>(
        'SELECT id FROM owner_security WHERE id = 1 LIMIT 1 FOR UPDATE'
      );
      if (existing.length > 0) {
        const err = new Error('تم تهيئة الخزنة مسبقاً');
        (err as Error & { statusCode?: number }).statusCode = 409;
        throw err;
      }

      const now = toSqlDateTime();

      await conn.execute(
        `INSERT INTO owner_security (id, pin_salt, pin_verifier, wrapped_master_key, created_at, updated_at)
         VALUES (1, ?, ?, ?, ?, ?)`,
        [pinSalt, pinVerifier, wrappedMasterKey, now, now]
      );

      await conn.execute(
        `INSERT INTO app_settings (id, auto_lock_minutes, clipboard_clear_seconds, updated_at)
         VALUES (1, 5, 20, ?)
         ON DUPLICATE KEY UPDATE updated_at = VALUES(updated_at)`,
        [now]
      );

      await conn.execute(
        `INSERT INTO audit_events (id, action, summary, created_at)
         VALUES (?, 'pin_changed', 'تهيئة رمز أمان الخاص بالمالك', ?)`,
        [crypto.randomUUID(), now]
      );
    });

    res.status(201).json({ ok: true });
  } catch (err) {
    const status = (err as Error & { statusCode?: number }).statusCode || 503;
    res.status(status).json({
      error: status === 409 ? 'تم تهيئة الخزنة مسبقاً' : 'تعذر الحفظ على الخادم',
    });
  }
}

authRouter.post('/setup', setupRateLimiter, handleOwnerBootstrapSetup);
authRouter.post('/bootstrap', setupRateLimiter, handleOwnerBootstrapSetup);

authRouter.post('/unlock', pinGate, async (req, res) => {
  const { pin } = req.body as Record<string, unknown>;
  if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) {
    res.status(400).json({ error: 'رمز أمان غير صحيح' });
    return;
  }

  try {
    const [owners] = await pool.execute<OwnerRow[]>(
      'SELECT id, pin_salt, pin_verifier, wrapped_master_key FROM owner_security WHERE id = 1 LIMIT 1'
    );
    const owner = owners[0];
    if (!owner) {
      res.status(404).json({ error: 'لم يتم تهيئة الخزنة بعد' });
      return;
    }

    if(!owner.pin_verifier.startsWith('argon2id:')){
      res.json({migrationRequired:true});return;
    }
    const valid = await checkPin(pin, owner.pin_salt, owner.pin_verifier);
    const now = toSqlDateTime();

    if (!valid) {
      await pool.execute(
        `INSERT INTO audit_events (id, action, summary, created_at)
         VALUES (?, 'login_failed', 'محاولة إدخال رمز أمان غير صحيح', ?)`,
        [crypto.randomUUID(), now]
      );
      res.status(401).json({ error: 'رمز أمان غير صحيح' });
      return;
    }

    const bundle=parseBundle(owner.wrapped_master_key);
    if(!req.body.proof){res.json({box:bundle.box});return}
    if(!matches(req.body.proof,bundle.proofHash)){res.status(401).json({error:'تعذر التحقق'});return}
    const priorSessionId = req.cookies?.[SESSION_COOKIE_NAME];
    const sessionId = generateRandomToken(32);
    const csrfToken = generateRandomToken(24);
    const expiresAt = toSqlDateTime(new Date(Date.now() + 12 * 60 * 60 * 1000));

    await withTransaction(async (conn) => {
      const [fresh]=await conn.execute<OwnerRow[]>('SELECT pin_verifier,wrapped_master_key FROM owner_security WHERE id=1 FOR UPDATE');
      if(fresh[0]?.pin_verifier!==owner.pin_verifier||fresh[0].wrapped_master_key!==owner.wrapped_master_key)throw Error('Changed');
      await clearPinReservations(conn,req.ip);
      await conn.execute('DELETE FROM sessions WHERE expires_at <= UTC_TIMESTAMP()');
      if (typeof priorSessionId === 'string' && priorSessionId) {
        await conn.execute('DELETE FROM sessions WHERE id = ?', [digest(priorSessionId)]);
      }
      await conn.execute(
        `INSERT INTO sessions (id, csrf_token, expires_at, created_at,last_seen)
         VALUES (?, ?, ?, ?,UTC_TIMESTAMP())`,
        [digest(sessionId), csrfToken, expiresAt, now]
      );
      await conn.execute(
        `INSERT INTO audit_events (id, action, summary, created_at)
         VALUES (?, 'login_success', 'تم فتح الخزنة بنجاح', ?)`,
        [crypto.randomUUID(), now]
      );
    });

    setSessionCookie(res, sessionId);
    res.json({
      ok: true,
      csrfToken,
    });
  } catch {
    res.status(503).json({ error: 'تعذر التحقق على الخادم' });
  }
});

authRouter.post('/lock', requireSession, requireCsrf, async (req: AuthenticatedRequest, res) => {
  try {
    if (req.sessionId) {
      await pool.execute('DELETE FROM sessions WHERE id = ?', [req.sessionId]);
    }
    await pool.execute(
      `INSERT INTO audit_events (id, action, summary, created_at)
       VALUES (?, 'lock', 'تم قفل الخزنة', ?)`,
      [crypto.randomUUID(), toSqlDateTime()]
    );
  } catch {
    res.clearCookie(SESSION_COOKIE_NAME,{path:'/'});
    res.status(503).json({error:'لم يتم تأكيد إبطال الجلسة على الخادم'});return;
  }
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

authRouter.post('/logout', requireSession, requireCsrf, async (req: AuthenticatedRequest, res) => {
  try {
    if (req.sessionId) {
      await pool.execute('DELETE FROM sessions WHERE id = ?', [req.sessionId]);
    }
    await pool.execute(
      `INSERT INTO audit_events (id, action, summary, created_at)
       VALUES (?, 'logout', 'تم تسجيل الخروج من الجلسة', ?)`,
      [crypto.randomUUID(), toSqlDateTime()]
    );
  } catch {
    res.clearCookie(SESSION_COOKIE_NAME,{path:'/'});
    res.status(503).json({error:'لم يتم تأكيد إبطال الجلسة على الخادم'});return;
  }
  res.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});


authRouter.post('/change-pin',requireSession,requireCsrf,pinGate,async(req,res)=>{
  try{
    const {currentPin,newPin}=req.body;
    if(typeof newPin!=='string'||!/^\d{6}$/.test(newPin))throw Error();
    await withTransaction(async c=>{
      const [rows]=await c.query<OwnerRow[]>('SELECT * FROM owner_security WHERE id=1 FOR UPDATE');
      const owner=rows[0];
      if(!await checkPin(currentPin,owner.pin_salt,owner.pin_verifier))throw Error();
      const {salt,hash}=await makeVerifier(newPin);
      await c.execute('UPDATE owner_security SET pin_salt=?,pin_verifier=?,updated_at=UTC_TIMESTAMP() WHERE id=1',[salt,hash]);
      await c.query('DELETE FROM sessions');
      await c.query('DELETE FROM webauthn_challenges');
      await c.execute("INSERT INTO audit_events VALUES (?, 'pin_changed', 'تغيير رمز الأمان', UTC_TIMESTAMP())",[crypto.randomUUID()]);
    });
    res.clearCookie(SESSION_COOKIE_NAME,{path:'/'});
    res.json({ok:true});
  }catch{res.status(403).json({error:'تعذر تغيير الرمز'})}
});

authRouter.post('/reauth',requireSession,requireCsrf,pinGate,async(req,res)=>{
  try{
    const [rows]=await pool.query<OwnerRow[]>('SELECT pin_salt,pin_verifier FROM owner_security WHERE id=1');
    if(!await checkPin(req.body.pin,rows[0].pin_salt,rows[0].pin_verifier))throw Error();
    await resetPinGate(req);
    res.json({ok:true});
  }catch{res.status(403).json({error:'تعذر تأكيد الهوية'})}
});

authRouter.post('/recover',createRateLimiter(6,600000,'recovery',true),async(req,res)=>{
  try{
    const {service,proof,newPin,bundle}=req.body;
    const result=await withTransaction(async c=>{
      const [rows]=await c.query<OwnerRow[]>('SELECT wrapped_master_key FROM owner_security WHERE id=1 FOR UPDATE');
      const current=parseBundle(rows[0].wrapped_master_key);
      if(!matches(service,current.serviceHash))throw Error();
      if(!proof)return {box:current.box};
      if(!matches(proof,current.proofHash)||typeof newPin!=='string'||!/^\d{6}$/.test(newPin))throw Error();
      const next=parseBundle(bundle);
      if(next.box.generation!==current.box.generation||next.serviceHash===current.serviceHash||next.proofHash===current.proofHash)throw Error();
      const {salt,hash}=await makeVerifier(newPin);
      await c.execute('UPDATE owner_security SET pin_verifier=?,pin_salt=?,wrapped_master_key=?,updated_at=UTC_TIMESTAMP() WHERE id=1',[hash,salt,JSON.stringify(next)]);
      await c.query('DELETE FROM sessions');
      await c.query('DELETE FROM webauthn_challenges');
      await c.query('DELETE FROM biometric_credentials');
      await c.execute("INSERT INTO audit_events VALUES (?, 'pin_changed','استرداد المالك وإبطال الأجهزة',UTC_TIMESTAMP())",[crypto.randomUUID()]);
      return {ok:true};
    });
    res.json(result);
  }catch{res.status(403).json({error:'تعذر الاسترداد'})}
});
