import {pepper} from './security/verifier';
import { readFileSync } from 'node:fs';
import { startTransferCleanup } from './routes/transfers';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookieParser from 'cookie-parser';
import express, { type NextFunction, type Request, type Response } from 'express';
import { serverEnv, validateStartup } from './config/env';
import { ensureSchema } from './db/pool';
import { restrictiveCors, securityHeaders } from './middleware/security';
import { authRouter } from './routes/auth';
import { healthHandler } from './routes/health';
import { apiRouter } from './routes/vault';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', process.env.AMAN_TRUST_PROXY === '1' ? 1 : false);

app.use(securityHeaders);
app.use(restrictiveCors);
app.use(cookieParser());
app.use(express.json({ limit: '4mb' }));

app.use('/api',(req,res,next)=>{
  if(!['GET','HEAD','OPTIONS'].includes(req.method)){
    if(serverEnv.isProduction&&req.headers.origin!==serverEnv.publicOrigin){
      res.status(403).json({error:'مصدر غير مسموح'});return;
    }
    if(!req.is('application/json')&&Number(req.headers['content-length']||0)>0){
      res.status(415).json({error:'تنسيق غير مدعوم'});return;
    }
    if(!req.body||typeof req.body!=='object'||Array.isArray(req.body))req.body={};
  }
  next();
});
app.get('/api/health', healthHandler);
app.use('/api/auth', authRouter);
app.use('/api', apiRouter);
app.use('/api',(_req,res)=>{res.status(404).json({error:'مسار غير متاح'})});

// Serve Vite production build when running built server
const distDir = path.resolve(__dirname, '../dist');
app.use(express.static(distDir));
app.get('*', (_req, res) => {
  res.sendFile(path.join(distDir, 'index.html'));
});

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err && typeof err === 'object' && 'type' in err && err.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'صيغة JSON في الطلب غير صالحة' });
    return;
  }
  if (err && typeof err === 'object' && 'type' in err && err.type === 'entity.too.large') {
    res.status(413).json({ error: 'حجم الطلب يتجاوز الحد الأقصى المسموح' });
    return;
  }
  res.status(500).json({ error: 'حدث خطأ داخلي في الخادم' });
});

async function start(): Promise<void> {
  validateStartup(serverEnv, process.env);
  if (readFileSync(path.join(distDir, 'app-mode.txt'), 'utf8') !== 'production')
    throw Error('Production client build required');
  pepper();
  try {
    await ensureSchema();
  } catch {
    throw new Error('AMAN schema unavailable. Startup stopped.');
  }

  startTransferCleanup();
  const ready = () => {
    console.log(`AMAN server listening on port ${serverEnv.port}`);
  };
  if (serverEnv.isProduction) app.listen(serverEnv.port, ready);
  else app.listen(serverEnv.port, '127.0.0.1', ready);
}

void start();
