import type { NextFunction, Request, Response } from 'express';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { serverEnv } from '../config/env';
import {digest} from '../security/verifier';
import { activeSessionSQL,sessionScope,withTransaction,pool } from '../db/pool';
import { safeTimingCompare } from '../security/crypto';

export const SESSION_COOKIE_NAME = 'aman_session';

export interface AuthenticatedRequest extends Request {
  sessionId?: string;
  csrfToken?: string;
}

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';"
  );
  if(_req.path.startsWith('/api')) res.setHeader('Cache-Control','no-store');
  if(serverEnv.isProduction)res.setHeader('Strict-Transport-Security','max-age=31536000');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
}

export function restrictiveCors(req: Request, res: Response, next: NextFunction): void {
  const origin = req.headers.origin;
  const allowed = serverEnv.publicOrigin;

  if (origin) {
    if (allowed && origin === allowed) {
      res.setHeader('Access-Control-Allow-Origin', allowed);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, X-CSRF-Token, X-AMAN-Bootstrap-Token'
      );
    } else if ((serverEnv.isProduction || allowed) && req.path.startsWith('/api')) {
      res.status(403).json({ error: 'مصدر الطلب غير مسموح به' });
      return;
    }
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

// Retry only known lock errors after withTransaction has rolled back.
// Never retry a lost connection or an uncertain COMMIT.
export async function reserveAttempt<T>(fn:(c:PoolConnection)=>Promise<T>){
  for(let n=0;;n++){
    try{return await withTransaction(fn)}
    catch(error){
      const code=(error as {code?:string}).code;
      if(n>=2||(code!=='ER_LOCK_DEADLOCK'&&code!=='ER_LOCK_WAIT_TIMEOUT'))throw error;
      await new Promise(r=>setTimeout(r,10*(n+1)));
    }
  }
}

// A range DELETE here previously held locks across a competing owner/IP upsert.
// Select candidates without locks and reclaim each expired primary key separately.
export async function pruneLimits(){
  const [rows]=await pool.query<RowDataPacket[]>(
    'SELECT bucket,until_ms FROM aman_limits WHERE until_ms < FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000) LIMIT 200'
  );
  for(const row of rows)await pool.execute(
    'DELETE FROM aman_limits WHERE bucket=? AND until_ms=? AND until_ms < FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000)',
    [row.bucket,row.until_ms]
  );
}

export function createRateLimiter(maxAttempts:number,windowMs:number,scope=String(maxAttempts)+'/'+windowMs,progressive=false){
  return async(req:Request,res:Response,next:NextFunction)=>{
    const keys=['owner','ip:'+req.ip].map(k=>digest(scope+'/'+k));
    try{
      const wait=await reserveAttempt(async c=>{
        const buckets: RowDataPacket[] = [];
        for (const key of keys) {
          await c.execute(
            'INSERT INTO aman_limits VALUES (?,0,0,0) ON DUPLICATE KEY UPDATE bucket=bucket',
            [key]
          );
          const [rows] = await c.execute<RowDataPacket[]>(
            'SELECT * FROM aman_limits WHERE bucket=? FOR UPDATE', [key]
          );
          buckets.push(rows[0]);
        }
        // Measure time after both locks. A queued request may have started before its predecessor.
        const [clock] = await c.query<RowDataPacket[]>(
          'SELECT FLOOR(UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000) AS ms'
        );
        const now = Number(clock[0].ms);
        if (!Number.isSafeInteger(now)) throw Error('Clock unavailable');
        for (const row of buckets) {
          if (row.until_ms <= now) {
            row.hits = 0;
            row.next_ms = 0;
            row.until_ms = now + windowMs;
          }
          if (row.hits >= maxAttempts || row.next_ms > now)
            return Math.max(1, (row.hits >= maxAttempts ? row.until_ms : row.next_ms) - now);
        }
        for (const b of buckets) {
          const delay = progressive && b.hits >= 3 ? Math.min(30000, 500 * 2 ** (b.hits - 3)) : 0;
          await c.execute(
            'UPDATE aman_limits SET hits=?,until_ms=?,next_ms=? WHERE bucket=?',
            [b.hits + 1, b.until_ms, delay ? now + delay : 0, b.bucket]
          );
        }
        return 0;
      });
      if(wait){
        res.setHeader('Retry-After',Math.ceil(wait/1000));
        res.status(429).json({error:'محاولات متقاربة، يرجى الانتظار وإعادة المحاولة'});return;
      }
      if(Math.random()<0.02)void pruneLimits().catch(()=>{});
      next();
    }catch{res.status(503).json({error:'تعذر التحقق من حد المحاولات'})}
  };
}
export const pinGate=createRateLimiter(12,300000,'pin',true);
export async function clearPinReservations(c:PoolConnection,ip:string|undefined){
  for(const key of ['owner','ip:'+ip])
    await c.execute('DELETE FROM aman_limits WHERE bucket=?',[digest('pin/'+key)]);
}
export async function resetPinGate(req:Request){
  await withTransaction(c=>clearPinReservations(c,req.ip));
}

interface SessionRow extends RowDataPacket {
  id: string;
  csrf_token: string;
  expires_at: Date;
}

export async function requireSession(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const sessionId = req.cookies?.[SESSION_COOKIE_NAME];
  if (!sessionId || typeof sessionId !== 'string') {
    res.status(401).json({ error: 'الجلسة غير مصرح بها' });
    return;
  }

  try {
    const [rows] = await pool.execute<SessionRow[]>(
      activeSessionSQL, [digest(sessionId)]
    );
    const session = rows[0];
    if (!session) {
      res.status(401).json({ error: 'انتهت صلاحية الجلسة، يرجى إعادة فتح الخزنة' });
      return;
    }
    await pool.execute('UPDATE sessions SET last_seen=UTC_TIMESTAMP() WHERE id=?',[session.id]);
    req.sessionId = session.id;
    req.csrfToken = session.csrf_token;
    sessionScope.run(session.id,next);
  } catch {
    res.status(503).json({ error: 'تعذر التحقق من الجلسة على الخادم' });
  }
}

export function requireCsrf(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): void {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  const headerToken = req.headers['x-csrf-token'];
  if (
    typeof headerToken !== 'string' ||
    !req.csrfToken ||
    !safeTimingCompare(headerToken, req.csrfToken)
  ) {
    res.status(403).json({ error: 'فشل التحقق الأمني للطلب (CSRF)' });
    return;
  }
  next();
}
