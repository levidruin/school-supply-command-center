const state = {
  activity: [],
  items: [],
  lowStockOnly: false,
  search: '',
  userName: localStorage.getItem('supply_user_name') || '',
};

const els = {
  activityList: document.getElementById('activityList'),
  addItemForm: document.getElementById('addItemForm'),
  connectionDot: document.getElementById('connectionDot'),
  connectionText: document.getElementById('connectionText'),
  deleteItemBtn: document.getElementById('deleteItemBtn'),
  editDialog: document.getElementById('editDialog'),
  editDialogForm: document.getElementById('editDialogForm'),
  editItemMeta: document.getElementById('editItemMeta'),
  editLocation: document.getElementById('editLocation'),
  editName: document.getElementById('editName'),
  editNotes: document.getElementById('editNotes'),
  editQuantity: document.getElementById('editQuantity'),
  editReorder: document.getElementById('editReorder'),
  editUnit: document.getElementById('editUnit'),
  inventoryRows: document.getElementById('inventoryRows'),
  locationList: document.getElementById('locationList'),
  lowStockOnly: document.getElementById('lowStockOnly'),
  metrics: document.getElementById('metrics'),
  orderList: document.getElementById('orderList'),
  searchInput: document.getElementById('searchInput'),
  txnAmount: document.getElementById('txnAmount'),
  txnDialog: document.getElementById('txnDialog'),
  txnDialogForm: document.getElementById('txnDialogForm'),
  txnNote: document.getElementById('txnNote'),
  txnSubmitBtn: document.getElementById('txnSubmitBtn'),
  txnSubtitle: document.getElementById('txnSubtitle'),
  txnTitle: document.getElementById('txnTitle'),
  userName: document.getElementById('userName'),
};

const modalState = {
  editItemId: null,
  txnItemId: null,
  txnMode: 'consume',
};

let refreshTimer = null;

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function currentUserName() {
  const clean = state.userName.trim().replace(/\s+/g, ' ');
  return clean ? clean.slice(0, 80) : 'Office';
}

function isLowStock(item) {
  return item.quantity <= item.reorderLevel;
}

function formatDate(iso) {
  try {
    return new Intl.DateTimeFormat([], {
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      month: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function formatDelta(delta) {
  if (delta === 0) {
    return '0';
  }

  return delta > 0 ? `+${delta}` : String(delta);
}

function orderSuggestion(item) {
  const target = Math.max(item.reorderLevel * 2, item.reorderLevel + 1);
  return Math.max(target - item.quantity, 1);
}

async function api(path, options = {}) {
  const config = { ...options };

  if (config.body && typeof config.body !== 'string') {
    config.body = JSON.stringify(config.body);
    config.headers = {
      ...(config.headers || {}),
      'Content-Type': 'application/json',
    };
  }

  const response = await fetch(path, config);

  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`;
    try {
      const data = await response.json();
      if (data && data.error) {
        message = data.error;
      }
    } catch {
      // Ignore parse errors for non-json responses.
    }

    throw new Error(message);
  }

  if (response.status === 204) {
    return null;
  }

  return response.json();
}

function setConnectionState(mode, label) {
  els.connectionDot.classList.remove('live', 'offline');

  if (mode === 'live') {
    els.connectionDot.classList.add('live');
  }

  if (mode === 'offline') {
    els.connectionDot.classList.add('offline');
  }

  els.connectionText.textContent = label;
}

function renderMetrics() {
  const totalItems = state.items.length;
  const totalUnits = state.items.reduce((sum, item) => sum + item.quantity, 0);
  const lowCount = state.items.filter(isLowStock).length;
  const locationCount = new Set(state.items.map((item) => item.location)).size;

  const cards = [
    { label: 'Items Tracked', value: totalItems },
    { label: 'Units On Hand', value: totalUnits },
    { label: 'Low Stock', value: lowCount },
    { label: 'Locations', value: locationCount },
  ];

  els.metrics.innerHTML = cards
    .map((card) => `<article class="metric"><p>${card.label}</p><strong>${card.value}</strong></article>`)
    .join('');
}

function renderInventory() {
  const query = state.search.trim().toLowerCase();

  const items = state.items
    .filter((item) => {
      if (state.lowStockOnly && !isLowStock(item)) {
        return false;
      }

      if (!query) {
        return true;
      }

      const haystack = `${item.name} ${item.location} ${item.notes}`.toLowerCase();
      return haystack.includes(query);
    })
    .sort((a, b) => {
      if (isLowStock(a) !== isLowStock(b)) {
        return isLowStock(a) ? -1 : 1;
      }
      return a.name.localeCompare(b.name);
    });

  if (!items.length) {
    els.inventoryRows.innerHTML =
      '<tr><td colspan="6" class="empty">No matching supplies. Try clearing filters or adding an item.</td></tr>';
    return;
  }

  els.inventoryRows.innerHTML = items
    .map((item) => {
      const lowClass = isLowStock(item) ? 'low-stock' : '';
      return `
        <tr class="${lowClass}">
          <td><strong>${escapeHtml(item.name)}</strong><br /><small>${escapeHtml(item.notes || 'No notes')}</small></td>
          <td>${item.quantity}</td>
          <td>${escapeHtml(item.unit)}</td>
          <td>${escapeHtml(item.location)}</td>
          <td>${item.reorderLevel}</td>
          <td>
            <div class="action-stack">
              <button class="action-btn take" data-action="take" data-item-id="${item.id}">Take</button>
              <button class="action-btn restock" data-action="restock" data-item-id="${item.id}">Restock</button>
              <button class="action-btn edit" data-action="edit" data-item-id="${item.id}">Edit</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');
}

function renderOrderRadar() {
  const low = state.items
    .filter(isLowStock)
    .sort((a, b) => orderSuggestion(b) - orderSuggestion(a));

  if (!low.length) {
    els.orderList.innerHTML = '<li class="empty">No urgent orders right now.</li>';
    return;
  }

  els.orderList.innerHTML = low
    .map((item) => {
      const suggestion = orderSuggestion(item);
      return `
        <li>
          <strong>${escapeHtml(item.name)}</strong>
          <p>${item.quantity} ${escapeHtml(item.unit)} left in ${escapeHtml(item.location)}</p>
          <p>Suggested order: <strong>${suggestion} ${escapeHtml(item.unit)}</strong></p>
        </li>
      `;
    })
    .join('');
}

function renderLocations() {
  const groups = new Map();

  for (const item of state.items) {
    const list = groups.get(item.location) || [];
    list.push(item);
    groups.set(item.location, list);
  }

  if (!groups.size) {
    els.locationList.innerHTML = '<li class="empty">No locations yet.</li>';
    return;
  }

  const locations = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));

  els.locationList.innerHTML = locations
    .map(([location, items]) => {
      const sample = items
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 4)
        .map((item) => `${item.name} (${item.quantity})`)
        .join(', ');

      const extra = items.length > 4 ? ` +${items.length - 4} more` : '';

      return `
        <li>
          <strong>${escapeHtml(location)}</strong>
          <p>${items.length} item${items.length === 1 ? '' : 's'}: ${escapeHtml(sample)}${extra}</p>
        </li>
      `;
    })
    .join('');
}

function activityText(entry) {
  const user = escapeHtml(entry.user || 'Office');
  const item = escapeHtml(entry.itemName || 'item');

  switch (entry.type) {
    case 'consume':
      return `${user} checked out ${Math.abs(entry.delta)} ${item}.`;
    case 'restock':
      return `${user} restocked ${entry.delta} ${item}.`;
    case 'create':
      return `${user} added ${item}.`;
    case 'delete':
      return `${user} removed ${item} from tracking.`;
    case 'adjust':
      return `${user} adjusted ${item} (${formatDelta(entry.delta)}).`;
    default:
      return `${user} updated ${item}.`;
  }
}

function renderActivity() {
  if (!state.activity.length) {
    els.activityList.innerHTML = '<li class="empty">No activity yet.</li>';
    return;
  }

  els.activityList.innerHTML = state.activity
    .slice(0, 120)
    .map(
      (entry) => `
      <li>
        <strong>${activityText(entry)}</strong>
        <p>Qty now: ${entry.quantityAfter} (${formatDelta(entry.delta)})</p>
        <p>${formatDate(entry.timestamp)}${entry.note ? ` • ${escapeHtml(entry.note)}` : ''}</p>
      </li>
    `
    )
    .join('');
}

function renderAll() {
  renderMetrics();
  renderInventory();
  renderOrderRadar();
  renderLocations();
  renderActivity();
}

async function loadData() {
  const [itemsData, activityData] = await Promise.all([
    api('/api/items'),
    api('/api/activity?limit=250'),
  ]);

  state.items = Array.isArray(itemsData.items) ? itemsData.items : [];
  state.activity = Array.isArray(activityData.activity) ? activityData.activity : [];
  renderAll();
}

function findItem(itemId) {
  return state.items.find((item) => item.id === itemId);
}

function openTxnDialog(mode, item) {
  modalState.txnItemId = item.id;
  modalState.txnMode = mode;

  if (mode === 'consume') {
    els.txnTitle.textContent = `Check Out: ${item.name}`;
    els.txnSubtitle.textContent = `${item.quantity} ${item.unit} available in ${item.location}`;
    els.txnSubmitBtn.textContent = 'Check Out';
  } else {
    els.txnTitle.textContent = `Restock: ${item.name}`;
    els.txnSubtitle.textContent = `Current stock: ${item.quantity} ${item.unit} in ${item.location}`;
    els.txnSubmitBtn.textContent = 'Add Stock';
  }

  els.txnAmount.value = '1';
  els.txnNote.value = '';
  els.txnDialog.showModal();
}

function openEditDialog(item) {
  modalState.editItemId = item.id;

  els.editItemMeta.textContent = `Last updated ${formatDate(item.updatedAt)}`;
  els.editName.value = item.name;
  els.editQuantity.value = String(item.quantity);
  els.editUnit.value = item.unit;
  els.editLocation.value = item.location;
  els.editReorder.value = String(item.reorderLevel);
  els.editNotes.value = item.notes || '';

  els.editDialog.showModal();
}

function scheduleRefresh() {
  if (refreshTimer) {
    return;
  }

  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    try {
      await loadData();
    } catch (error) {
      setConnectionState('offline', `Sync error: ${error.message}`);
    }
  }, 200);
}

function connectRealtime() {
  if (!window.EventSource) {
    setConnectionState('offline', 'Live sync unavailable in this browser');
    return;
  }

  const stream = new EventSource('/api/stream');

  stream.addEventListener('ready', () => {
    setConnectionState('live', 'Live sync enabled');
  });

  stream.addEventListener('refresh', () => {
    scheduleRefresh();
  });

  stream.onopen = () => {
    setConnectionState('live', 'Live sync enabled');
  };

  stream.onerror = () => {
    setConnectionState('offline', 'Reconnecting to live sync...');
  };

  window.addEventListener('beforeunload', () => {
    stream.close();
  });
}

async function handleAddItem(event) {
  event.preventDefault();

  const formData = new FormData(event.currentTarget);
  const body = {
    location: String(formData.get('location') || '').trim(),
    name: String(formData.get('name') || '').trim(),
    notes: String(formData.get('notes') || '').trim(),
    quantity: Number.parseInt(String(formData.get('quantity') || '0'), 10),
    reorderLevel: Number.parseInt(String(formData.get('reorderLevel') || '0'), 10),
    unit: String(formData.get('unit') || '').trim(),
    user: currentUserName(),
  };

  try {
    await api('/api/items', {
      body,
      method: 'POST',
    });

    event.currentTarget.reset();
    document.getElementById('itemQty').value = '0';
    document.getElementById('itemReorder').value = '5';
    document.getElementById('itemUnit').value = 'units';
    document.getElementById('itemLocation').value = 'Main Office';

    await loadData();
  } catch (error) {
    alert(`Could not add item: ${error.message}`);
  }
}

async function handleInventoryClick(event) {
  const button = event.target.closest('button[data-action]');
  if (!button) {
    return;
  }

  const itemId = Number.parseInt(button.dataset.itemId || '', 10);
  const item = findItem(itemId);
  if (!item) {
    return;
  }

  const action = button.dataset.action;
  if (action === 'take') {
    return openTxnDialog('consume', item);
  }

  if (action === 'restock') {
    return openTxnDialog('restock', item);
  }

  if (action === 'edit') {
    return openEditDialog(item);
  }
}

async function handleTxnSubmit(event) {
  event.preventDefault();

  if (event.submitter && event.submitter.value === 'cancel') {
    els.txnDialog.close();
    return;
  }

  const itemId = modalState.txnItemId;
  const mode = modalState.txnMode;
  const amount = Number.parseInt(els.txnAmount.value || '0', 10);
  const note = els.txnNote.value.trim();

  if (!itemId || !mode) {
    return;
  }

  try {
    await api(`/api/items/${itemId}/${mode}`, {
      body: {
        amount,
        note,
        user: currentUserName(),
      },
      method: 'POST',
    });

    els.txnDialog.close();
    await loadData();
  } catch (error) {
    alert(`Could not update stock: ${error.message}`);
  }
}

async function handleEditSubmit(event) {
  event.preventDefault();

  if (event.submitter && event.submitter.value === 'cancel') {
    els.editDialog.close();
    return;
  }

  if (!modalState.editItemId) {
    return;
  }

  const payload = {
    location: els.editLocation.value.trim(),
    name: els.editName.value.trim(),
    notes: els.editNotes.value.trim(),
    quantity: Number.parseInt(els.editQuantity.value || '0', 10),
    reorderLevel: Number.parseInt(els.editReorder.value || '0', 10),
    unit: els.editUnit.value.trim(),
    user: currentUserName(),
  };

  try {
    await api(`/api/items/${modalState.editItemId}`, {
      body: payload,
      method: 'PATCH',
    });

    els.editDialog.close();
    await loadData();
  } catch (error) {
    alert(`Could not save changes: ${error.message}`);
  }
}

async function handleDeleteItem() {
  if (!modalState.editItemId) {
    return;
  }

  const item = findItem(modalState.editItemId);
  if (!item) {
    return;
  }

  const confirmed = window.confirm(`Delete "${item.name}" from tracking?`);
  if (!confirmed) {
    return;
  }

  try {
    await api(`/api/items/${modalState.editItemId}`, {
      body: {
        user: currentUserName(),
      },
      method: 'DELETE',
    });

    els.editDialog.close();
    await loadData();
  } catch (error) {
    alert(`Could not delete item: ${error.message}`);
  }
}

function bindEvents() {
  els.userName.value = state.userName;

  els.userName.addEventListener('input', () => {
    state.userName = els.userName.value;
    localStorage.setItem('supply_user_name', state.userName);
  });

  els.addItemForm.addEventListener('submit', handleAddItem);
  els.inventoryRows.addEventListener('click', handleInventoryClick);

  els.searchInput.addEventListener('input', () => {
    state.search = els.searchInput.value;
    renderInventory();
  });

  els.lowStockOnly.addEventListener('change', () => {
    state.lowStockOnly = els.lowStockOnly.checked;
    renderInventory();
  });

  els.txnDialogForm.addEventListener('submit', handleTxnSubmit);
  els.editDialogForm.addEventListener('submit', handleEditSubmit);
  els.deleteItemBtn.addEventListener('click', handleDeleteItem);
}

async function init() {
  bindEvents();
  setConnectionState('offline', 'Loading inventory...');

  try {
    await loadData();
    setConnectionState('live', 'Live sync enabled');
  } catch (error) {
    setConnectionState('offline', `Startup error: ${error.message}`);
  }

  connectRealtime();
}

init();
