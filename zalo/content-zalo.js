
// content-zalo.js - Nhận dữ liệu từ injected-zalo.js, lưu vào chrome.storage.local (khóa zalo_*),
// lưu đệm ảnh/ghi âm, hiện Toast + khôi phục nội dung tại dòng "Tin nhắn đã được thu hồi",
// dùng chung background (badge) và popup với phần Facebook.

(function () {
  'use strict';
  if (window.__ZL_RECALL_CONTENT__) return;
  window.__ZL_RECALL_CONTENT__ = true;

  const SRC_MAIN = 'ZL_RECALL_MAIN';
  const SRC_CONTENT = 'ZL_RECALL_CONTENT';

  const KEY_CAPTURED = 'zalo_captured_messages_v1';
  const KEY_UNSENT = 'zalo_unsent_messages_v1';
  const KEY_NAMES = 'zalo_names_v1';
  const KEY_MEDIA_INDEX = 'zalo_media_index_v1';
  const MEDIA_PREFIX = 'zalo_media_v1:';
  const KEY_TOAST_ENABLED = 'fb_unsend_toast_enabled'; // dùng chung công tắc với phần Facebook

  const MAX_CAPTURED = 1500;
  const MAX_UNSENT = 1000;
  const MAX_MEDIA_CACHED = 150;
  const MAX_NAMES = 5000;
  const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
  const TOAST_FRESH_MS = 3 * 60 * 1000;
  const TOAST_LIFETIME_MS = 6500;

  // ==========================================================================
  // 0. TIỆN ÍCH & CHẨN ĐOÁN (không ghi nội dung tin nhắn)
  // ==========================================================================
  const diag = {
    capturedEvents: 0,
    recallEvents: 0,
    recallRestored: 0,
    recallMissed: 0,
    recallDuplicate: 0,
    mediaCached: 0,
    mediaCacheFail: {},
    domNoticesSeen: 0,
    domRestored: 0,
    domUnmatched: 0
  };
  const logBuf = [];

  function dlog(tag, data) {
    try {
      logBuf.push({ t: new Date().toISOString(), tag, data });
      if (logBuf.length > 300) logBuf.splice(0, logBuf.length - 300);
    } catch (_) {}
  }

  function ctxValid() {
    try {
      return Boolean(chrome && chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.local);
    } catch (_) {
      return false;
    }
  }

  function storageGet(keys) {
    return new Promise((resolve) => {
      if (!ctxValid()) return resolve({});
      try {
        chrome.storage.local.get(keys, (res) => resolve(res || {}));
      } catch (_) {
        resolve({});
      }
    });
  }

  function storageSet(obj) {
    return new Promise((resolve) => {
      if (!ctxValid()) return resolve(false);
      try {
        chrome.storage.local.set(obj, () => resolve(!chrome.runtime.lastError));
      } catch (_) {
        resolve(false);
      }
    });
  }

  function storageRemove(keys) {
    return new Promise((resolve) => {
      if (!ctxValid()) return resolve();
      try {
        chrome.storage.local.remove(keys, () => resolve());
      } catch (_) {
        resolve();
      }
    });
  }

  function postToMain(type, payload) {
    try {
      window.postMessage({ source: SRC_CONTENT, type, payload }, location.origin);
    } catch (_) {}
  }

  function isSafeMediaUrl(url) {
    return typeof url === 'string' && (/^https:\/\//i.test(url) || /^data:(image|audio|video)\//i.test(url));
  }

  function getMediaType(url) {
    if (!url || typeof url !== 'string') return 'image';
    if (url.startsWith('data:audio/') || /#zl=audio\b/.test(url)) return 'audio';
    if (url.startsWith('data:video/') || /#zl=video\b/.test(url)) return 'video';
    if (/#zl=file\b/.test(url)) return 'file';
    return 'image';
  }

  function getFileNameFromUrl(url) {
    const m = String(url).match(/#zl=file&name=([^&]*)/);
    if (!m) return 'Tệp đính kèm';
    try {
      return decodeURIComponent(m[1]) || 'Tệp đính kèm';
    } catch (_) {
      return m[1] || 'Tệp đính kèm';
    }
  }

  // ==========================================================================
  // 1. TRẠNG THÁI & NẠP DỮ LIỆU
  // ==========================================================================
  const state = {
    loaded: false,
    queue: [],
    captured: new Map(), // messageId (zl_<msgId>) -> bản ghi
    cliIndex: new Map(), // cliMsgId -> messageId
    users: {},
    groups: {},
    myUid: '',
    unsent: [],
    mediaIndex: [],
    toastEnabled: true
  };

  function indexRecord(rec) {
    state.captured.set(rec.messageId, rec);
    if (rec.cliMsgId) state.cliIndex.set(rec.cliMsgId, rec.messageId);
  }

  async function loadState() {
    const res = await storageGet([KEY_CAPTURED, KEY_UNSENT, KEY_NAMES, KEY_MEDIA_INDEX, KEY_TOAST_ENABLED]);
    const captured = Array.isArray(res[KEY_CAPTURED]) ? res[KEY_CAPTURED] : [];
    for (const rec of captured) {
      if (rec && rec.messageId) indexRecord(rec);
    }
    state.unsent = Array.isArray(res[KEY_UNSENT]) ? res[KEY_UNSENT] : [];
    const names = res[KEY_NAMES] && typeof res[KEY_NAMES] === 'object' ? res[KEY_NAMES] : {};
    state.users = names.users && typeof names.users === 'object' ? names.users : {};
    state.groups = names.groups && typeof names.groups === 'object' ? names.groups : {};
    state.myUid = typeof names.myUid === 'string' ? names.myUid : '';
    state.mediaIndex = Array.isArray(res[KEY_MEDIA_INDEX]) ? res[KEY_MEDIA_INDEX] : [];
    state.toastEnabled = res[KEY_TOAST_ENABLED] !== false;
    state.loaded = true;
    dlog('LOADED', { captured: state.captured.size, unsent: state.unsent.length });

    // Xếp các sự kiện đến trong lúc đang nạp vào cùng chuỗi tuần tự với sự kiện mới
    const queued = state.queue.splice(0, state.queue.length);
    eventChain = eventChain.then(async () => {
      for (const evt of queued) await dispatchEvent(evt);
    });
    scheduleDomScan();
  }

  // ==========================================================================
  // 2. LƯU TIN NHẮN ĐÃ BẮT ĐƯỢC
  // ==========================================================================
  let saveCapturedTimer = null;
  function saveCapturedSoon() {
    if (saveCapturedTimer) clearTimeout(saveCapturedTimer);
    saveCapturedTimer = setTimeout(() => {
      saveCapturedTimer = null;
      const cutoff = Date.now() - MAX_AGE_MS;
      let list = Array.from(state.captured.values()).filter((r) => (r.timestamp || 0) >= cutoff || r.isUnsent);
      list.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
      if (list.length > MAX_CAPTURED) list = list.slice(-MAX_CAPTURED);
      // Đồng bộ lại bộ nhớ trong tab với danh sách đã cắt bớt
      state.captured.clear();
      state.cliIndex.clear();
      for (const rec of list) indexRecord(rec);
      storageSet({ [KEY_CAPTURED]: list });
    }, 1500);
  }

  function upsertCaptured(m) {
    const byMsgKey = m.msgId ? `zl_${m.msgId}` : '';
    const existingKey =
      (byMsgKey && state.captured.has(byMsgKey) && byMsgKey) ||
      (m.cliMsgId && state.cliIndex.get(m.cliMsgId)) ||
      '';
    const key = existingKey || byMsgKey || `zl_c${m.cliMsgId}`;
    const prev = state.captured.get(key) || {};
    const rec = {
      platform: 'zalo',
      messageId: key,
      msgId: m.msgId || prev.msgId || '',
      cliMsgId: m.cliMsgId || prev.cliMsgId || '',
      msgType: m.msgType || prev.msgType || '',
      kind: m.kind || prev.kind || 'text',
      text: m.text || prev.text || '',
      attachments: Array.isArray(m.attachments) && m.attachments.length ? m.attachments : prev.attachments || [],
      senderId: m.uidFrom || prev.senderId || '',
      dName: m.dName || prev.dName || '',
      threadId: m.threadId || prev.threadId || '',
      isGroup: Boolean(m.isGroup || prev.isGroup),
      isSelf: Boolean(m.isSelf),
      timestamp: Number(m.ts) || prev.timestamp || Date.now(),
      isUnsent: Boolean(prev.isUnsent),
      unsentAt: prev.unsentAt || 0
    };
    indexRecord(rec);
    return rec;
  }

  function findCaptured(target) {
    if (!target) return null;
    if (target.msgId && state.captured.has(`zl_${target.msgId}`)) return state.captured.get(`zl_${target.msgId}`);
    if (target.cliMsgId && state.cliIndex.has(target.cliMsgId)) {
      return state.captured.get(state.cliIndex.get(target.cliMsgId)) || null;
    }
    return null;
  }

  function handleCaptured(payload) {
    const msgs = Array.isArray(payload && payload.msgs) ? payload.msgs : [];
    for (const m of msgs) {
      if (!m || (!m.msgId && !m.cliMsgId)) continue;
      diag.capturedEvents++;
      const rec = upsertCaptured(m);
      if (m.live && !rec.isUnsent && rec.attachments.some((u) => ['image', 'audio'].includes(getMediaType(u)))) {
        queueMediaCache(rec);
      }
    }
    if (msgs.length) saveCapturedSoon();
  }

  // ==========================================================================
  // 3. LƯU ĐỆM ẢNH / GHI ÂM (tải qua background để tránh CORS, nén ảnh WebP)
  // ==========================================================================
  const mediaQueue = [];
  let mediaWorkers = 0;

  function fetchMediaViaBackground(url, kind) {
    return new Promise((resolve) => {
      if (!ctxValid()) return resolve(null);
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          resolve(null);
        }
      }, 15000);
      try {
        chrome.runtime.sendMessage({ type: 'ZL_FETCH_MEDIA', url, kind }, (resp) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (chrome.runtime.lastError || !resp || !resp.ok || !isSafeMediaUrl(resp.dataUrl)) {
            const reason = chrome.runtime.lastError ? 'runtime' : (resp && resp.error) || 'unknown';
            let host = '';
            try {
              host = new URL(url).host;
            } catch (_) {}
            const k = `${host}:${reason}`;
            diag.mediaCacheFail[k] = (diag.mediaCacheFail[k] || 0) + 1;
            resolve(null);
          } else {
            resolve(resp.dataUrl);
          }
        });
      } catch (_) {
        clearTimeout(timer);
        resolve(null);
      }
    });
  }

  async function cacheMediaForRecord(rec) {
    const map = {};
    let any = false;
    for (const url of rec.attachments) {
      const type = getMediaType(url);
      if (type !== 'image' && type !== 'audio') continue;
      if (url.startsWith('data:')) continue;
      const dataUrl = await fetchMediaViaBackground(url, type);
      if (dataUrl) {
        map[url] = dataUrl;
        any = true;
      }
    }
    if (!any) return null;
    const mediaKey = MEDIA_PREFIX + rec.messageId;
    await storageSet({ [mediaKey]: map });
    diag.mediaCached++;
    state.mediaIndex = state.mediaIndex.filter((k) => k !== mediaKey);
    state.mediaIndex.push(mediaKey);
    if (state.mediaIndex.length > MAX_MEDIA_CACHED) {
      const evicted = state.mediaIndex.splice(0, state.mediaIndex.length - MAX_MEDIA_CACHED);
      await storageRemove(evicted);
    }
    await storageSet({ [KEY_MEDIA_INDEX]: state.mediaIndex });
    return map;
  }

  function queueMediaCache(rec) {
    if (mediaQueue.some((r) => r.messageId === rec.messageId)) return;
    mediaQueue.push(rec);
    pumpMediaQueue();
  }

  function pumpMediaQueue() {
    while (mediaWorkers < 2 && mediaQueue.length) {
      const rec = mediaQueue.shift();
      mediaWorkers++;
      cacheMediaForRecord(rec)
        .catch(() => {})
        .finally(() => {
          mediaWorkers--;
          pumpMediaQueue();
        });
    }
  }

  async function resolveAttachmentsForRecord(rec) {
    const mediaKey = MEDIA_PREFIX + rec.messageId;
    const res = await storageGet([mediaKey]);
    let map = res[mediaKey] && typeof res[mediaKey] === 'object' ? res[mediaKey] : null;
    const needsFetch = rec.attachments.some(
      (u) => ['image', 'audio'].includes(getMediaType(u)) && !u.startsWith('data:') && !(map && map[u])
    );
    if (needsFetch) {
      // Chưa kịp lưu đệm → thử tải ngay (link có thể vẫn còn sống ngay sau khi thu hồi)
      const fresh = await cacheMediaForRecord(rec).catch(() => null);
      if (fresh) map = { ...(map || {}), ...fresh };
    }
    return rec.attachments
      .map((u) => (map && isSafeMediaUrl(map[u]) ? map[u] : u))
      .filter((u) => isSafeMediaUrl(u.split('#')[0]) || isSafeMediaUrl(u));
  }

  // ==========================================================================
  // 4. TÊN NGƯỜI DÙNG / NHÓM
  // ==========================================================================
  let saveNamesTimer = null;
  let backfillTimer = null;

  function trimNameMap(map) {
    const keys = Object.keys(map);
    if (keys.length <= MAX_NAMES) return map;
    const out = {};
    for (const k of keys.slice(-MAX_NAMES)) out[k] = map[k];
    return out;
  }

  function handleNames(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.myUid) state.myUid = String(payload.myUid);
    if (payload.users && typeof payload.users === 'object') Object.assign(state.users, payload.users);
    if (payload.groups && typeof payload.groups === 'object') Object.assign(state.groups, payload.groups);
    if (saveNamesTimer) clearTimeout(saveNamesTimer);
    saveNamesTimer = setTimeout(() => {
      saveNamesTimer = null;
      state.users = trimNameMap(state.users);
      state.groups = trimNameMap(state.groups);
      storageSet({ [KEY_NAMES]: { myUid: state.myUid, users: state.users, groups: state.groups } });
    }, 2000);
    if (!backfillTimer) {
      backfillTimer = setTimeout(() => {
        backfillTimer = null;
        backfillNamesInUnsent();
      }, 2500);
    }
  }

  function resolveNames(rec) {
    const user = state.users[rec.senderId] || {};
    const person = rec.isSelf ? 'Bạn' : user.name || rec.dName || '';
    let thread = '';
    if (rec.isGroup) thread = (state.groups[rec.threadId] || {}).name || '';
    else if (rec.isSelf) thread = (state.users[rec.threadId] || {}).name || '';
    else thread = person;
    const avatar = !rec.isSelf && /^https:\/\//i.test(user.avatar || '') ? user.avatar : '';
    const shownPerson = person || 'Người dùng Zalo';
    const senderName = thread && thread !== shownPerson ? `${shownPerson} • ${thread}` : shownPerson;
    return { person, thread, avatar, senderName };
  }

  async function backfillNamesInUnsent() {
    const res = await storageGet([KEY_UNSENT]);
    const list = Array.isArray(res[KEY_UNSENT]) ? res[KEY_UNSENT] : [];
    let changed = false;
    for (const item of list) {
      if (!item || item.platform !== 'zalo') continue;
      const names = resolveNames({ ...item, dName: item.personName || '' });
      let itemChanged = false;
      if (!item.personName && names.person) {
        item.personName = names.person;
        itemChanged = true;
      }
      if (!item.threadName && names.thread) {
        item.threadName = names.thread;
        itemChanged = true;
      }
      if (!item.avatarUrl && names.avatar) {
        item.avatarUrl = names.avatar;
        itemChanged = true;
      }
      if (itemChanged) {
        item.senderName = names.senderName;
        changed = true;
      }
    }
    if (changed) {
      state.unsent = list;
      await storageSet({ [KEY_UNSENT]: list });
    }
  }

  // ==========================================================================
  // 5. XỬ LÝ THU HỒI
  // ==========================================================================
  function buildUnsentRecord(rec, attachments) {
    const names = resolveNames(rec);
    return {
      platform: 'zalo',
      messageId: rec.messageId,
      msgId: rec.msgId,
      cliMsgId: rec.cliMsgId,
      msgType: rec.msgType,
      text: rec.text,
      attachments,
      senderId: rec.isSelf ? '' : rec.senderId,
      threadId: rec.threadId,
      isGroup: rec.isGroup,
      isSelf: rec.isSelf,
      personName: names.person,
      threadName: names.thread,
      senderName: names.senderName,
      avatarUrl: names.avatar,
      timestamp: rec.timestamp,
      unsentAt: rec.unsentAt || Date.now(),
      isUnsent: true,
      source: 'zalo-web'
    };
  }

  async function upsertUnsentRecord(record) {
    // Đọc-sửa-ghi để không đè lên thao tác xóa vừa làm trong popup
    const res = await storageGet([KEY_UNSENT]);
    const list = Array.isArray(res[KEY_UNSENT]) ? res[KEY_UNSENT] : [];
    const idx = list.findIndex((x) => x && x.messageId === record.messageId);
    if (idx >= 0) list[idx] = { ...list[idx], ...record };
    else list.unshift(record);
    if (list.length > MAX_UNSENT) list.length = MAX_UNSENT;
    await storageSet({ [KEY_UNSENT]: list });
    state.unsent = list;
  }

  function notifyBadge() {
    if (!ctxValid()) return;
    try {
      chrome.runtime.sendMessage({ type: 'INCREMENT_UNREAD_BADGE' }, () => void chrome.runtime.lastError);
    } catch (_) {}
  }

  async function handleRecall(p) {
    diag.recallEvents++;
    const target = (p && p.target) || {};
    let rec = findCaptured(target);
    if (!rec && p && p.original) rec = upsertCaptured(p.original);
    if (!rec) {
      diag.recallMissed++;
      dlog('RECALL-MISSED', { hasMsgId: Boolean(target.msgId), hasCliMsgId: Boolean(target.cliMsgId) });
      return;
    }
    if (rec.isUnsent) {
      diag.recallDuplicate++;
      return;
    }
    rec.isUnsent = true;
    rec.unsentAt = Number(p.recallTs) || Date.now();
    saveCapturedSoon();

    const attachments = await resolveAttachmentsForRecord(rec);
    const record = buildUnsentRecord(rec, attachments);
    await upsertUnsentRecord(record);
    diag.recallRestored++;
    dlog('RECALL-RESTORED', {
      kind: rec.kind,
      textLen: (rec.text || '').length,
      attachments: attachments.length,
      isGroup: rec.isGroup,
      isSelf: rec.isSelf
    });

    if (Date.now() - record.unsentAt < TOAST_FRESH_MS) {
      if (!record.isSelf) notifyBadge();
      showToast(record);
    }
    scheduleDomScan();
  }

  async function dispatchEvent(evt) {
    try {
      if (evt.type === 'ZL_MSG_CAPTURED') handleCaptured(evt.payload);
      else if (evt.type === 'ZL_MSG_RECALLED') await handleRecall(evt.payload);
      else if (evt.type === 'ZL_NAMES') handleNames(evt.payload);
    } catch (e) {
      dlog('ERROR', { type: evt.type, err: String((e && e.message) || e) });
    }
  }

  // Xử lý tuần tự để lệnh thu hồi luôn chạy sau khi tin gốc đã được ghi nhận
  let eventChain = Promise.resolve();
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.source !== SRC_MAIN) return;
    const { type, payload } = event.data;
    if (type === 'ZL_DEBUG_DUMP') {
      onMainDump(payload);
      return;
    }
    if (type === 'ZL_FIBER_IDS_DONE') {
      fiberRequestPending = false;
      scanDomNow();
      return;
    }
    const evt = { type, payload };
    if (!state.loaded) {
      state.queue.push(evt);
      return;
    }
    eventChain = eventChain.then(() => dispatchEvent(evt));
  });

  // ==========================================================================
  // 6. GIAO DIỆN: ICON, MEDIA, LIGHTBOX, TOAST (dùng lại class CSS của styles.css)
  // ==========================================================================
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_PATHS = {
    unsend: [
      'M20 11.5c0 4.1-3.6 7.5-8 7.5-1 0-1.9-.2-2.8-.5L4 20l1.3-3.9A7.2 7.2 0 0 1 4 11.5C4 7.4 7.6 4 12 4s8 3.4 8 7.5z',
      'M10.2 8.8 8 11l2.2 2.2',
      'M8.2 11h4.8a2.3 2.3 0 0 1 0 4.6h-1.2'
    ],
    close: ['M6 6l12 12', 'M18 6 6 18'],
    download: ['M12 4v11', 'm7 10 5 5 5-5', 'M5 20h14']
  };

  function createIcon(paths) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'fb-unsend-icon');
    svg.setAttribute('aria-hidden', 'true');
    paths.forEach((d) => {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    });
    return svg;
  }

  function openImageLightbox(url) {
    if (!isSafeMediaUrl(url) || !document.body) return;
    const existing = document.getElementById('fb-unsend-lightbox-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'fb-unsend-lightbox-overlay';

    function onKeyDown(e) {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeLightbox();
    }
    function closeLightbox() {
      overlay.remove();
      document.removeEventListener('keydown', onKeyDown, true);
    }

    const modal = document.createElement('div');
    modal.className = 'fb-unsend-lightbox-modal';
    modal.addEventListener('click', (e) => e.stopPropagation());

    const img = document.createElement('img');
    img.src = url;
    img.className = 'fb-unsend-lightbox-img';
    img.alt = 'Ảnh tin nhắn Zalo đã khôi phục';

    const downloadBtn = document.createElement('a');
    downloadBtn.href = url;
    downloadBtn.download = `zalo-recalled-image-${Date.now()}.webp`;
    downloadBtn.className = 'fb-unsend-lightbox-download';
    downloadBtn.appendChild(createIcon(ICON_PATHS.download));
    downloadBtn.appendChild(document.createTextNode('Tải ảnh về máy'));
    if (!url.startsWith('data:')) {
      downloadBtn.target = '_blank';
      downloadBtn.rel = 'noopener noreferrer';
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'fb-unsend-lightbox-close';
    closeBtn.title = 'Đóng (Esc)';
    closeBtn.setAttribute('aria-label', 'Đóng');
    closeBtn.appendChild(createIcon(ICON_PATHS.close));
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeLightbox();
    });

    modal.appendChild(img);
    modal.appendChild(downloadBtn);
    overlay.appendChild(closeBtn);
    overlay.appendChild(modal);
    overlay.addEventListener('click', closeLightbox);
    document.addEventListener('keydown', onKeyDown, true);
    document.body.appendChild(overlay);
  }

  function createMediaElement(url, isToast) {
    const type = getMediaType(url);
    const cleanUrl = url.startsWith('data:') ? url : url.split('#')[0];
    if (!isSafeMediaUrl(cleanUrl)) return document.createTextNode('');

    if (type === 'file') {
      const a = document.createElement('a');
      a.href = cleanUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.className = 'zl-recall-file';
      a.textContent = `📎 ${getFileNameFromUrl(url)}`;
      a.addEventListener('click', (e) => e.stopPropagation());
      return a;
    }
    if (type === 'audio' || type === 'video') {
      const el = document.createElement(type);
      el.controls = true;
      el.preload = 'metadata';
      if (type === 'video') el.playsInline = true;
      el.src = cleanUrl;
      el.className = isToast
        ? `fb-unsend-toast-${type}`
        : type === 'audio'
          ? 'fb-unsend-restored-audio'
          : 'fb-unsend-restored-video';
      el.addEventListener('click', (e) => e.stopPropagation());
      el.addEventListener('error', () => {
        const notice = document.createElement('span');
        notice.className = 'fb-unsend-inline-text';
        notice.textContent =
          type === 'audio'
            ? '🎵 Ghi âm không còn khả dụng (liên kết trên máy chủ Zalo đã hết hạn)'
            : '🎬 Video không còn khả dụng (liên kết trên máy chủ Zalo đã hết hạn)';
        el.replaceWith(notice);
      });
      return el;
    }
    const img = document.createElement('img');
    img.src = cleanUrl;
    img.className = isToast ? 'fb-unsend-toast-thumb' : 'fb-unsend-restored-img';
    img.title = 'Nhấn để phóng to hoặc tải ảnh';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('click', (e) => {
      e.stopPropagation();
      openImageLightbox(cleanUrl);
    });
    img.addEventListener('error', () => img.remove());
    return img;
  }

  function describeAttachments(list) {
    const types = list.map(getMediaType);
    if (types.includes('audio')) return 'Đính kèm tin nhắn thoại';
    if (types.includes('video')) return `Đính kèm ${types.filter((t) => t === 'video').length} video`;
    if (types.includes('file')) return 'Đính kèm tệp';
    return `Đính kèm ${list.length} hình ảnh / nhãn dán`;
  }

  function showToast(record) {
    if (!state.toastEnabled || !document.body) return;

    let container = document.getElementById('fb-unsend-toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'fb-unsend-toast-container';
      document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    toast.className = `fb-unsend-toast${record.isSelf ? ' fb-unsend-toast-self' : ''}`;
    toast.dataset.zlMsgId = record.messageId || '';

    let remainingMs = TOAST_LIFETIME_MS;
    let startedAt = Date.now();
    let hideTimer = null;

    function dismiss() {
      clearTimeout(hideTimer);
      if (!toast.isConnected) return;
      toast.classList.add('fb-unsend-toast-hide');
      setTimeout(() => toast.remove(), 300);
    }

    toast.addEventListener('mouseenter', () => {
      clearTimeout(hideTimer);
      remainingMs -= Date.now() - startedAt;
    });
    toast.addEventListener('mouseleave', () => {
      startedAt = Date.now();
      hideTimer = setTimeout(dismiss, Math.max(800, remainingMs));
    });

    const header = document.createElement('div');
    header.className = 'fb-unsend-toast-header';

    const iconTile = document.createElement('div');
    iconTile.className = 'fb-unsend-toast-icon';
    iconTile.appendChild(createIcon(ICON_PATHS.unsend));

    const heading = document.createElement('div');
    heading.className = 'fb-unsend-toast-heading';
    const title = document.createElement('div');
    title.className = 'fb-unsend-toast-title';
    title.textContent = record.isSelf ? 'Bạn vừa thu hồi một tin nhắn' : 'Vừa có tin nhắn Zalo bị thu hồi';
    const sender = document.createElement('div');
    sender.className = 'fb-unsend-toast-sender';
    sender.textContent = record.senderName || 'Zalo';
    sender.title = record.senderName || 'Zalo';
    heading.appendChild(title);
    heading.appendChild(sender);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'fb-unsend-toast-close';
    closeBtn.title = 'Đóng thông báo';
    closeBtn.setAttribute('aria-label', 'Đóng thông báo');
    closeBtn.appendChild(createIcon(ICON_PATHS.close));
    closeBtn.addEventListener('click', dismiss);

    header.appendChild(iconTile);
    header.appendChild(heading);
    header.appendChild(closeBtn);

    const atts = (record.attachments || []).filter((u) => typeof u === 'string');
    const body = document.createElement('div');
    body.className = 'fb-unsend-toast-body';
    if (record.text) {
      body.textContent = record.text;
    } else {
      body.classList.add('fb-unsend-toast-body-muted');
      body.textContent = atts.length ? describeAttachments(atts) : 'Không rõ nội dung';
    }

    toast.appendChild(header);
    toast.appendChild(body);

    const visualAtts = atts.filter((u) => getMediaType(u) !== 'file');
    if (visualAtts.length) {
      const thumbs = document.createElement('div');
      thumbs.className = 'fb-unsend-toast-thumbs';
      visualAtts.slice(0, 3).forEach((u) => thumbs.appendChild(createMediaElement(u, true)));
      toast.appendChild(thumbs);
    }

    const progress = document.createElement('div');
    progress.className = 'fb-unsend-toast-progress';
    progress.style.animationDuration = `${TOAST_LIFETIME_MS}ms`;
    toast.appendChild(progress);

    container.appendChild(toast);
    hideTimer = setTimeout(dismiss, TOAST_LIFETIME_MS);
  }

  // ==========================================================================
  // 7. KHÔI PHỤC TẠI DÒNG "TIN NHẮN ĐÃ ĐƯỢC THU HỒI" TRÊN KHUNG CHAT
  // ==========================================================================
  const NOTICE_RE =
    /^(tin nhắn đã (được |bị )?thu hồi|(bạn )?đã thu hồi (một )?tin nhắn|(this )?message (has been|was) (recalled|unsent|revoked)|you recalled a message|.{1,60} đã thu hồi (một )?tin nhắn)\.?$/i;
  const ID_RE = /\d{10,20}/g;
  const placedRecords = new Map(); // messageId -> phần tử đã gắn nội dung
  let fiberRequestPending = false;
  let lastFiberRequestAt = 0;

  function findNoticeElements() {
    const out = [];
    if (!document.body) return out;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const t = n.nodeValue;
        if (!t || t.length > 90) return NodeFilter.FILTER_REJECT;
        return NOTICE_RE.test(t.trim()) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (!el || el.closest('#fb-unsend-toast-container, .zl-recall-restored')) continue;
      out.push(el);
    }
    return out;
  }

  function idsOnElement(el) {
    const ids = new Set();
    const mid = el.getAttribute('data-zl-mid');
    const cmid = el.getAttribute('data-zl-cmid');
    if (mid) ids.add(mid);
    if (cmid) ids.add(cmid);
    for (const attr of Array.from(el.attributes)) {
      if (attr.name !== 'id' && !attr.name.startsWith('data-')) continue;
      const matches = String(attr.value).match(ID_RE);
      if (matches) matches.forEach((m) => ids.add(m));
    }
    return ids;
  }

  // Chỉ dùng tầng gần nhất có mang ID: leo lên khối cha chứa nhiều tin dễ khớp nhầm sang tin khác
  function matchNoticeElement(el) {
    let cur = el;
    for (let up = 0; cur && up < 10 && cur !== document.body; up++, cur = cur.parentElement) {
      const ids = idsOnElement(cur);
      if (ids.size) return matchUnsentByIds(ids);
    }
    return null;
  }

  function matchUnsentByIds(ids) {
    if (!ids.size) return null;
    for (const rec of state.unsent) {
      if (!rec || rec.platform !== 'zalo') continue;
      if ((rec.msgId && ids.has(String(rec.msgId))) || (rec.cliMsgId && ids.has(String(rec.cliMsgId)))) {
        return rec;
      }
    }
    return null;
  }

  // ── Hiển thị giống bản Messenger: bong bóng "đã thu hồi" đổi viền đỏ + nền hồng nhạt
  //    (.fb-unsend-restored-bubble dùng chung styles.css), nội dung gốc chữ đỏ đậm nằm ngay trong bong bóng.
  const BUBBLE_CLASS = 'fb-unsend-restored-bubble';
  const hostByNotice = new WeakMap(); // dòng thông báo -> { host, own }

  function isTransparentColor(c) {
    return !c || c === 'transparent' || /rgba\([^)]*,\s*0(\.0+)?\)$/.test(c);
  }

  // Bong bóng = tầng gần nhất có bo góc và có nền hoặc viền; dừng khi đã chạm cả hàng chat
  function findBubbleElement(noticeEl) {
    const maxWidth = Math.max(360, window.innerWidth * 0.7);
    let cur = noticeEl;
    for (let up = 0; cur && up < 6 && cur !== document.body; up++, cur = cur.parentElement) {
      if (up > 0 && cur.getBoundingClientRect().width > maxWidth) break;
      const cs = getComputedStyle(cur);
      const radius = parseFloat(cs.borderTopLeftRadius) || 0;
      const border = parseFloat(cs.borderTopWidth) || 0;
      if (radius >= 6 && (border > 0 || !isTransparentColor(cs.backgroundColor))) return cur;
    }
    return null;
  }

  // Nền thật phía sau bong bóng tối màu → Zalo đang ở giao diện tối → đổi sang bảng màu đỏ sáng.
  // (Không dựa vào màu chữ: dòng "đã thu hồi" của Zalo luôn là chữ xám ở cả hai chế độ.)
  function isDarkBackground(el) {
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const m = String(getComputedStyle(cur).backgroundColor || '').match(/[\d.]+/g);
      if (!m || m.length < 3) continue;
      const alpha = m.length >= 4 ? Number(m[3]) : 1;
      if (alpha < 0.5) continue; // nền trong suốt / chỉ phủ màu nhẹ → xét tầng cha
      const [r, g, b] = m.map(Number);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b < 110;
    }
    return false;
  }

  function decorateHost(noticeEl, host, own) {
    // Đo nền TRƯỚC khi gắn class (class gắn vào sẽ thay nền bằng lớp hồng nhạt trong suốt)
    const dark = host.classList.contains(BUBBLE_CLASS)
      ? host.classList.contains('zl-recall-dark')
      : isDarkBackground(host);
    host.classList.add(BUBBLE_CLASS, 'zl-recall-host');
    if (own) host.classList.add('zl-recall-own-bubble');
    host.classList.toggle('zl-recall-dark', dark);
    // Gỡ giới hạn chiều cao / cắt chữ của các tầng từ dòng thông báo tới bong bóng để khung giãn theo nội dung
    for (let cur = noticeEl; cur; cur = cur.parentElement) {
      cur.classList.add('zl-recall-grow');
      if (cur === host) break;
    }
  }

  function renderInline(el, rec) {
    const prevEl = placedRecords.get(rec.messageId);
    if (prevEl && prevEl !== el && prevEl.isConnected) return; // bản ghi đã gắn ở dòng khác

    const bubble = findBubbleElement(el);
    const host = bubble || el;
    const own = !bubble;
    if (!host.querySelector('.zl-recall-restored')) {
      const wrap = document.createElement('div');
      wrap.className = 'zl-recall-restored';
      wrap.setAttribute('data-zl-for', rec.messageId);

      const atts = (rec.attachments || []).filter((u) => typeof u === 'string');
      const fileAtts = atts.filter((u) => getMediaType(u) === 'file');
      // Tin gửi tệp: dòng chữ "📎 tên (dung lượng)" trùng với link tệp → chỉ hiện link, lấy chữ đó làm nhãn
      const textIsFileLabel = fileAtts.length === 1 && /^📎/.test(rec.text || '');
      if ((rec.text && !textIsFileLabel) || !atts.length) {
        const textEl = document.createElement('div');
        textEl.className = 'fb-unsend-inline-text zl-recall-text';
        textEl.textContent = rec.text || 'Không rõ nội dung';
        wrap.appendChild(textEl);
      }
      if (atts.length) {
        const list = document.createElement('div');
        list.className = 'fb-unsend-media-list';
        atts.forEach((u) => {
          const node = createMediaElement(u, false);
          if (textIsFileLabel && node.classList && node.classList.contains('zl-recall-file')) {
            node.textContent = rec.text;
          }
          list.appendChild(node);
        });
        wrap.appendChild(list);
      }
      host.appendChild(wrap);
      diag.domRestored++;
    }
    decorateHost(el, host, own);
    el.setAttribute('data-zl-restored', '1');
    hostByNotice.set(el, { host, own });
    placedRecords.set(rec.messageId, el);
  }

  // Dòng đã khôi phục: còn nguyên thì bỏ qua; Zalo vẽ lại làm mất class thì gắn lại
  function isStillRestored(el) {
    if (el.getAttribute('data-zl-restored') !== '1') return false;
    const info = hostByNotice.get(el);
    if (!info || !info.host.isConnected || !info.host.querySelector('.zl-recall-restored')) return false;
    if (!info.host.classList.contains(BUBBLE_CLASS)) decorateHost(el, info.host, info.own);
    return true;
  }

  function scanDomNow() {
    if (!state.loaded || !document.body) return;
    if (!state.unsent.some((r) => r && r.platform === 'zalo')) return;

    const notices = findNoticeElements();
    diag.domNoticesSeen = notices.length;
    let needFiber = false;
    let unmatched = 0;
    for (const el of notices) {
      if (isStillRestored(el)) continue;
      const rec = matchNoticeElement(el);
      if (rec) {
        renderInline(el, rec);
        continue;
      }
      if (!el.hasAttribute('data-zl-notice-req')) {
        el.setAttribute('data-zl-notice-req', '1');
        needFiber = true;
      } else {
        unmatched++;
      }
    }
    diag.domUnmatched = unmatched;
    // Nhờ MAIN world đọc React Fiber để lấy msgId của các dòng chưa khớp
    if (needFiber && !fiberRequestPending && Date.now() - lastFiberRequestAt > 300) {
      fiberRequestPending = true;
      lastFiberRequestAt = Date.now();
      postToMain('ZL_REQ_FIBER_IDS', {});
      setTimeout(() => {
        fiberRequestPending = false;
      }, 2000);
    }
  }

  let domScanTimer = null;
  function scheduleDomScan() {
    if (domScanTimer) return;
    domScanTimer = setTimeout(() => {
      domScanTimer = null;
      try {
        scanDomNow();
      } catch (e) {
        dlog('DOM-SCAN-ERROR', { err: String((e && e.message) || e) });
      }
    }, 400);
  }

  function startDomObserver() {
    if (!document.body) {
      window.addEventListener('DOMContentLoaded', startDomObserver, { once: true });
      return;
    }
    const observer = new MutationObserver(() => scheduleDomScan());
    observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') scheduleDomScan();
    });
  }

  // ==========================================================================
  // 8. ĐỒNG BỘ VỚI POPUP & XUẤT LOG GỠ LỖI (Alt + Shift + D)
  // ==========================================================================
  try {
    if (ctxValid() && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') return;
        if (changes[KEY_TOAST_ENABLED]) state.toastEnabled = changes[KEY_TOAST_ENABLED].newValue !== false;
        if (changes[KEY_UNSENT]) {
          const nv = changes[KEY_UNSENT].newValue;
          state.unsent = Array.isArray(nv) ? nv : [];
          scheduleDomScan();
        }
      });
    }
  } catch (_) {}

  // Hỏi MAIN world lấy số liệu chẩn đoán; quá thời gian thì trả về null (MAIN chưa chạy)
  const mainDumpWaiters = [];
  function requestMainDump(timeoutMs) {
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        const i = mainDumpWaiters.indexOf(waiter);
        if (i >= 0) mainDumpWaiters.splice(i, 1);
        resolve(null);
      }, timeoutMs);
      mainDumpWaiters.push(waiter);
      postToMain('ZL_REQ_DEBUG', {});
    });
  }

  function onMainDump(dump) {
    const waiters = mainDumpWaiters.splice(0, mainDumpWaiters.length);
    for (const w of waiters) {
      clearTimeout(w.timer);
      w.resolve(dump);
    }
  }

  function downloadJson(obj, filename) {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 500);
  }

  function buildDebugReport(mainDump) {
    let version = '';
    try {
      version = chrome.runtime.getManifest().version;
    } catch (_) {}
    const recentShapes = Array.from(state.captured.values())
      .slice(-30)
      .map((r) => ({
        msgType: r.msgType,
        kind: r.kind,
        textLen: (r.text || '').length,
        attachments: (r.attachments || []).map((u) => getMediaType(u)),
        isGroup: r.isGroup,
        isSelf: r.isSelf,
        hasMsgId: Boolean(r.msgId),
        hasCliMsgId: Boolean(r.cliMsgId),
        isUnsent: Boolean(r.isUnsent)
      }));
    return {
      note: 'Log chẩn đoán phần Zalo — KHÔNG chứa nội dung tin nhắn, tên hay khóa phiên',
      exportedAt: new Date().toISOString(),
      version,
      userAgent: navigator.userAgent,
      main: mainDump || { error: 'MAIN world không phản hồi (injected-zalo.js chưa chạy?)' },
      content: {
        loaded: state.loaded,
        capturedCount: state.captured.size,
        unsentCount: state.unsent.filter((r) => r && r.platform === 'zalo').length,
        usersKnown: Object.keys(state.users).length,
        groupsKnown: Object.keys(state.groups).length,
        myUidKnown: Boolean(state.myUid),
        mediaCachedKeys: state.mediaIndex.length,
        toastEnabled: state.toastEnabled,
        diag,
        recentShapes,
        logs: logBuf
      }
    };
  }

  function triggerDebugExport() {
    requestMainDump(1500).then((dump) =>
      downloadJson(buildDebugReport(dump), `zalo-recall-debug-${Date.now()}.json`)
    );
  }

  // Nghe ở window + pha capture: chạy trước mọi listener của Zalo gắn trên document/phần tử
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.altKey && e.shiftKey && !e.ctrlKey && (e.code === 'KeyD' || e.key === 'D' || e.key === 'd')) {
        e.preventDefault();
        triggerDebugExport();
      }
    },
    true
  );

  try {
    if (ctxValid() && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg) return;
        if (msg.type === 'TRIGGER_DEBUG_EXPORT') {
          triggerDebugExport();
          sendResponse({ ok: true });
        } else if (msg.type === 'ZL_GET_STATUS') {
          // Popup hỏi trạng thái / lấy log: trả báo cáo về để popup tự hiển thị hoặc tải xuống
          requestMainDump(1200).then((dump) => sendResponse({ ok: true, report: buildDebugReport(dump) }));
          return true;
        }
      });
    }
  } catch (_) {}

  // ==========================================================================
  // 9. KHỞI ĐỘNG
  // ==========================================================================
  loadState();
  startDomObserver();
})();
