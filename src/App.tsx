import { decryptBatch } from './services/decryptBatch';
import {TransferError} from './services/transferClient';
import {ApiDataAdapter} from './adapters/ApiDataAdapter';
import {packItem,unpackItem,seal,unpackCategory} from './services/v3';
import { useCallback, useEffect, useRef, useState } from 'react';
import { dataAdapter } from './adapters';
import type { BatchImportRequest } from './adapters/AmanDataAdapter';
import { AmanRayanEmblem } from './components/AmanRayanEmblem';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ToastContainer } from './components/ToastContainer';
import { PinLockScreen } from './features/auth/PinLockScreen';
import { VaultDashboard } from './features/vault/VaultDashboard';
import {
  detectBiometricCapability,
  mapBiometricError,
} from './services/biometricAuth';
import {
  decryptVaultItem,
  encryptVaultItemInput,
  generateMasterVaultKey,
  generateSaltBase64,
  unwrapMasterKeyWithPin,
  wrapMasterKeyWithPin,
} from './services/crypto';
import {
  getMechanicalAudioConfig,
  setMechanicalAudioConfig,
} from './services/mechanicalAudio';
import type {
  AppSettings,
  AuditEvent,
  BiometricCapability,
  BiometricStatus,
  Category,
  LockState,
  ToastMessage,
  VaultItem,
  VaultItemInput,
} from './types/aman';
import { normalizeCategory } from './utils/normalize';

const online=dataAdapter instanceof ApiDataAdapter;
const readItem=online?unpackItem:decryptVaultItem;
function getDefaultSettings(): AppSettings {
  const audio = getMechanicalAudioConfig();
  return {
    autoLockMinutes: 5,
    clipboardClearSeconds: 20,
    mechanicalSoundsEnabled: audio.enabled,
    mechanicalSoundsVolume: audio.volume,
  };
}

const DEFAULT_SETTINGS: AppSettings = getDefaultSettings();

function AmanApplication() {
  const [lockState, setLockState] = useState<LockState>('loading');
  const [masterKey, setMasterKey] = useState<CryptoKey | null>(null);
  const [items, setItems] = useState<VaultItem[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [auditEvents, setAuditEvents] = useState<AuditEvent[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [biometricStatus, setBiometricStatus] = useState<BiometricStatus | null>(null);
  const [biometricCapability, setBiometricCapability] = useState<BiometricCapability | null>(null);

  const pendingUnlockDataRef = useRef<{
    key: CryptoKey;
    items: VaultItem[];
    categories: Category[];
    settings: AppSettings;
  } | null>(null);

  const notify = useCallback(
    (type: ToastMessage['type'], title: string, description?: string) => {
      const id = crypto.randomUUID();
      setToasts((prev) => [...prev.slice(-3), { id, type, title, description }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 4200);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const unlockEpoch=useRef(0);
  const clearSensitiveMemory = useCallback(() => {
    unlockEpoch.current++;
    pendingUnlockDataRef.current = null;
    document.querySelectorAll<HTMLDialogElement>('dialog.aman-security-dialog').forEach(d=>d.close());
    setMasterKey(null);
    setItems([]);
    setCategories([]);
    setAuditEvents([]);
  }, []);

  const refreshBiometricState = useCallback(async () => {
    try {
      const [status, cap] = await Promise.all([
        dataAdapter.getBiometricStatus(),
        detectBiometricCapability(),
      ]);
      setBiometricStatus(status);
      setBiometricCapability(cap);
    } catch {
      // Keep PIN authentication fully functional even if biometric status fails
    }
  }, []);

  // Initial auth bootstrap
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const [status, bioStatus, bioCap] = await Promise.all([
          dataAdapter.getAuthStatus(),
          dataAdapter.getBiometricStatus().catch(() => null),
          detectBiometricCapability().catch(() => null),
        ]);
        if (!active) return;
        setBiometricStatus(bioStatus);
        setBiometricCapability(bioCap);
        setLockState(status.initialized ? 'locked' : 'setup');
        if(online&&status.initialized){
          try{
            if(sessionStorage.getItem('aman.upgraded')){
              sessionStorage.removeItem('aman.upgraded');
              notify('info','تمت الترقية. افتح الخزنة بالرمز وعبارة الفتح الجديدة.');
            }
          }catch{}
        }
      } catch (err) {
        if (!active) return;
        setLockState('locked');
        notify(
          'error',
          'تعذر الاتصال بالخادم',
          err instanceof Error ? err.message : undefined
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [notify]);

  const decryptAndLoadVault = useCallback(async (key: CryptoKey, epoch: number) => {
    const current = () => epoch === unlockEpoch.current;
    if(dataAdapter instanceof ApiDataAdapter){
      const states=await dataAdapter.reconcileTransfers();
      for(const state of states){
        if(state==='unknown')notify('warning','نتيجة العملية السابقة غير معروفة. الاستيراد موقوف حتى تأكيدها.');
        else notify('info',state==='committed'?'تم تأكيد حفظ العملية السابقة':'لم تُعتمد العملية السابقة');
      }
    }
    const snapshot = await dataAdapter.getVault();
    const decryptedItems = await decryptBatch(snapshot.items, row => readItem(key, row), current);
    const safeCats = online ? await decryptBatch(snapshot.categories, c => unpackCategory(key, c), current)
      :snapshot.categories.map(c=>normalizeCategory(c)).filter((c):c is Category=>c!==null);

    if (!current()) throw Error('الخزنة مقفلة');
    const currentAudio = getMechanicalAudioConfig();
    const resolvedEnabled =
      typeof snapshot.settings?.mechanicalSoundsEnabled === 'boolean'
        ? snapshot.settings.mechanicalSoundsEnabled
        : currentAudio.enabled;
    const resolvedVolume =
      typeof snapshot.settings?.mechanicalSoundsVolume === 'number'
        ? snapshot.settings.mechanicalSoundsVolume
        : currentAudio.volume;
    const syncedAudio = setMechanicalAudioConfig({
      enabled: resolvedEnabled,
      volume: resolvedVolume,
    });

    return {
      items: decryptedItems,
      categories: safeCats,
      settings: {
        ...(snapshot.settings || DEFAULT_SETTINGS),
        mechanicalSoundsEnabled: syncedAudio.enabled,
        mechanicalSoundsVolume: syncedAudio.volume,
      },
    };
  }, [notify]);

  const handleSetupComplete = async (pin: string, bootstrapToken?: string) => {
    if(online)await dataAdapter.setupOwner(pin,'','',bootstrapToken);
    else{
    const pinSalt = generateSaltBase64(16);
    const freshMasterKey = await generateMasterVaultKey();
    const wrappedMasterKey = await wrapMasterKeyWithPin(freshMasterKey, pin, pinSalt);

    await dataAdapter.setupOwner(pin, pinSalt, wrappedMasterKey, bootstrapToken);
    }
    await refreshBiometricState();
    setLockState('locked');
    notify('success', 'تم إنشاء رمز أمان وتهيئة الخزنة بنجاح', 'أدخل الرمز الآن لفتح الخزنة');
  };

  const handleUnlockAttempt = async (
    pin: string
  ): Promise<{ ok: boolean; error?: string }> => {
    const epoch = unlockEpoch.current;
    let authenticated = false;
    try {
      const unlockRes = await dataAdapter.unlock(pin);
      authenticated = true;
      const unwrappedKey = online ? unlockRes.key! : await unwrapMasterKeyWithPin(
        unlockRes.wrappedMasterKey,
        pin,
        unlockRes.pinSalt
      );
      const loaded = await decryptAndLoadVault(unwrappedKey, epoch);
      if (epoch !== unlockEpoch.current) throw Error('الخزنة مقفلة');
      pendingUnlockDataRef.current = {
        key: unwrappedKey,
        ...loaded,
      };
      return { ok: true };
    } catch (err) {
      clearSensitiveMemory();
      if (online && authenticated) await dataAdapter.lock().catch(() => undefined);
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'رمز أمان غير صحيح',
      };
    }
  };

  const handleBiometricUnlockAttempt = async (): Promise<{
    ok: boolean;
    cancelled?: boolean;
    error?: string;
  }> => {
    try {
      const epoch = unlockEpoch.current;
      const { masterKey: recoveredKey } = await dataAdapter.unlockWithBiometric();
      const loaded = await decryptAndLoadVault(recoveredKey, epoch);
      if (epoch !== unlockEpoch.current) throw Error('الخزنة مقفلة');
      pendingUnlockDataRef.current = {
        key: recoveredKey,
        ...loaded,
      };
      return { ok: true };
    } catch (err) {
      clearSensitiveMemory();
      const status = await dataAdapter.getAuthStatus().catch(() => null);
      if (status?.unlocked) await dataAdapter.lock().catch(() => undefined);
      const mapped = mapBiometricError(err);
      return {
        ok: false,
        cancelled: mapped.cancelled,
        error: mapped.message,
      };
    }
  };

  const handleUnlockAnimationFinished = useCallback(() => {
    const pending = pendingUnlockDataRef.current;
    if (!pending) return;
    setMasterKey(pending.key);
    setItems(pending.items);
    setCategories(pending.categories);
    setSettings(pending.settings);
    pendingUnlockDataRef.current = null;
    setLockState('unlocked');
  }, []);

  const handleLock = useCallback(
    async (isAutoLock = false) => {
      clearSensitiveMemory();
      setLockState('locked');
      try {
        await dataAdapter.lock();
      } catch {
        // Session cleared locally regardless of network state
      }
      void refreshBiometricState();
      notify(
        'info',
        isAutoLock ? 'تم قفل الخزنة تلقائياً لعدم النشاط' : 'تم قفل الخزنة'
      );
    },
    [clearSensitiveMemory, notify, refreshBiometricState]
  );

  const handleLogout = useCallback(async () => {
    clearSensitiveMemory();
    setLockState('locked');
    try {
      await dataAdapter.logout();
    } catch {
      // Ignore network hiccup during logout cleanup
    }
    notify('info', 'تم تسجيل الخروج بأمان');
  }, [clearSensitiveMemory, notify]);

  // Reading status never renews an idle session. Discard the local key after remote revocation.
  useEffect(()=>{
    if(!online||lockState!=='unlocked')return;
    let active=true;
    const close=()=>{if(active){clearSensitiveMemory();setLockState('locked')}};
    const check=()=>{void dataAdapter.getAuthStatus().then(s=>{if(!s.unlocked)close()}).catch(()=>{})};
    const timer=window.setInterval(check,30000);
    window.addEventListener('focus',check);
    window.addEventListener('aman-session-ended',close);
    return ()=>{active=false;window.clearInterval(timer);window.removeEventListener('focus',check);window.removeEventListener('aman-session-ended',close)};
  },[lockState,clearSensitiveMemory]);

  // Inactivity Auto-Lock Timer (default 5 minutes, configurable)
  useEffect(() => {
    if (lockState !== 'unlocked') return;
    const timeoutMs = Math.max(1, settings.autoLockMinutes) * 60 * 1000;
    let timer = window.setTimeout(() => {
      void handleLock(true);
    }, timeoutMs);

    const resetTimer = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void handleLock(true);
      }, timeoutMs);
    };

    const events: (keyof WindowEventMap)[] = [
      'mousemove',
      'mousedown',
      'keydown',
      'touchstart',
      'scroll',
    ];
    for (const ev of events) {
      window.addEventListener(ev, resetTimer, { passive: true });
    }

    return () => {
      window.clearTimeout(timer);
      for (const ev of events) {
        window.removeEventListener(ev, resetTimer);
      }
    };
  }, [handleLock, lockState, settings.autoLockMinutes]);

  const handleReloadVault = useCallback(async () => {
    const epoch = unlockEpoch.current;
    if (!masterKey) return;
    const loaded = await decryptAndLoadVault(masterKey, epoch);
    if (epoch !== unlockEpoch.current) return;
    setItems(loaded.items);
    setCategories(loaded.categories);
    setSettings(loaded.settings);
  }, [decryptAndLoadVault, masterKey]);

  const handleCreateItem = async (input: VaultItemInput) => {
    if (!masterKey) throw new Error('الخزنة مقفلة');
    const epoch = unlockEpoch.current;
    const encryptedInput = online?await packItem(masterKey,input):await encryptVaultItemInput(masterKey, input);
    if (epoch !== unlockEpoch.current) return;
    const createdEncrypted = await dataAdapter.createItem(encryptedInput);
    const decrypted = await readItem(masterKey, createdEncrypted);
    if (epoch !== unlockEpoch.current) return;
    setItems((prev) => [decrypted, ...prev]);
  };

  const handleUpdateItem = async (id: string, input: VaultItemInput) => {
    if (!masterKey) throw new Error('الخزنة مقفلة');
    const epoch = unlockEpoch.current;
    const encryptedInput = online?await packItem(masterKey,input,id):await encryptVaultItemInput(masterKey, input);
    if (epoch !== unlockEpoch.current) return;
    const updatedEncrypted = await dataAdapter.updateItem(id, encryptedInput);
    const decrypted = await readItem(masterKey, updatedEncrypted);
    if (epoch !== unlockEpoch.current) return;
    setItems((prev) => prev.map((it) => (it.id === id ? decrypted : it)));
  };

  const handleDeleteItem = async (id: string) => {
    const epoch = unlockEpoch.current;
    await dataAdapter.deleteItem(id);
    if (epoch !== unlockEpoch.current) return;
    setItems((prev) => prev.filter((it) => it.id !== id));
  };

  const handleCreateCategory = async (name: string) => {
    if(!masterKey)throw Error('مقفل');
    const id=crypto.randomUUID();
    const epoch = unlockEpoch.current;
    const raw=await dataAdapter.saveCategory(online?{id,name:await seal(masterKey,'category/'+id,name)}:{name});
    const saved=online?await unpackCategory(masterKey,raw):raw;
    if (epoch !== unlockEpoch.current) return;
    setCategories((prev) => [...prev, saved]);
  };

  const handleDeleteCategory = async (id: string) => {
    const epoch = unlockEpoch.current;
    await dataAdapter.deleteCategory(id);
    if (epoch !== unlockEpoch.current) return;
    setCategories((prev) => prev.filter((c) => c.id !== id));
    setItems((prev) =>
      prev.map((it) => (it.categoryId === id ? { ...it, categoryId: undefined } : it))
    );
  };

  const handleBatchImport = async (payload: BatchImportRequest) => {
    if (!masterKey) throw new Error('الخزنة مقفلة');
    const epoch=unlockEpoch.current;
    let saved=false;
    try{
      const result = await dataAdapter.batchImport(payload);
      saved=online;
      const current = () => epoch === unlockEpoch.current;
      const decryptedItems = await decryptBatch(result.items, row => readItem(masterKey, row), current);
      const loaded = online ? await decryptBatch(result.categories, c => unpackCategory(masterKey, c), current) : result.categories;
      if(epoch!==unlockEpoch.current)throw new TransferError('committed');
      setCategories(loaded);
      setItems(decryptedItems);
    }catch(err){
      const failure=saved?new TransferError('committed'):err;
      if(epoch===unlockEpoch.current&&failure instanceof TransferError && failure.state!=='cancelled')void handleLock();
      throw failure;
    }
  };

  const handleRefreshAudit = useCallback(async () => {
    setAuditLoading(true);
    try {
      const epoch = unlockEpoch.current;
      const logs = await dataAdapter.getAuditEvents();
      if (epoch !== unlockEpoch.current) return;
      setAuditEvents(logs);
    } catch (err) {
      notify(
        'error',
        'تعذر تحميل سجل التدقيق',
        err instanceof Error ? err.message : undefined
      );
    } finally {
      setAuditLoading(false);
    }
  }, [notify]);

  const handleRecordAudit = async (action: 'backup' | 'excel_export', summary: string) => {
    await dataAdapter.recordAuditEvent(action, summary);
  };

  const handleSaveSettings = async (next: AppSettings) => {
    const syncedAudio = setMechanicalAudioConfig({
      enabled: next.mechanicalSoundsEnabled !== false,
      volume:
        typeof next.mechanicalSoundsVolume === 'number'
          ? next.mechanicalSoundsVolume
          : getMechanicalAudioConfig().volume,
    });
    const saved = await dataAdapter.saveSettings({
      ...next,
      mechanicalSoundsEnabled: syncedAudio.enabled,
      mechanicalSoundsVolume: syncedAudio.volume,
    });
    setSettings({
      ...saved,
      mechanicalSoundsEnabled: syncedAudio.enabled,
      mechanicalSoundsVolume: syncedAudio.volume,
    });
  };

  const handleChangePin = async (currentPin: string, newPin: string) => {
    if (!masterKey) throw new Error('الخزنة مقفلة');
    if(online){
      await dataAdapter.changePin(currentPin,newPin,'','');
      clearSensitiveMemory();setLockState('locked');
      return;
    }
    const newSalt = generateSaltBase64(16);
    const newWrapped = await wrapMasterKeyWithPin(masterKey, newPin, newSalt);
    await dataAdapter.changePin(currentPin, newPin, newSalt, newWrapped);
  };

  const handleEnrollBiometric = async (pin: string) => {
    if (!masterKey) throw new Error('الخزنة مقفلة');
    const updatedStatus = await dataAdapter.enrollBiometric(pin, masterKey);
    setBiometricStatus(updatedStatus);
  };

  const handleReplaceBiometric = async (pin: string) => {
    if (!masterKey) throw new Error('الخزنة مقفلة');
    const updatedStatus = await dataAdapter.replaceBiometric(pin, masterKey);
    clearSensitiveMemory();setLockState('locked');
    setBiometricStatus(updatedStatus);
  };

  const handleRemoveBiometric = async (pin: string,deviceId?:string) => {
    await dataAdapter.removeBiometric(pin,deviceId);
    clearSensitiveMemory();setLockState('locked');
    await refreshBiometricState();
  };

  const handleWipeVault = async (pin: string) => {
    await dataAdapter.wipeVault(pin);
    clearSensitiveMemory();
    setMechanicalAudioConfig({ enabled: true, volume: 45 });
    setSettings(getDefaultSettings());
    await refreshBiometricState();
    setLockState('setup');
  };

  return (
    <>
      {lockState === 'loading' ? (
        <div
          dir="rtl"
          className="aman-safe-bg flex min-h-screen items-center justify-center p-4"
        >
          <div className="aman-ambient-glow" />
          <div className="steel-module-dark relative z-10 flex flex-col items-center rounded-2xl px-8 py-6 text-center">
            <div className="relative mb-3 flex items-center justify-center">
              <div className="aman-brand-halo" aria-hidden="true" />
              <AmanRayanEmblem className="relative z-10 h-14 w-auto" />
            </div>
            <p className="font-latin-brand text-sm font-extrabold tracking-wide text-[#f2f5f5]">
              Aman Rayan
            </p>
            <div className="mt-3 flex items-center gap-2 text-xs font-semibold text-[#c2cccf]">
              <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-[#58d9ff]/25 border-t-[#58d9ff]" />
              <span>جاري تهيئة أمان ريان...</span>
            </div>
          </div>
        </div>
      ) : lockState === 'unlocked' && masterKey ? (
        <VaultDashboard
          items={items}
          categories={categories}
          settings={settings}
          auditEvents={auditEvents}
          auditLoading={auditLoading}
          masterKey={masterKey}
          biometricStatus={biometricStatus}
          biometricCapability={biometricCapability}
          onCreateItem={handleCreateItem}
          onUpdateItem={handleUpdateItem}
          onDeleteItem={handleDeleteItem}
          onCreateCategory={handleCreateCategory}
          onDeleteCategory={handleDeleteCategory}
          onBatchImport={handleBatchImport}
          onRecordAudit={handleRecordAudit}
          onRefreshAudit={handleRefreshAudit}
          onSaveSettings={handleSaveSettings}
          onChangePin={handleChangePin}
          onEnrollBiometric={handleEnrollBiometric}
          onReplaceBiometric={handleReplaceBiometric}
          onRemoveBiometric={handleRemoveBiometric}
          onWipeVault={handleWipeVault}
          onReloadVault={handleReloadVault}
          onLock={() => handleLock(false)}
          onLogout={handleLogout}
          onNotify={notify}
        />
      ) : (
        <PinLockScreen
          mode={lockState === 'setup' ? 'setup' : 'locked'}
          biometricStatus={biometricStatus}
          biometricCapability={biometricCapability}
          onSetupComplete={handleSetupComplete}
          onUnlockAttempt={handleUnlockAttempt}
          onBiometricUnlockAttempt={handleBiometricUnlockAttempt}
          onUnlockAnimationFinished={handleUnlockAnimationFinished}
        />
      )}

      <ToastContainer toasts={toasts} onDismiss={dismissToast} />
    </>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AmanApplication />
    </ErrorBoundary>
  );
}
