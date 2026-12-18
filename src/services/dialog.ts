import { provision, randomCode, strong } from './v3';
export function ask(
  title: string,
  labels: string[],
  note = '',
  codes: string[] = [],
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const d = document.createElement('dialog');
    d.className = 'aman-security-dialog steel-module-dark';
    d.dir = 'rtl';
    const form = document.createElement('form');
    form.autocomplete = 'off';
    d.append(form);
    function add<K extends keyof HTMLElementTagNameMap>(tag: K, text: string) {
      const el = document.createElement(tag);
      el.textContent = text;
      form.append(el);
      return el;
    }
    add('h2', title);
    if (note) add('p', note);
    codes.forEach((s, i) => {
      add('p', i ? 'رمز استرداد الخدمة' : 'مفتاح فك التشفير');
      add('code', s).dir = 'ltr';
    });
    const fields = labels.map((label) => {
      const el = add('input', '');
      el.className = 'steel-input';
      el.type = 'password';
      el.required = true;
      el.placeholder = label;
      el.setAttribute('aria-label', label);
      el.maxLength = 512;
      el.autocomplete = 'off';
      el.spellcheck = false;
      return el;
    });
    const go = add('button', 'متابعة');
    go.className = 'steel-btn-primary';
    go.type = 'submit';
    const cancel = add('button', 'إلغاء');
    cancel.type = 'button';
    cancel.onclick = () => d.close();
    const timer = setTimeout(() => d.close(), 180000);
    form.onsubmit = (e) => {
      e.preventDefault();
      resolve(fields.map((f) => f.value));
      d.close();
    };
    d.addEventListener(
      'close',
      () => {
        clearTimeout(timer);
        d.replaceChildren();
        d.remove();
        reject(new Error('تم إلغاء العملية'));
      },
      { once: true },
    );
    document.body.append(d);
    d.showModal();
  });
}
export async function newBundle(dek?: CryptoKey, generation?: string) {
  const [phrase, confirm] = await ask(
    'حماية الخزنة',
    ['عبارة الفتح الجديدة', 'تأكيد عبارة الفتح'],
    'اختر عبارة مستقلة من 16 محرفاً متنوعاً على الأقل. ستحتاجها بعد إدخال رمز العجلات.',
  );
  strong(phrase);
  if (phrase !== confirm) throw Error('عبارتا الفتح غير متطابقتين');
  const recovery = randomCode(),
    service = randomCode();
  await ask(
    'احفظ مادتي الاسترداد',
    [],
    'احتفظ بكل منهما في مكان آمن منفصل خارج الخزنة. ستُطلب إعادة إدخالهما في الخطوة التالية.',
    [recovery, service],
  );
  const [a, b] = await ask('اختبار الاسترداد', ['مفتاح فك التشفير', 'رمز استرداد الخدمة']);
  if (a !== recovery || b !== service) throw Error('تعذر تأكيد الاسترداد');
  const { key, recoveryKey, ...bundle } = await provision(phrase, a, b, dek, generation);
  return { key, recoveryKey, bundle };
}
export const askPin = async () => (await ask('تأكيد الهوية', ['رمز العجلات الحالي']))[0];
