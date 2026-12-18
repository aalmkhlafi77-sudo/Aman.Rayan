import {runTransfer,resolveTransfer,TransferError} from '../services/transferClient';
import {ask,askPin,newBundle} from '../services/dialog';
import {migrateClient} from '../services/migrate';
import {openWithSecret,openBox,runtimeKey,type KeyBox} from '../services/v3';
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import {
  performBiometricAuthentication,
  performBiometricEnrollment,
  zeroUint8Array,
  type StagedAssertionChallenge,
} from '../services/biometricAuth';
import { unwrapMasterKeyWithBiometricPrf } from '../services/crypto';
import type {
  AppSettings,
  AuditAction,
  AuditEvent,
  BiometricStatus,
  Category,
  CategoryInput,
  EncryptedVaultItem,
  EncryptedVaultItemInput,
  VaultSnapshot,
} from '../types/aman';
import type {
  AmanDataAdapter,
  AuthStatusResponse,
  BatchImportRequest,
  BatchImportResponse,
  UnlockResponse,
} from './AmanDataAdapter';

export class ApiDataAdapter implements AmanDataAdapter {
  private csrfToken = '';

  private async request<T>(url: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (!headers.has('Content-Type') && init.body) {
      headers.set('Content-Type', 'application/json');
    }
    if (this.csrfToken && init.method && init.method !== 'GET') {
      headers.set('X-CSRF-Token', this.csrfToken);
    }

    let response: Response;
    try {
      response = await fetch(url, {
        ...init,
        credentials: 'include',
        headers,
      });
    } catch {
      throw new Error('تعذر الحفظ على الخادم — تعذر الاتصال بخادم قاعدة البيانات');
    }

    const contentType = response.headers.get('content-type') || '';
    const payload = contentType.includes('application/json')
      ? await response.json().catch(() => ({}))
      : {};

    if (!response.ok) {
      if(response.status===401&&!url.startsWith('/api/auth/')){
        this.csrfToken='';window.dispatchEvent(new Event('aman-session-ended'));
      }
      const serverMessage =
        typeof (payload as { error?: unknown }).error === 'string'
          ? (payload as { error: string }).error
          : 'تعذر الحفظ على الخادم';
      throw new Error(serverMessage);
    }

    if (
      payload &&
      typeof payload === 'object' &&
      typeof (payload as { csrfToken?: unknown }).csrfToken === 'string'
    ) {
      this.csrfToken = (payload as { csrfToken: string }).csrfToken;
    }

    return payload as T;
  }

  async getAuthStatus(): Promise<AuthStatusResponse> {
    return this.request<AuthStatusResponse>('/api/auth/status', { method: 'GET' });
  }

  private post<T>(path:string,body:unknown):Promise<T>{
    return this.request<T>('/api/auth/'+path,{method:'POST',body:JSON.stringify(body)});
  }

  async setupOwner(pin:string,_unused:string,_wrapped:string,bootstrapToken?:string){
    const {bundle}=await newBundle();
    return this.request<{csrfToken?:string}>('/api/auth/setup',{
      method:'POST',headers:{'X-AMAN-Bootstrap-Token':bootstrapToken||''},body:JSON.stringify({pin,bundle})
    });
  }

  async unlock(pin:string):Promise<UnlockResponse>{
    const result=await this.post<{box:KeyBox;migrationRequired?:boolean}>('unlock',{pin});
    if(result.migrationRequired){
      await migrateClient(pin,(step,body)=>this.post('migration/'+step,body));
      this.csrfToken='';
      try{sessionStorage.setItem('aman.upgraded','1')}catch{}
      location.reload();
      throw Error('تمت الترقية. افتح الخزنة مجدداً');
    }
    const [phrase]=await ask('فتح الخزنة',['عبارة الفتح أو مفتاح الاسترداد']);
    const {key,proof}=await openWithSecret(result.box,phrase);
    await this.post('unlock',{pin,proof});
    return {key,pinSalt:'',wrappedMasterKey:''};
  }

  async recover(){
    const [service,secret]=await ask('استرداد الوصول',['رمز استرداد الخدمة','مفتاح فك التشفير أو العبارة']);
    const {box}=await this.post<{box:KeyBox}>('recover',{service});
    const {dek,proof}=await openWithSecret(box,secret);
    const [newPin,confirm]=await ask('تعيين رمز العجلات',['الرمز الجديد','تأكيد الرمز'],'ستُلغى الجلسات والأجهزة والرموز السابقة.');
    if(!/^\d{6}$/.test(newPin)||newPin!==confirm)throw Error('تحقق من رمز العجلات');
    const {bundle}=await newBundle(dek,box.generation);
    await this.post('recover',{service,proof,newPin,bundle});
    location.reload();
  }
  async reauthenticate(){
    await this.post('reauth',{pin:await askPin()});
  }

  async lock(): Promise<void> {
    await this.request('/api/auth/lock', { method: 'POST' });
  }

  async logout(): Promise<void> {
    await this.request('/api/auth/logout', { method: 'POST' });
    this.csrfToken = '';
  }

  async changePin(currentPin:string,newPin:string){
    await this.post('change-pin',{currentPin,newPin});
    this.csrfToken='';
  }

  async getBiometricStatus(): Promise<BiometricStatus> {
    return this.request<BiometricStatus>('/api/auth/biometric/status', { method: 'GET' });
  }

  private async runRegistrationFlow(
    operation: 'enroll' | 'replace',
    pin: string,
    masterKey: CryptoKey
  ): Promise<BiometricStatus> {
    const {box}=await this.post<{box:KeyBox}>('unlock',{pin});
    const [phrase]=await ask('تفويض ربط الجهاز',['عبارة الفتح']);
    const {dek}=await openBox(box,phrase);
    const base = `/api/auth/biometric/${operation}`;
    const { options, prfInput } = await this.request<{
      options: PublicKeyCredentialCreationOptionsJSON;
      prfInput: string;
    }>(`${base}/options`, {
      method: 'POST',
      body: JSON.stringify({ pin }),
    });

    const enrollmentResult = await performBiometricEnrollment({
      options,
      prfInput,
      masterKey:dek,
      onStageAssertion: (challenge, registrationResponse) =>
        this.request<StagedAssertionChallenge>(`${base}/stage`, {
          method: 'POST',
          body: JSON.stringify({ challenge, registrationResponse }),
        }),
    });

    if (enrollmentResult.mode === 'direct') {
      await this.request(`${base}/verify`, {
        method: 'POST',
        body: JSON.stringify({
          challenge: enrollmentResult.challenge,
          registrationResponse: enrollmentResult.registrationResponse,
          hkdfSalt: enrollmentResult.hkdfSalt,
          wrappedMasterKey: enrollmentResult.wrappedMasterKey,
        }),
      });
    } else {
      await this.request(`${base}/finalize`, {
        method: 'POST',
        body: JSON.stringify({
          challenge: enrollmentResult.challenge,
          authenticationResponse: enrollmentResult.authenticationResponse,
          hkdfSalt: enrollmentResult.hkdfSalt,
          wrappedMasterKey: enrollmentResult.wrappedMasterKey,
        }),
      });
    }

    return this.getBiometricStatus();
  }

  async enrollBiometric(pin: string, masterKey: CryptoKey): Promise<BiometricStatus> {
    return this.runRegistrationFlow('enroll', pin, masterKey);
  }

  async replaceBiometric(pin: string, masterKey: CryptoKey): Promise<BiometricStatus> {
    return this.runRegistrationFlow('replace', pin, masterKey);
  }

  async devices(){
    return this.request<{id:string;created:string;updated:string;synced:boolean}[]>('/api/auth/biometric/devices');
  }
  async removeBiometric(pin: string,deviceId?:string): Promise<void> {
    await this.request('/api/auth/biometric/remove', {
      method: 'POST',
      body: JSON.stringify({pin,deviceId}),
    });
  }

  async unlockWithBiometric(): Promise<{ masterKey: CryptoKey }> {
    const { options, prfInput } = await this.request<{
      options: PublicKeyCredentialRequestOptionsJSON;
      prfInput: string;
    }>('/api/auth/biometric/options', {
      method: 'POST',
      body: JSON.stringify({}),
    });

    const assertion = await performBiometricAuthentication({ options, prfInput });
    try {
      const verifyResp = await this.request<{
        ok: boolean;
        hkdfSalt: string;
        prfInput: string;
        wrappedMasterKey: string;
        csrfToken?: string;
      }>('/api/auth/biometric/verify', {
        method: 'POST',
        body: JSON.stringify({
          challenge: assertion.challenge,
          authenticationResponse: assertion.authenticationResponse,
        }),
      });

      const masterKey = await unwrapMasterKeyWithBiometricPrf(
        verifyResp.wrappedMasterKey,
        assertion.prfOutputCopy,
        verifyResp.hkdfSalt
      );
      return { masterKey:await runtimeKey(masterKey) };
    } finally {
      zeroUint8Array(assertion.prfOutputCopy);
    }
  }

  async getVault(): Promise<VaultSnapshot> {
    return this.request<VaultSnapshot>('/api/vault', { method: 'GET' });
  }

  async createItem(item: EncryptedVaultItemInput): Promise<EncryptedVaultItem> {
    return this.request<EncryptedVaultItem>('/api/vault', {
      method: 'POST',
      body: JSON.stringify(item),
    });
  }

  async updateItem(id: string, item: EncryptedVaultItemInput): Promise<EncryptedVaultItem> {
    return this.request<EncryptedVaultItem>(`/api/vault/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(item),
    });
  }

  async deleteItem(id: string): Promise<void> {
    await this.request(`/api/vault/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async getCategories(): Promise<Category[]> {
    return this.request<Category[]>('/api/categories', { method: 'GET' });
  }

  async saveCategory(category: CategoryInput): Promise<Category> {
    return this.request<Category>('/api/categories', {
      method: 'POST',
      body: JSON.stringify(category),
    });
  }

  async deleteCategory(id: string): Promise<void> {
    await this.request(`/api/categories/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  private transferring = false;
  private sendPart = (url:string, body:object) =>
    this.request<{operation?:string;state?:string;ok?:boolean}>(url,{method:'POST',body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});

  async reconcileTransfers(){
    const results:string[]=[];
    let pending:string[];
    try{pending=Object.keys(localStorage).filter(k=>k.startsWith('aman.pending.'))}
    catch{return results} // Storage unavailable: allow reading, never start a transfer without a receipt.
    for(const key of pending){
      const state=await resolveTransfer(this.sendPart,key.slice('aman.pending.'.length)).catch(()=>null);
      if(!state){results.push('unknown');continue}
      localStorage.removeItem(key);
      results.push(state);
    }
    return results;
  }

  async batchImport(payload: BatchImportRequest): Promise<BatchImportResponse> {
    if(this.transferring)throw Error('عملية أخرى قيد التنفيذ');
    this.transferring=true;
    try{
      if(Object.keys(localStorage).some(k=>k.startsWith('aman.pending.')))throw new TransferError('unknown');
      await runTransfer(payload,this.sendPart,askPin,
        op=>localStorage.setItem('aman.pending.'+op,'1'),
        op=>localStorage.removeItem('aman.pending.'+op));
      try{
        const {items,categories}=await this.request<VaultSnapshot>('/api/vault',{method:'GET',signal:AbortSignal.timeout(120000)});
        if(!Array.isArray(items)||!Array.isArray(categories))throw Error();
        return {items,categories,importedCount:payload.items.length};
      }catch{throw new TransferError('committed')}
    }finally{this.transferring=false}
  }

  async getAuditEvents(): Promise<AuditEvent[]> {
    return this.request<AuditEvent[]>('/api/audit', { method: 'GET' });
  }

  async recordAuditEvent(action: AuditAction, summary: string): Promise<void> {
    await this.request('/api/audit', {
      method: 'POST',
      body: JSON.stringify({ action, summary }),
    });
  }

  async saveSettings(settings: AppSettings): Promise<AppSettings> {
    return this.request<AppSettings>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify({...settings,pin:await askPin()}),
    });
  }

  async wipeVault(pin: string): Promise<void> {
    await this.request('/api/wipe', {
      method: 'POST',
      body: JSON.stringify({ pin }),
    });
    this.csrfToken = '';
  }
}
