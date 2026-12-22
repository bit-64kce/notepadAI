import { icons } from './icons';

const STORAGE_KEY = 'notepad.aiMode.essayType';
const THEME_KEY = 'notepad.theme';

const brandIcon = document.getElementById('brand-icon') as HTMLElement;
const btnTheme = document.getElementById('btn-theme-toggle') as HTMLButtonElement;
const catalog = document.getElementById('essay-catalog') as HTMLElement;
const cards = Array.from(catalog.querySelectorAll<HTMLButtonElement>('.essay-card'));
const selectedLabel = document.getElementById('selected-label') as HTMLElement;
const btnClear = document.getElementById('btn-clear') as HTMLButtonElement;
const btnContinue = document.getElementById('btn-continue') as HTMLButtonElement;
const toastEl = document.getElementById('toast') as HTMLElement;

brandIcon.innerHTML = icons.notebook;

// ---------- Theme ----------
function applyTheme(theme: 'light' | 'dark') {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem(THEME_KEY, theme);
  btnTheme.innerHTML = theme === 'dark' ? icons.sun : icons.moon;
  btnTheme.dataset['tooltip'] = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  btnTheme.setAttribute('aria-label', btnTheme.dataset['tooltip']!);
}

applyTheme((localStorage.getItem(THEME_KEY) as 'light' | 'dark' | null) ?? 'light');
btnTheme.addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  applyTheme(cur === 'dark' ? 'light' : 'dark');
});

// ---------- Toast ----------
let toastTimer: number | undefined;
function showToast(msg: string) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.add('hidden'), 1800);
}

// ---------- Selection ----------
let selectedId: string | null = localStorage.getItem(STORAGE_KEY);

function renderSelection() {
  let activeCard: HTMLButtonElement | null = null;
  for (const card of cards) {
    const isSelected = card.dataset['essayId'] === selectedId;
    card.classList.toggle('selected', isSelected);
    card.setAttribute('aria-checked', String(isSelected));
    if (isSelected) activeCard = card;
  }

  if (activeCard) {
    selectedLabel.textContent = activeCard.dataset['essayName'] ?? activeCard.dataset['essayId'] ?? 'Selected';
    btnClear.disabled = false;
    btnContinue.disabled = false;
  } else {
    selectedId = null;
    selectedLabel.textContent = 'None';
    btnClear.disabled = true;
    btnContinue.disabled = true;
  }
}

catalog.addEventListener('click', (e) => {
  const card = (e.target as HTMLElement).closest<HTMLButtonElement>('.essay-card');
  if (!card) return;
  const id = card.dataset['essayId'] ?? null;
  selectedId = id;
  if (id) localStorage.setItem(STORAGE_KEY, id);
  renderSelection();
});

btnClear.addEventListener('click', () => {
  selectedId = null;
  localStorage.removeItem(STORAGE_KEY);
  renderSelection();
});

btnContinue.addEventListener('click', () => {
  if (!selectedId) return;
  const name = selectedLabel.textContent ?? selectedId;
  showToast(`Selected: ${name}`);
});

renderSelection();
