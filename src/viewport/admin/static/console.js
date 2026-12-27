const theme = document.querySelector('#theme');
const applyTheme = value => {
  document.documentElement.style.colorScheme = value === 'system' ? 'light dark' : value;
};
const preference = localStorage.getItem('viewport-admin-theme') || 'system';
applyTheme(preference);
if (theme) {
  theme.value = preference;
  theme.addEventListener('change', () => {
    applyTheme(theme.value);
    localStorage.setItem('viewport-admin-theme', theme.value);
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
  const format = bytes => `${(Number(bytes) / Number(gib)).toLocaleString('ru', {maximumFractionDigits: 6})} GiB`;
  const preview = () => {
    confirmation.checked = false;
    const value = amount.value.trim().replace(',', '.');
    let error = '';
    if (!/^\d{1,10}(\.\d{1,6})?$/.test(value)) {
      error = 'Введите число, до шести знаков после запятой.';
    } else {
      const [whole, fraction = ''] = value.split('.');
      const bytes = BigInt(whole + fraction.padEnd(6, '0')) * (unit.value === 'TiB' ? 1024n * gib : gib) / 1000000n;
      const next = mode.value === 'add' ? current + bytes : bytes;
      if (!bytes || next >= 2n ** 63n) error = 'Проверьте размер лимита.';
      else if (next === current) error = 'Укажите новый лимит.';
      else if (next < taken) error = `Занято с резервом ${format(taken)}. Укажите не меньше этого объёма.`;
      else output.textContent = `Лимит: ${format(current)} → ${format(next)}. Останется ${format(next - taken)}.`;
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
