import Combobox, { setupComboboxToggle } from '../bootstrap-combobox';
import { bindAttribute, bindText } from './i18n';

let pickerId = 0;
type PlayerOption = readonly [id: string, name: string | (() => string)];

/** Player names are literal. Only labels supplied by the game change with the locale. */
export function mountPlayerPicker(element: HTMLElement, options: readonly PlayerOption[], selected: string,
  change: (id: string) => void): () => void {
  element.classList.add('player-picker');
  const label = bindText(document.createElement('label'), 'Player');
  label.htmlFor = 'guessr-player-' + ++pickerId;
  const field = document.createElement('div');
  field.className = 'combobox position-relative';
  const toggle = document.createElement('button');
  toggle.type = 'button'; toggle.id = label.htmlFor;
  toggle.className = 'btn btn-outline theme-secondary';
  const menu = document.createElement('div');
  menu.className = 'menu'; menu.id = toggle.id + '-options';
  menu.setAttribute('role', 'listbox'); menu.setAttribute('aria-labelledby', toggle.id);
  const value = setupComboboxToggle(toggle, menu.id);
  const search = document.createElement('input');
  search.type = 'search'; search.className = 'form-control combobox-search-input';
  bindAttribute(search, 'placeholder', 'Find a player'); bindAttribute(search, 'aria-label', 'Find a player');
  menu.append(search);
  const names = new Map(options);
  for (const [id, name] of names) {
    const option = document.createElement('button');
    option.type = 'button'; option.className = 'menu-item'; option.tabIndex = -1;
    option.dataset.bsValue = id; option.setAttribute('role', 'option');
    if (typeof name === 'function') bindText(option, name);
    else option.textContent = name;
    option.setAttribute('aria-selected', String(selected === id));
    option.classList.toggle('selected', selected === id);
    menu.append(option);
  }
  field.append(toggle, menu); element.replaceChildren(label, field);
  const combo = new Combobox(toggle, { search: true, placement: 'bottom-start' });
  const selectedName = () => {
    const name = names.get(selected);
    return typeof name === 'function' ? name() : name ?? '';
  };
  bindText(value, selectedName);
  const choose = (event: Event) => {
    const id = (event as Event & { value?: string }).value;
    if (!id || id === selected || !names.has(id)) return;
    selected = id;
    value.textContent = selectedName();
    change(id);
  };
  toggle.addEventListener('change.bs.combobox', choose);
  return () => { combo.dispose(); toggle.removeEventListener('change.bs.combobox', choose); };
}
