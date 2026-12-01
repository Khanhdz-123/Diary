import { auth, db } from './firebase.js';
import { onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { doc, getDoc, setDoc } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const LEGACY_STORAGE_KEY = 'cozy_warm_dark_journal_v1';
const USERS_STORAGE_KEY = 'cozy_journal_users_v1';
const SESSION_STORAGE_KEY = 'cozy_journal_session_v1';
const JOURNAL_PREFIX = 'cozy_journal_data_';

let firebaseUser = null;
let firestoreReady = false;
let firestoreSaveTimer = null;
let pendingFirestoreSave = null;
let firestoreSaveQueue = Promise.resolve();
let saveRevision = 0;
let lastFirestoreSaveError = '';

const COVER_GRADIENTS = [
  'linear-gradient(120deg, #2C2722 0%, #4A4034 55%, #1E1C19 100%)',
  'linear-gradient(120deg, #272522 0%, #3E3A34 50%, #1C1B19 100%)',
  'linear-gradient(120deg, #232723 0%, #374236 55%, #1C1B19 100%)',
  'linear-gradient(120deg, #282425 0%, #433B3D 55%, #1C1B19 100%)',
  'linear-gradient(120deg, #22201E 0%, #35312C 100%)'
];

const EMOJIS = [
  '\u2615', '\u{1F56F}\uFE0F', '\u{1F4D6}', '\u{1F342}', '\u{1F331}', '\u270D\uFE0F',
  '\u{1F319}', '\u{1F3A7}', '\u{1FA91}', '\u{1F4A1}', '\u{1F375}', '\u{1F9ED}',
  '\u{1F4CC}', '\u{1F3A8}', '\u{1F4BB}', '\u2728', '\u{1F3E1}', '\u{1F9F8}'
];

let currentUser = null;
let state = {
  pages: [],
  activePageId: null,
  searchQuery: '',
  slashTargetBlockId: null
};

// DOM Elements
const pageListEl = document.getElementById('pageList');
const pageCountLabel = document.getElementById('pageCountLabel');
const searchInput = document.getElementById('searchInput');
const emptyStateEl = document.getElementById('emptyState');
const editorScrollEl = document.getElementById('editorScroll');
const pageCoverEl = document.getElementById('pageCover');
const coverMenuButton = document.getElementById('coverMenuButton');
const coverActionMenu = document.getElementById('coverActionMenu');
const alignCoverBtn = document.getElementById('alignCoverBtn');
const pageIconBtn = document.getElementById('pageIconBtn');
const emojiPopover = document.getElementById('emojiPopover');
const pageTitleInput = document.getElementById('pageTitleInput');
const pageTagEl = document.getElementById('pageTag');
const pageUpdatedAtEl = document.getElementById('pageUpdatedAt');
const blocksContainer = document.getElementById('blocksContainer');
const topbarEmoji = document.getElementById('topbarEmoji');
const topbarTitle = document.getElementById('topbarTitle');
const wordCountEl = document.getElementById('wordCount');
const saveStatusEl = document.getElementById('saveStatus');
const cloudLoadingEl = document.getElementById('cloudLoading');
const slashMenu = document.getElementById('slashMenu');
const userAvatarEl = document.getElementById('userAvatar');
const currentUserNameEl = document.getElementById('currentUserName');
const currentUserEmailEl = document.getElementById('currentUserEmail');
const logoutBtn = document.getElementById('logoutBtn');

function getActiveSessionUser() {
  try {
    const rawSession = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!rawSession) return null;
    const session = JSON.parse(rawSession);
    if (!session?.userId) return null;

    const rawUsers = localStorage.getItem(USERS_STORAGE_KEY);
    const users = rawUsers ? JSON.parse(rawUsers) : [];
    if (!Array.isArray(users)) return null;
    return users.find(u => u.id === session.userId) || null;
  } catch {
    return null;
  }
}

function getJournalStorageKey() {
  return currentUser ? `${JOURNAL_PREFIX}${currentUser.id}` : LEGACY_STORAGE_KEY;
}

function applyJournalData(data) {
  state.pages = Array.isArray(data?.pages) ? data.pages : [];
  state.activePageId = state.pages.some(page => page.id === data?.activePageId)
    ? data.activePageId
    : (state.pages[0]?.id || null);
}

function parseStoredJournalData(raw, key) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Không thể đọc dữ liệu cũ (${key}): ${error.message}`);
  }

  if (Array.isArray(parsed)) {
    return { pages: parsed, activePageId: parsed[0]?.id || null };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.pages)) {
    throw new Error(`Dữ liệu cũ trong ${key} không đúng định dạng nhật ký.`);
  }
  return { pages: parsed.pages, activePageId: parsed.activePageId || null };
}

function loadLocalJournalData({ copyLegacy = true } = {}) {
  const userKey = getJournalStorageKey();
  let saved = localStorage.getItem(userKey);

  if (!saved) {
    const legacySaved = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (legacySaved) {
      saved = legacySaved;
      if (copyLegacy) localStorage.setItem(userKey, legacySaved);
    }
  }

  if (!saved) {
    return { pages: [], activePageId: null };
  }

  try {
    return parseStoredJournalData(saved, userKey);
  } catch {
    return { pages: [], activePageId: null };
  }
}

function getLocalMigrationData(uid) {
  const keys = new Set([
    getJournalStorageKey(),
    `${JOURNAL_PREFIX}oauth-${uid}`,
    LEGACY_STORAGE_KEY
  ]);
  const migrationKeys = [];
  const pages = [];
  const pageIds = new Set();
  let activePageId = null;

  for (const key of keys) {
    const raw = localStorage.getItem(key);
    if (!raw) continue;

    const data = parseStoredJournalData(raw, key);
    migrationKeys.push(key);
    for (const page of data.pages) {
      if (!page || typeof page !== 'object') continue;
      if (page.id && pageIds.has(page.id)) continue;
      pages.push(page);
      if (page.id) pageIds.add(page.id);
    }
    if (!activePageId && pageIds.has(data.activePageId)) {
      activePageId = data.activePageId;
    }
  }

  return {
    data: { pages, activePageId: activePageId || pages[0]?.id || null },
    keys: migrationKeys
  };
}

async function loadFirestoreJournal(uid) {
  const userDocument = doc(db, 'users', uid);
  const snapshot = await getDoc(userDocument);
  const cloudData = snapshot.exists() ? snapshot.data() : null;
  if (Array.isArray(cloudData?.pages) && cloudData.pages.length > 0) {
    return cloudData;
  }

  const migration = getLocalMigrationData(uid);
  if (migration.keys.length === 0) {
    return cloudData || { pages: [], activePageId: null };
  }

  await setDoc(userDocument, migration.data, { merge: true });
  migration.keys.forEach(key => localStorage.removeItem(key));
  return migration.data;
}

function renderUserProfile() {
  if (!currentUser) return;
  const displayName = currentUser.name || currentUser.email?.split('@')[0] || 'Người dùng';
  const initial = displayName.charAt(0).toUpperCase();
  currentUserNameEl.textContent = displayName;
  currentUserEmailEl.textContent = currentUser.email || '';

  if (!currentUser.photoURL) {
    userAvatarEl.textContent = initial;
    return;
  }

  userAvatarEl.innerHTML = '';
  const img = document.createElement('img');
  img.src = currentUser.photoURL;
  img.alt = displayName;
  img.referrerPolicy = 'no-referrer';
  img.addEventListener('error', () => {
    userAvatarEl.textContent = initial;
  });
  userAvatarEl.appendChild(img);
}

async function handleLogout() {
  try {
    await flushPendingFirestoreSave();
    await firestoreSaveQueue;
    if (auth.currentUser) await signOut(auth);
  } catch (error) {
    alert(`Không thể đăng xuất Firebase: ${error.message}`);
    return;
  }

  localStorage.removeItem(SESSION_STORAGE_KEY);
  window.location.href = './register/register.html';
}

function init() {
  currentUser = getActiveSessionUser();
  if (!currentUser) {
    window.location.href = './register/register.html';
    return;
  }

  renderUserProfile();
  renderEmojiPicker();
  bindEvents();
  window.addEventListener('pagehide', flushPendingFirestoreSave);

  let authRevision = 0;
  onAuthStateChanged(auth, async (user) => {
    const revision = ++authRevision;
    firebaseUser = user;
    firestoreReady = false;
    cloudLoadingEl.hidden = false;

    try {
      if (user) saveStatusEl.textContent = 'Đang tải dữ liệu...';
      const journalData = user
        ? await loadFirestoreJournal(user.uid)
        : loadLocalJournalData();
      if (revision !== authRevision) return;

      applyJournalData(journalData);
      firestoreReady = true;
      lastFirestoreSaveError = '';
      saveStatusEl.textContent = user ? 'Đã đồng bộ' : 'Đã lưu';
    } catch (error) {
      if (revision !== authRevision) return;
      saveStatusEl.textContent = 'Lỗi đồng bộ';
      if (user) applyJournalData(loadLocalJournalData({ copyLegacy: false }));
      alert(`Không thể tải dữ liệu ${user ? 'từ Firestore' : 'trên thiết bị'}: ${error.message}`);
    } finally {
      if (revision === authRevision) {
        renderSidebar();
        renderActivePage();
        cloudLoadingEl.hidden = true;
      }
    }
  });
}

function formatNowTimestamp() {
  const now = new Date();
  const timeStr = now.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  const dateStr = now.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' });
  return `${dateStr} lúc ${timeStr}`;
}

function touchActivePage(page) {
  if (!page) return;
  page.updatedAt = formatNowTimestamp();
  pageUpdatedAtEl.textContent = page.updatedAt;
}

async function persistFirestoreJournal(uid, journalData, revision) {
  try {
    await setDoc(doc(db, 'users', uid), journalData, { merge: true });
    if (revision !== saveRevision) return;
    lastFirestoreSaveError = '';
    saveStatusEl.textContent = 'Đã đồng bộ';
  } catch (error) {
    if (revision !== saveRevision) return;
    saveStatusEl.textContent = 'Lỗi đồng bộ';
    const message =
      `Không thể lưu dữ liệu lên Firestore (${error.code || 'lỗi'}): ${error.message || 'Không rõ nguyên nhân.'}`;
    if (message !== lastFirestoreSaveError) alert(message);
    lastFirestoreSaveError = message;
  }
}

function enqueueFirestoreSave(pendingSave) {
  firestoreSaveQueue = firestoreSaveQueue
    .catch(() => {})
    .then(() => persistFirestoreJournal(
      pendingSave.uid,
      pendingSave.journalData,
      pendingSave.revision
    ));
  return firestoreSaveQueue;
}

function flushPendingFirestoreSave() {
  if (!pendingFirestoreSave) return firestoreSaveQueue;
  clearTimeout(firestoreSaveTimer);
  firestoreSaveTimer = null;
  const pendingSave = pendingFirestoreSave;
  pendingFirestoreSave = null;
  return enqueueFirestoreSave(pendingSave);
}

function saveState() {
  const journalData = {
    pages: state.pages,
    activePageId: state.activePageId
  };

  if (firebaseUser) {
    if (!firestoreReady) {
      saveStatusEl.textContent = 'Chưa tải dữ liệu';
      return false;
    }

    const uid = firebaseUser.uid;
    const revision = ++saveRevision;
    saveStatusEl.textContent = 'Đang đồng bộ...';
    clearTimeout(firestoreSaveTimer);
    pendingFirestoreSave = { uid, journalData, revision };
    firestoreSaveTimer = setTimeout(flushPendingFirestoreSave, 350);
    return true;
  }

  saveStatusEl.textContent = 'Đang lưu...';
  try {
    localStorage.setItem(getJournalStorageKey(), JSON.stringify(journalData));
  } catch (error) {
    saveStatusEl.textContent = 'Không thể lưu';
    alert(`Không thể lưu trên thiết bị: ${error.message}`);
    return false;
  }
  setTimeout(() => {
    saveStatusEl.textContent = 'Đã lưu';
  }, 250);
  return true;
}

function getActivePage() {
  return state.pages.find(p => p.id === state.activePageId) || null;
}

function createNewJournal() {
  const newPage = {
    id: 'journal-' + Date.now(),
    title: '',
    emoji: EMOJIS[Math.floor(Math.random() * EMOJIS.length)],
    tag: 'Nhật ký',
    coverIndex: Math.floor(Math.random() * COVER_GRADIENTS.length),
    updatedAt: formatNowTimestamp(),
    blocks: [
      { id: 'b-' + Date.now(), type: 'p', content: '' }
    ]
  };

  state.pages.unshift(newPage);
  state.activePageId = newPage.id;
  saveState();
  renderSidebar();
  renderActivePage();
  pageTitleInput.focus();
}

function renderEmojiPicker() {
  emojiPopover.innerHTML = EMOJIS.map(emoji =>
    `<button class="emoji-option" type="button" data-emoji="${emoji}">${emoji}</button>`
  ).join('');
}

function renderSidebar() {
  const query = state.searchQuery.trim().toLowerCase();
  const filtered = state.pages.filter(p => {
    if (!query) return true;
    const titleMatch = (p.title || 'Nhật ký chưa đặt tên').toLowerCase().includes(query);
    const contentMatch = Array.isArray(p.blocks) && p.blocks.some(b =>
      (b.content || '').toLowerCase().includes(query)
    );
    return titleMatch || contentMatch;
  });

  pageCountLabel.textContent = filtered.length;

  if (filtered.length === 0) {
    pageListEl.innerHTML = `
      <div class="sidebar-empty-hint">
        ${state.pages.length === 0
          ? 'Chưa có nhật ký nào.<br>Nhấn nút bên dưới để tạo mới.'
          : 'Không tìm thấy nhật ký khớp từ khóa.'}
      </div>
    `;
    return;
  }

  pageListEl.innerHTML = filtered.map(page => `
    <div class="page-item ${page.id === state.activePageId ? 'active' : ''}" data-id="${page.id}">
      <div class="page-item-left">
        <span>${page.emoji || '\u{1F56F}\uFE0F'}</span>
        <span class="page-item-title">${escapeHtml(page.title || 'Nhật ký chưa đặt tên')}</span>
      </div>
      <div class="page-item-actions">
        <button class="rename-page-btn" type="button" title="Đổi tên nhật ký" aria-label="Đổi tên nhật ký" data-rename="${page.id}">✎</button>
        <button class="delete-page-btn" type="button" title="Xóa nhật ký" data-delete="${page.id}">×</button>
      </div>
    </div>
  `).join('');
}

function renderActivePage() {
  const page = getActivePage();

  if (!page) {
    emptyStateEl.style.display = 'flex';
    editorScrollEl.style.display = 'none';
    topbarEmoji.textContent = '';
    topbarTitle.textContent = 'Chưa có nhật ký';
    wordCountEl.textContent = '0 từ';
    return;
  }

  emptyStateEl.style.display = 'none';
  editorScrollEl.style.display = 'block';

  if (page.coverImage) {
    const coverPositionY = Number.isFinite(page.coverPositionY)
      ? Math.min(100, Math.max(0, page.coverPositionY))
      : 50;
    pageCoverEl.classList.add('has-custom-image');
    pageCoverEl.style.background = `url("${page.coverImage}") center ${coverPositionY}% / cover no-repeat`;
  } else {
    pageCoverEl.classList.remove('has-custom-image');
    pageCoverEl.style.background = COVER_GRADIENTS[(page.coverIndex || 0) % COVER_GRADIENTS.length];
  }
  pageCoverEl.classList.remove('is-adjusting');
  coverActionMenu.hidden = true;
  coverMenuButton.setAttribute('aria-expanded', 'false');
  alignCoverBtn.disabled = !page.coverImage;
  const safeEmoji = page.emoji || '\u{1F56F}\uFE0F';
  pageIconBtn.textContent = safeEmoji;
  pageTitleInput.value = page.title || '';
  pageTagEl.textContent = page.tag || 'Nhật ký';
  pageUpdatedAtEl.textContent = page.updatedAt || 'Vừa tạo';
  topbarEmoji.textContent = safeEmoji;
  topbarTitle.textContent = page.title || 'Nhật ký chưa đặt tên';

  blocksContainer.innerHTML = '';
  page.blocks.forEach(block => {
    blocksContainer.appendChild(createBlockElement(block));
  });

  updateWordCount();
}

function tryConvertMarkdownShortcut(block, text) {
  if (block.type !== 'p') return false;
  const rules = [
    { prefix: '# ', type: 'h1' },
    { prefix: '## ', type: 'h2' },
    { prefix: '[] ', type: 'todo' },
    { prefix: '[ ] ', type: 'todo' },
    { prefix: '- [ ] ', type: 'todo' },
    { prefix: '> ', type: 'quote' },
    { prefix: '! ', type: 'callout' }
  ];

  for (const rule of rules) {
    if (text.startsWith(rule.prefix)) {
      block.type = rule.type;
      block.content = text.slice(rule.prefix.length);
      touchActivePage(getActivePage());
      saveState();
      renderActivePage();
      focusBlock(block.id);
      return true;
    }
  }

  if (text.trim() === '---') {
    block.type = 'divider';
    block.content = '';
    touchActivePage(getActivePage());
    saveState();
    renderActivePage();
    insertBlockAfter(block.id, 'p');
    return true;
  }

  return false;
}

function createBlockElement(block) {
  const row = document.createElement('div');
  row.className = `block-row block-${block.type} ${block.checked ? 'checked' : ''}`;
  row.dataset.id = block.id;

  const actions = document.createElement('div');
  actions.className = 'block-actions';
  actions.innerHTML = `
    <button class="block-action-btn" type="button" title="Thêm khối bên dưới" data-action="add">+</button>
    <button class="block-action-btn" type="button" title="Xóa khối" data-action="delete">×</button>
  `;
  row.appendChild(actions);

  if (block.type === 'divider') {
    const line = document.createElement('div');
    line.className = 'divider-line';
    row.appendChild(line);
    return row;
  }

  if (block.type === 'todo') {
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'todo-checkbox';
    checkbox.checked = !!block.checked;
    checkbox.addEventListener('change', () => {
      block.checked = checkbox.checked;
      row.classList.toggle('checked', block.checked);
      touchActivePage(getActivePage());
      saveState();
    });
    row.appendChild(checkbox);
  }

  if (block.type === 'callout') {
    const icon = document.createElement('span');
    icon.className = 'callout-icon';
    icon.textContent = '\u{1F4A1}';
    row.appendChild(icon);
  }

  const content = document.createElement('div');
  content.className = 'block-content';
  content.contentEditable = 'true';
  content.dataset.placeholder = getPlaceholder(block.type);
  content.innerText = block.content || '';

  content.addEventListener('input', () => {
    const text = content.innerText;
    if (tryConvertMarkdownShortcut(block, text)) return;

    block.content = text;
    touchActivePage(getActivePage());
    updateWordCount();
    saveState();

    if (text.trim() === '/') {
      openSlashMenu(block.id, content);
    } else {
      closeSlashMenu();
    }
  });

  content.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && block.type !== 'code') {
      e.preventDefault();
      closeSlashMenu();
      const nextType = block.type === 'todo' && content.innerText.trim() !== '' ? 'todo' : 'p';
      insertBlockAfter(block.id, nextType);
    } else if (e.key === 'Backspace' && content.innerText.trim() === '') {
      if (block.type !== 'p') {
        e.preventDefault();
        block.type = 'p';
        saveState();
        renderActivePage();
        focusBlock(block.id);
        return;
      }
      const page = getActivePage();
      if (page && page.blocks.length > 1) {
        e.preventDefault();
        deleteBlock(block.id, true);
      }
    } else if (e.key === 'Escape') {
      closeSlashMenu();
    }
  });

  row.appendChild(content);
  return row;
}

function getPlaceholder(type) {
  const map = {
    p: "Viết nhật ký hôm nay, hoặc gõ '/' để chèn khối...",
    h1: 'Tiêu đề lớn...',
    h2: 'Tiêu đề mục...',
    todo: 'Việc cần làm...',
    quote: 'Nhập câu trích dẫn...',
    callout: 'Ghi chú quan trọng...',
    code: 'Nhập đoạn mã...'
  };
  return map[type] || '';
}

function appendBlock(type) {
  const page = getActivePage();
  if (!page) return;
  const newBlock = {
    id: 'b-' + Date.now() + Math.random().toString(16).slice(2, 6),
    type,
    content: '',
    checked: false
  };
  page.blocks.push(newBlock);
  touchActivePage(page);
  saveState();
  renderActivePage();
  if (type !== 'divider') focusBlock(newBlock.id);
}

function insertBlockAfter(targetId, type) {
  const page = getActivePage();
  if (!page) return;
  const idx = page.blocks.findIndex(b => b.id === targetId);
  const newBlock = {
    id: 'b-' + Date.now() + Math.random().toString(16).slice(2, 6),
    type,
    content: '',
    checked: false
  };
  page.blocks.splice(idx + 1, 0, newBlock);
  touchActivePage(page);
  saveState();
  renderActivePage();
  if (type !== 'divider') focusBlock(newBlock.id);
}

function deleteBlock(blockId, focusPrev = false) {
  const page = getActivePage();
  if (!page) return;
  const idx = page.blocks.findIndex(b => b.id === blockId);
  if (idx === -1) return;
  const prevBlock = page.blocks[idx - 1];
  page.blocks.splice(idx, 1);
  if (page.blocks.length === 0) {
    page.blocks.push({ id: 'b-' + Date.now(), type: 'p', content: '' });
  }
  touchActivePage(page);
  saveState();
  renderActivePage();
  if (focusPrev && prevBlock) {
    focusBlock(prevBlock.id);
  }
}

function focusBlock(blockId) {
  setTimeout(() => {
    const row = blocksContainer.querySelector(`.block-row[data-id="${blockId}"] .block-content`);
    if (row) {
      row.focus();
      const range = document.createRange();
      const sel = window.getSelection();
      range.selectNodeContents(row);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }, 10);
}

function openSlashMenu(blockId, targetEl) {
  state.slashTargetBlockId = blockId;
  const rect = targetEl.getBoundingClientRect();
  slashMenu.style.top = `${Math.min(rect.bottom + 6, window.innerHeight - 310)}px`;
  slashMenu.style.left = `${Math.min(rect.left, window.innerWidth - 260)}px`;
  slashMenu.classList.add('open');
}

function closeSlashMenu() {
  slashMenu.classList.remove('open');
  state.slashTargetBlockId = null;
}

function updateWordCount() {
  const page = getActivePage();
  if (!page) {
    wordCountEl.textContent = '0 từ';
    return;
  }
  const allText = [page.title, ...page.blocks.map(b => b.content || '')].join(' ').trim();
  const words = allText ? allText.split(/\s+/).length : 0;
  wordCountEl.textContent = `${words} từ`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}

function resizeCoverImage(file) {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith('image/')) {
      reject(new Error('Vui lòng chọn tệp hình ảnh.'));
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const image = new Image();
      image.onload = () => {
        const maxWidth = 1280;
        const maxHeight = 720;
        const scale = Math.min(maxWidth / image.width, maxHeight / image.height, 1);
        const width = Math.max(1, Math.round(image.width * scale));
        const height = Math.max(1, Math.round(image.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;

        const context = canvas.getContext('2d');
        context.fillStyle = '#1C1B19';
        context.fillRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', 0.78));
      };
      image.onerror = () => reject(new Error('Không thể đọc ảnh này.'));
      image.src = reader.result;
    };
    reader.onerror = () => reject(new Error('Không thể mở tệp ảnh.'));
    reader.readAsDataURL(file);
  });
}

function startRenamePage(pageId) {
  const page = state.pages.find(p => p.id === pageId);
  if (!page) return;

  const item = Array.from(pageListEl.querySelectorAll('.page-item'))
    .find(el => el.dataset.id === pageId);
  const titleEl = item?.querySelector('.page-item-title');
  if (!item || !titleEl) return;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'rename-page-input';
  input.value = page.title || '';
  input.placeholder = 'Tên nhật ký';
  titleEl.replaceWith(input);
  input.focus();
  input.select();

  let finished = false;
  const finishRename = (cancel = false) => {
    if (finished) return;
    finished = true;
    if (!cancel) {
      const nextTitle = input.value.trim();
      page.title = nextTitle;
      touchActivePage(page);
      saveState();
      if (page.id === state.activePageId) {
        pageTitleInput.value = nextTitle;
        topbarTitle.textContent = nextTitle || 'Nhật ký chưa đặt tên';
        updateWordCount();
      }
    }
    renderSidebar();
  };

  input.addEventListener('blur', () => finishRename(false));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      input.blur();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      finishRename(true);
    }
  });
}

function bindEvents() {
  const sidebar = document.getElementById('sidebar');
  const openBtn = document.getElementById('openSidebarBtn');
  const closeSidebar = () => {
    sidebar.classList.add('collapsed');
    openBtn.style.display = 'flex';
  };
  const openSidebar = () => {
    sidebar.classList.remove('collapsed');
    openBtn.style.display = 'none';
  };
  document.getElementById('toggleSidebarInner').addEventListener('click', closeSidebar);
  openBtn.addEventListener('click', openSidebar);
  if (window.matchMedia('(max-width: 768px)').matches) {
    closeSidebar();
  }

  let touchStart = null;
  sidebar.addEventListener('touchstart', (event) => {
    if (!window.matchMedia('(max-width: 768px)').matches) return;
    const touch = event.changedTouches[0];
    touchStart = { x: touch.clientX, y: touch.clientY };
  }, { passive: true });
  sidebar.addEventListener('touchend', (event) => {
    if (!touchStart) return;
    const touch = event.changedTouches[0];
    const deltaX = touch.clientX - touchStart.x;
    const deltaY = touch.clientY - touchStart.y;
    touchStart = null;
    if (deltaX < -55 && Math.abs(deltaX) > Math.abs(deltaY)) {
      closeSidebar();
    }
  }, { passive: true });
  sidebar.addEventListener('touchcancel', () => {
    touchStart = null;
  }, { passive: true });

  logoutBtn?.addEventListener('click', handleLogout);

  searchInput.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderSidebar();
  });

  pageListEl.addEventListener('click', (e) => {
    const renameId = e.target.dataset.rename;
    if (renameId) {
      e.stopPropagation();
      startRenamePage(renameId);
      return;
    }

    const delId = e.target.dataset.delete;
    if (delId) {
      e.stopPropagation();
      const target = state.pages.find(p => p.id === delId);
      const name = target?.title || 'Nhật ký chưa đặt tên';
      if (!confirm(`Bạn có chắc muốn xóa "${name}" không?`)) return;

      state.pages = state.pages.filter(p => p.id !== delId);
      if (state.activePageId === delId) {
        state.activePageId = state.pages[0]?.id || null;
      }
      saveState();
      renderSidebar();
      renderActivePage();
      return;
    }

    const item = e.target.closest('.page-item');
    if (item) {
      state.activePageId = item.dataset.id;
      saveState();
      renderSidebar();
      renderActivePage();
    }
  });

  pageListEl.addEventListener('dblclick', (e) => {
    const item = e.target.closest('.page-item');
    if (!item || e.target.closest('.delete-page-btn') || e.target.closest('.rename-page-btn')) return;
    e.preventDefault();
    e.stopPropagation();
    startRenamePage(item.dataset.id);
  });

  document.querySelector('.add-block-bar').addEventListener('click', (e) => {
    const button = e.target.closest('[data-insert]');
    if (button) appendBlock(button.dataset.insert);
  });

  document.getElementById('createPageBtn').addEventListener('click', createNewJournal);
  document.getElementById('emptyCreateBtn').addEventListener('click', createNewJournal);

  pageTitleInput.addEventListener('input', (e) => {
    const page = getActivePage();
    if (!page) return;
    page.title = e.target.value;
    topbarTitle.textContent = page.title || 'Nhật ký chưa đặt tên';
    touchActivePage(page);
    updateWordCount();
    saveState();
    renderSidebar();
  });

  let coverDrag = null;
  const closeCoverMenu = () => {
    coverActionMenu.hidden = true;
    coverMenuButton.setAttribute('aria-expanded', 'false');
  };

  coverMenuButton.addEventListener('click', () => {
    coverActionMenu.hidden = !coverActionMenu.hidden;
    coverMenuButton.setAttribute('aria-expanded', String(!coverActionMenu.hidden));
  });

  alignCoverBtn.addEventListener('click', () => {
    if (!getActivePage()?.coverImage) return;
    pageCoverEl.classList.add('is-adjusting');
    closeCoverMenu();
  });

  pageCoverEl.addEventListener('pointerdown', (event) => {
    const page = getActivePage();
    if (!page?.coverImage || event.target.closest('.cover-controls') || event.button !== 0) return;

    const coverPositionY = Number.isFinite(page.coverPositionY)
      ? Math.min(100, Math.max(0, page.coverPositionY))
      : 50;
    coverDrag = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startPosition: coverPositionY,
      moved: false
    };
    pageCoverEl.classList.add('is-dragging');
    pageCoverEl.setPointerCapture(event.pointerId);
    event.preventDefault();
  });

  pageCoverEl.addEventListener('pointermove', (event) => {
    if (!coverDrag || event.pointerId !== coverDrag.pointerId) return;

    const page = getActivePage();
    if (!page) return;
    const deltaY = event.clientY - coverDrag.startY;
    const nextPosition = Math.min(100, Math.max(
      0,
      coverDrag.startPosition - (deltaY / pageCoverEl.clientHeight) * 100
    ));
    const currentPosition = Number.isFinite(page.coverPositionY) ? page.coverPositionY : 50;
    if (nextPosition === currentPosition) return;

    page.coverPositionY = nextPosition;
    pageCoverEl.style.backgroundPosition = `center ${nextPosition}%`;
    coverDrag.moved = true;
  });

  const finishCoverDrag = (event) => {
    if (!coverDrag || (event && event.pointerId !== coverDrag.pointerId)) return;

    const moved = coverDrag.moved;
    coverDrag = null;
    pageCoverEl.classList.remove('is-dragging');
    pageCoverEl.classList.remove('is-adjusting');
    if (moved) {
      touchActivePage(getActivePage());
      saveState();
    }
  };
  pageCoverEl.addEventListener('pointerup', finishCoverDrag);
  pageCoverEl.addEventListener('pointercancel', finishCoverDrag);
  pageCoverEl.addEventListener('lostpointercapture', finishCoverDrag);

  document.getElementById('changeCoverBtn').addEventListener('click', () => {
    document.getElementById('coverImageInput').click();
  });

  document.getElementById('coverImageInput').addEventListener('change', async (e) => {
    const page = getActivePage();
    const file = e.target.files?.[0];
    if (!page || !file) return;

    const previousCover = page.coverImage;
    const previousPosition = page.coverPositionY;
    try {
      page.coverImage = await resizeCoverImage(file);
      page.coverPositionY = 50;
      if (!saveState()) {
        page.coverImage = previousCover;
        page.coverPositionY = previousPosition;
      }
      renderActivePage();
    } catch (error) {
      alert(error.message);
    } finally {
      e.target.value = '';
    }
  });

  pageIconBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    emojiPopover.classList.toggle('open');
  });

  emojiPopover.addEventListener('click', (e) => {
    const emoji = e.target.dataset.emoji;
    const page = getActivePage();
    if (emoji && page) {
      page.emoji = emoji;
      emojiPopover.classList.remove('open');
      touchActivePage(page);
      saveState();
      renderSidebar();
      renderActivePage();
    }
  });

  blocksContainer.addEventListener('click', (e) => {
    const btn = e.target.closest('.block-action-btn');
    if (!btn) return;
    const row = btn.closest('.block-row');
    const blockId = row.dataset.id;
    if (btn.dataset.action === 'add') {
      insertBlockAfter(blockId, 'p');
    } else if (btn.dataset.action === 'delete') {
      deleteBlock(blockId);
    }
  });

  slashMenu.addEventListener('click', (e) => {
    const item = e.target.closest('.slash-item');
    const page = getActivePage();
    if (!item || !state.slashTargetBlockId || !page) return;
    const newType = item.dataset.type;
    const block = page.blocks.find(b => b.id === state.slashTargetBlockId);
    if (block) {
      block.type = newType;
      block.content = '';
      touchActivePage(page);
      saveState();
      renderActivePage();
      if (newType !== 'divider') focusBlock(block.id);
    }
    closeSlashMenu();
  });

  document.addEventListener('click', (e) => {
    if (!emojiPopover.contains(e.target) && e.target !== pageIconBtn) {
      emojiPopover.classList.remove('open');
    }
    if (!pageCoverEl.querySelector('.cover-controls').contains(e.target)) {
      closeCoverMenu();
    }
    if (!slashMenu.contains(e.target)) {
      closeSlashMenu();
    }
  });
}

init();
