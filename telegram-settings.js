(() => {
  const panel = document.getElementById('telegramSettings');
  const details = document.getElementById('telegramSettingsDetails');
  const content = document.getElementById('telegramSettingsContent');
  const status = document.getElementById('telegramSettingsStatus');
  const api = 'https://ilgp.ru/revenue-bot/api/telegram-settings';
  let client, admin = false, data, catalog, selectedId, busy = false, generation = 0;
  let directorySequence = 0;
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
  const userName = (user) => user.displayName || [user.firstName, user.lastName].filter(Boolean).join(' ') || user.username || 'Сотрудник';
  const userLabel = (user) => `${userName(user)} · ${user.id}`;
  const directory = element('dialog', undefined, 'telegram-user-dialog');
  directory.setAttribute('aria-label', 'Выберите сотрудника Telegram');
  const directoryHeader = element('div', undefined, 'telegram-toolbar');
  directoryHeader.append(element('h3', 'Выберите сотрудника'), button('Закрыть', () => directory.close()));
  const directoryStatus = element('p', undefined, 'hint'); directoryStatus.setAttribute('role', 'status');
  const search = element('input'); search.type = 'search'; search.placeholder = 'Найти по имени или Telegram'; search.setAttribute('aria-label', 'Поиск сотрудника');
  const directoryList = element('div', undefined, 'telegram-directory-list');
  directory.append(directoryHeader, directoryStatus, search, directoryList); panel.append(directory);
  const statuses = { pending: 'Ожидает решения', approved: 'Доступ разрешён', rejected: 'Заявка отклонена', revoked: 'Доступ отключён' };
  function renderDirectory() {
    directoryList.replaceChildren();
    const query = search.value.trim().toLocaleLowerCase('ru');
    const users = (data?.users || []).filter((user) => `${userLabel(user)} ${user.username || ''}`.toLocaleLowerCase('ru').includes(query));
    for (const user of users) {
      const choice = button('', () => { selectedId = user.id; directory.close(); render(); status.textContent = ''; });
      choice.classList.add('telegram-user-choice');
      choice.append(element('strong', userName(user)), element('span', `${user.id} · ${statuses[user.status] || user.status}`, 'hint'));
      directoryList.append(choice);
    }
    if (!users.length) directoryList.append(element('p', query ? 'Сотрудник не найден.' : 'Пока нет заявок. Попросите сотрудника открыть @ilgp_bot и нажать /start.', 'hint'));
  }
  search.addEventListener('input', renderDirectory);
  async function openDirectory() {
    if (!admin || busy) return;
    const epoch = generation, sequence = ++directorySequence;
    directoryList.replaceChildren(); search.value = '';
    directoryStatus.textContent = 'Обновляем список сотрудников…';
    directory.showModal();
    try {
      const snapshot = await request();
      if (!admin || generation !== epoch || sequence !== directorySequence || !directory.open) return;
      data = snapshot;
      renderDirectory(); directoryStatus.textContent = `Список обновлён · сотрудников: ${data.users.length}. ID подставится автоматически.`;
    } catch (error) { if (generation === epoch && sequence === directorySequence && directory.open) directoryStatus.textContent = error.message; }
  }
  function render() {
    content.replaceChildren();
    if (!data || !catalog) return;
    const resendForm = element('form', undefined, 'telegram-time-form');
    const resendDate = element('input'); resendDate.type = 'date'; resendDate.required = true;
    const moscowToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const previous = new Date(`${moscowToday}T12:00:00Z`); previous.setUTCDate(previous.getUTCDate() - 1);
    resendDate.value = resendDate.max = previous.toISOString().slice(0, 10);
    const resendButton = element('button', 'Обновить и переотправить всем'); resendButton.type = 'submit';
    const resendStatus = element('p', '', 'hint'); resendStatus.setAttribute('role', 'status');
    resendForm.append(labelFor('Повторная отправка выручки за дату', resendDate), resendButton);
    content.append(resendForm, resendStatus);
    const epoch = generation;
    const showJob = job => {
      if (!admin || epoch !== generation || !resendStatus.isConnected) return;
      const active = job && ['refreshing', 'sending'].includes(job.status);
      resendButton.disabled = Boolean(active); resendDate.disabled = Boolean(active);
      if (!job) return;
      const counts = Object.values(job.deliveries || {}), sent = counts.filter(s => s === 'sent').length;
      resendStatus.textContent = job.status === 'refreshing' ? `Обновляем данные Saby за ${job.date}…` :
        job.status === 'sending' ? `Отправляем за ${job.date}: ${sent} из ${job.total}…` :
        job.status === 'completed' ? `Готово за ${job.date}. Отправлено: ${sent}.` :
        job.error || `Отправлено: ${sent}. Требуют проверки: ${counts.filter(s => ['review', 'sending'].includes(s)).length}. Не повторяйте отправку без проверки доставки.`;
      if (active) setTimeout(pollJob, 3000);
    };
    const pollJob = async () => {
      if (!admin || epoch !== generation || !resendStatus.isConnected) return;
      try { showJob((await request(undefined, 'resend-status')).job); }
      catch (error) { resendStatus.textContent = `${error.message}. Повторно откройте настройки для проверки статуса.`; }
    };
    resendForm.addEventListener('submit', async event => {
      event.preventDefault();
      if (!window.confirm(`Обновить Saby за ${resendDate.value} и повторно отправить PDF всем включённым получателям выручки с их ограничениями?`)) return;
      resendButton.disabled = true; resendStatus.textContent = 'Запускаем обновление…';
      try { showJob((await request({ action: 'resend', date: resendDate.value, requestId: crypto.randomUUID() })).job); }
      catch (error) { resendStatus.textContent = error.message; await pollJob(); }
    });
    pollJob();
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
    toolbar.append(element('strong', `Сотрудники: ${data.users.length} · заявок: ${pending}`));
    content.append(toolbar);
    if (!data.users.some((user) => user.id === selectedId)) selectedId = data.users[0]?.id || null;
    const selected = data.users.find((user) => user.id === selectedId);
    const picker = button(selected ? `${userName(selected)} ▾` : 'Выбрать сотрудника ▾', openDirectory);
    picker.classList.add('telegram-user-open'); picker.setAttribute('aria-label', 'Выбрать сотрудника');
    content.append(element('p', 'Выберите сотрудника из заявок бота. Telegram ID подставляется автоматически.', 'hint'), picker);
    const manual = element('details');
    manual.append(element('summary', 'Нет в списке? Добавить вручную по ID'));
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
    manual.append(addForm); content.append(manual);
    const user = data.users.find((entry) => entry.id === selectedId);
    if (!user) return;
    const form = element('form', undefined, 'telegram-user-card');
    form.append(element('h3', userName(user)), element('p', `Telegram ID: ${user.id} · ${user.username ? `@${user.username}` : 'без username'}`, 'hint'));
    const name = element('input'); name.type = 'text'; name.maxLength = 120; name.value = user.displayName || ''; name.placeholder = userName(user); name.autocomplete = 'off';
    form.append(labelFor('Имя для удобства', name), element('p', 'Можно указать своё название сотрудника. Его имя в Telegram не изменится. Пустое поле возвращает имя из Telegram.', 'hint'));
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
        displayName: name.value,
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
  details.addEventListener('toggle', () => { if (details.open && admin) load(); });
  new MutationObserver(() => {
    if (document.body.dataset.mobileView === 'settings' && details.open && admin) load();
  }).observe(document.body, { attributes: true, attributeFilter: ['data-mobile-view'] });
  window.TelegramSettings = {
    configure(authClient, isAdmin) {
      client = authClient; admin = Boolean(isAdmin); panel.hidden = !admin;
      if (!admin) { generation++; directorySequence++; directory.close(); directoryList.replaceChildren(); data = catalog = undefined; selectedId = null; content.replaceChildren(); status.textContent = ''; details.open = false; }
      else if (details.open) load();
    },
  };
})();
