(() => {
  const panel = document.getElementById('telegramSettings');
  const details = document.getElementById('telegramSettingsDetails');
  const content = document.getElementById('telegramSettingsContent');
  const status = document.getElementById('telegramSettingsStatus');
  const api = 'https://viruchki.ilgp.ru/api/telegram-settings';
  let client, admin = false, data, catalog, selectedId, busy = false, generation = 0;
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const button = (text, action, secondary = true) => {
    const node = element('button', text, secondary ? 'secondary-button' : '');
    node.type = 'button'; node.addEventListener('click', action); return node;
  };
  const labelFor = (text, input) => {
    input.setAttribute('aria-label', text);
    const label = element('label'); label.append(element('span', text), input); return label;
  };
  const select = (entries, value) => {
    const node = element('select');
    entries.forEach(([key, label]) => { const option = element('option', label); option.value = key; node.append(option); });
    node.value = value; return node;
  };
  const request = async (body, action) => {
    if (!admin || !client) throw new Error('Настройки доступны только владельцу');
    const { data: auth } = await client.auth.getSession();
    if (!auth.session) throw new Error('Войдите через Google');
    const response = await fetch(action ? `${api}?action=${action}` : api, {
      method: body ? 'POST' : 'GET', cache: 'no-store',
      headers: { Authorization: `Bearer ${auth.session.access_token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Не удалось загрузить настройки Telegram');
    return result;
  };
  const mutate = async (body) => {
    if (busy) return;
    busy = true;
    const currentGeneration = generation;
    content.inert = true;
    status.textContent = 'Сохраняем…';
    try {
      const saved = await request(body);
      if (currentGeneration !== generation || !admin) return;
      data = saved; render(); status.textContent = 'Настройки сохранены. Они действуют при следующем запросе бота и рассылке.';
    } catch (error) { if (currentGeneration === generation) status.textContent = error.message; }
    finally { busy = false; content.inert = false; }
  };
  const userLabel = (user) => `${[user.firstName, user.lastName].filter(Boolean).join(' ') || user.username || 'Сотрудник'} · ${user.id}`;
  function render() {
    content.replaceChildren();
    if (!data || !catalog) return;
    const timeForm = element('form', undefined, 'telegram-time-form');
    const time = element('input'); time.type = 'time'; time.required = true; time.value = data.time;
    const timeButton = element('button', 'Сохранить время'); timeButton.type = 'submit';
    timeForm.append(labelFor('Ежедневный отчёт за вчера · время МСК', time), timeButton);
    timeForm.addEventListener('submit', (event) => {
      event.preventDefault(); mutate({ action: 'time', time: time.value, previousTime: data.time });
    });
    content.append(timeForm, element('p', 'Изменение времени не повторяет уже отправленные отчёты за сегодня.', 'hint'));
    const toolbar = element('div', undefined, 'telegram-toolbar');
    const pending = data.users.filter((user) => user.status === 'pending').length;
    toolbar.append(element('strong', `Сотрудники: ${data.users.length} · заявок: ${pending}`), button('Обновить список', load));
    content.append(toolbar);
    const picker = select(data.users.map((user) => [String(user.id), `${user.status === 'pending' ? '⏳ ' : ''}${userLabel(user)}`]), String(selectedId || data.users[0]?.id || ''));
    selectedId = Number(picker.value) || null;
    picker.addEventListener('change', () => { selectedId = Number(picker.value); render(); });
    if (data.users.length) content.append(labelFor('Сотрудник', picker));
    const addForm = element('form', undefined, 'telegram-time-form');
    const newId = element('input'); newId.type = 'text'; newId.inputMode = 'numeric'; newId.pattern = '[0-9]+'; newId.required = true; newId.placeholder = 'Telegram ID';
    const add = element('button', 'Добавить по ID', 'secondary-button'); add.type = 'submit';
    addForm.append(labelFor('Или добавьте сотрудника по его Telegram ID', newId), add);
    addForm.addEventListener('submit', (event) => {
      event.preventDefault(); const id = Number(newId.value);
      if (!Number.isSafeInteger(id) || id <= 0) { status.textContent = 'Введите корректный Telegram ID'; return; }
      if (!data.users.some((user) => user.id === id)) data.users.push({
        id, status: 'pending', revision: data.newUserRevision,
        salesAccess: { mode: 'limited', restaurants: [], warehouseIds: [] },
        mailing: { enabled: false, kind: 'all', excludedRestaurants: [] },
      });
      selectedId = id; render(); status.textContent = 'Выберите права и сохраните карточку. Сотрудник должен открыть бота и нажать /start.';
    });
    content.append(addForm);
    const user = data.users.find((entry) => entry.id === selectedId);
    if (!user) return;
    const form = element('form', undefined, 'telegram-user-card');
    form.append(element('h3', userLabel(user)), element('p', user.username ? `@${user.username}` : 'Без имени пользователя Telegram', 'hint'));
    const access = select([['pending', 'Ожидает решения'], ['approved', 'Доступ к боту разрешён'], ['rejected', 'Заявка отклонена'], ['revoked', 'Доступ отключён']], user.status);
    access.disabled = user.admin;
    form.append(labelFor('Статус доступа к боту', access));
    const mode = select([['limited', 'Только выбранные рестораны / склады'], ['all', 'Все продажи']], user.admin ? 'all' : user.salesAccess.mode);
    mode.disabled = user.admin;
    form.append(labelFor('Доступ к продажам', mode));
    const selectedRestaurants = new Set(user.salesAccess.restaurants || []);
    const selectedWarehouses = new Set(user.salesAccess.warehouseIds || []);
    const scope = element('div', undefined, 'telegram-scopes');
    const summary = element('p', undefined, 'hint');
    const refreshSummary = () => {
      summary.textContent = mode.value === 'all' ? 'Доступны все продажи.' :
        `Разрешено ресторанов: ${selectedRestaurants.size}, отдельных складов: ${selectedWarehouses.size}. ${!selectedRestaurants.size && !selectedWarehouses.size ? 'Продажи закрыты.' : ''}`;
      scope.hidden = mode.value === 'all';
    };
    const names = [...new Set([...catalog.restaurants, ...selectedRestaurants])].sort((a, b) => a.localeCompare(b, 'ru'));
    const warehouseRows = [...catalog.warehouses];
    for (const id of selectedWarehouses) if (!warehouseRows.some((row) => row.id === id)) warehouseRows.push({ id, name: `Склад ${id} (нет в текущем справочнике)`, restaurant: 'Архивные склады' });
    for (const restaurant of [...new Set([...names, ...warehouseRows.map((row) => row.restaurant)])]) {
      const group = element('details');
      const heading = element('summary', restaurant); group.append(heading);
      const whole = element('input'); whole.type = 'checkbox'; whole.checked = selectedRestaurants.has(restaurant);
      const warehouses = warehouseRows.filter((row) => row.restaurant === restaurant);
      group.append(labelFor('Весь ресторан, включая все его склады', whole));
      const checks = [];
      for (const row of warehouses) {
        const check = element('input'); check.type = 'checkbox';
        const updateCheck = () => { check.checked = whole.checked || selectedWarehouses.has(row.id); check.disabled = whole.checked; };
        updateCheck(); checks.push(updateCheck);
        check.addEventListener('change', () => { if (check.checked) selectedWarehouses.add(row.id); else selectedWarehouses.delete(row.id); refreshSummary(); });
        group.append(labelFor(row.name, check));
      }
      whole.addEventListener('change', () => {
        if (whole.checked) { selectedRestaurants.add(restaurant); warehouses.forEach((row) => selectedWarehouses.delete(row.id)); }
        else selectedRestaurants.delete(restaurant);
        checks.forEach((update) => update()); refreshSummary();
      });
      scope.append(group);
    }
    mode.addEventListener('change', refreshSummary); refreshSummary();
    form.append(summary, element('p', 'Ресторан открывает все его склады. Чтобы разрешить только кухню или один склад, отметьте нужный склад внутри ресторана. Ограничения действуют в боте, сравнении, PDF и рассылке.', 'hint'), scope);
    const mailing = element('input'); mailing.type = 'checkbox'; mailing.checked = user.mailing.enabled;
    form.append(element('h3', 'Ежедневная рассылка'), labelFor('Отправлять отчёт за вчера', mailing));
    const kind = select([['all', 'Кухня и бар / все разрешённые продажи'], ['kitchen', 'Только кухня'], ['bar', 'Только бар']], user.mailing.kind);
    form.append(labelFor('Продажи в рассылке', kind));
    const exclusions = new Set(user.mailing.excludedRestaurants || []);
    const exclusionDetails = element('details', undefined, 'telegram-scopes');
    exclusionDetails.append(element('summary', 'Дополнительно исключить рестораны из рассылки'));
    [...new Set([...names, ...exclusions])].forEach((name) => {
      const check = element('input'); check.type = 'checkbox'; check.checked = exclusions.has(name);
      check.addEventListener('change', () => { if (check.checked) exclusions.add(name); else exclusions.delete(name); });
      exclusionDetails.append(labelFor(name, check));
    });
    form.append(exclusionDetails, element('p', 'Рассылка включает только разрешённые сотруднику продажи. Настройки рассылки приложения «Персонала в день» управляются отдельно.', 'hint'));
    const save = element('button', 'Сохранить сотрудника'); save.type = 'submit'; save.className = 'telegram-save-employee'; form.insertBefore(save, form.children[2] || null);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      mutate({ action: 'user', id: user.id, revision: user.revision, status: access.value,
        salesAccess: { mode: mode.value, restaurants: [...selectedRestaurants], warehouseIds: [...selectedWarehouses] },
        mailing: { enabled: mailing.checked, kind: kind.value, excludedRestaurants: [...exclusions] },
      });
    });
    content.append(form);
  }
  async function load() {
    if (!admin || busy) return;
    busy = true;
    const currentGeneration = generation;
    status.textContent = 'Загружаем настройки Telegram…';
    try {
      const [snapshot, loadedCatalog] = await Promise.all([request(), catalog || request(undefined, 'catalog')]);
      if (generation !== currentGeneration || !admin) return;
      data = snapshot; catalog = loadedCatalog; render(); status.textContent = '';
    } catch (error) {
      if (generation === currentGeneration) {
        status.textContent = error.message;
        if (!data) content.replaceChildren(button('Повторить загрузку', load));
      }
    } finally { busy = false; }
  }
  details.addEventListener('toggle', () => { if (details.open && admin && !data) load(); });
  window.TelegramSettings = {
    configure(authClient, isAdmin) {
      client = authClient; admin = Boolean(isAdmin); panel.hidden = !admin;
      if (!admin) { generation++; data = catalog = undefined; selectedId = null; content.replaceChildren(); status.textContent = ''; details.open = false; }
      else if (details.open) load();
    },
  };
})();
