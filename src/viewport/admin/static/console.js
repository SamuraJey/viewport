const language = document.querySelector('#language');
language?.addEventListener('change', () => {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `viewport-admin-language=${language.value}; Path=${language.dataset.path}; Max-Age=31536000; SameSite=Lax${secure}`;
  // Never replay a submitted admin command or login form.
  if (language.dataset.method === 'GET') location.reload();
  else location.assign(language.dataset.return);
});

const theme = document.querySelector('#theme');
const applyTheme = value => {
  document.documentElement.style.colorScheme = value === 'system' ? 'light dark' : value;
};
let preference = 'system';
try {
  preference = localStorage.getItem('viewport-admin-theme') || preference;
} catch {
  // Storage can be blocked independently of the admin session.
}
applyTheme(preference);
if (theme) {
  theme.value = preference;
  theme.addEventListener('change', () => {
    applyTheme(theme.value);
    try {
      localStorage.setItem('viewport-admin-theme', theme.value);
    } catch {
      // Keep the selected theme for this page even when it cannot be saved.
    }
  });
}
const menu = document.querySelector('#menu');
menu?.addEventListener('click', () => {
  menu.setAttribute('aria-expanded', String(menu.getAttribute('aria-expanded') !== 'true'));
});

const limits = document.querySelector('#limits');
if (limits) {
  const { amount, unit, mode } = limits.closest('form').elements;
  const confirmation = limits.closest('form').elements.confirm;
  const output = limits.querySelector('output');
  const current = BigInt(limits.dataset.current);
  const taken = BigInt(limits.dataset.taken);
  const gib = 1024n ** 3n;
  const format = bytes => `${(Number(bytes) / Number(gib)).toLocaleString(document.documentElement.lang, {maximumFractionDigits: 6})} GiB`;
  const preview = () => {
    confirmation.checked = false;
    const value = amount.value.trim().replace(',', '.');
    let error = '';
    if (!/^\d{1,10}(\.\d{1,6})?$/.test(value)) {
      error = limits.dataset.invalid;
    } else {
      const [whole, fraction = ''] = value.split('.');
      const bytes = BigInt(whole + fraction.padEnd(6, '0')) * (unit.value === 'TiB' ? 1024n * gib : gib) / 1000000n;
      const next = mode.value === 'add' ? current + bytes : bytes;
      if (!bytes || next >= 2n ** 63n) error = limits.dataset.range;
      else if (next === current) error = limits.dataset.unchanged;
      else if (next < taken) error = limits.dataset.minimum.replace('{used}', format(taken));
      else output.textContent = limits.dataset.preview
        .replace('{current}', format(current))
        .replace('{next}', format(next))
        .replace('{free}', format(next - taken));
    }
    amount.setCustomValidity(error);
    output.classList.toggle('bad', Boolean(error));
    if (error) output.textContent = error;
  };
  limits.addEventListener('input', preview);
  limits.querySelectorAll('[data-limit]').forEach(button => button.addEventListener('click', () => {
    const tib = button.dataset.limit === '1024';
    amount.value = tib ? '1' : button.dataset.limit;
    unit.value = tib ? 'TiB' : 'GiB';
    mode.value = button.hasAttribute('data-add') ? 'add' : 'set';
    preview();
  }));
}
