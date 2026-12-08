
// injected-zalo.js - Chạy trong MAIN world của chat.zalo.me.
// Đọc thụ động luồng WebSocket (tự giải mã AES-GCM bằng khóa phiên Zalo gửi ở đầu kết nối),
// kết quả JSON.parse và message từ Worker để ghi nhận tin nhắn + sự kiện thu hồi (msgType "chat.undo").
// Không gửi gì ra ngoài: mọi thứ chỉ được chuyển sang content-zalo.js qua window.postMessage.

(function () {
  'use strict';
  if (window.__ZL_RECALL_INJECTED__) return;
  window.__ZL_RECALL_INJECTED__ = true;

  // ── CÔNG TẮC ─────────────────────────────────────────────────────────────
  // true  = thay JSON.parse để bắt thêm lịch sử chat tải lại + tên nhóm/hồ sơ (đầy đủ hơn).
  // false = chế độ kín: chỉ gắn thêm listener vào WebSocket/Worker, KHÔNG thay JSON.parse.
  //         Lỗi JSON của chính Zalo sẽ không còn dòng chrome-extension://... trong stack trace
  //         (thứ có thể bị công cụ báo lỗi của Zalo gửi về máy chủ). Đổi xong: Reload extension + F5 tab.
  const ENABLE_JSON_PARSE_HOOK = true;

  const SRC_MAIN = 'ZL_RECALL_MAIN';
  const SRC_CONTENT = 'ZL_RECALL_CONTENT';
  const PAGE_LOAD_TIME = Date.now();
  const MAX_MSG_AGE_MS = 7 * 24 * 3600 * 1000;
  const MAX_RECENT = 3000;
  const MAX_TEXT_LEN = 5000;

  const origJSONParse = JSON.parse;
  const utf8Decoder = new TextDecoder('utf-8');

  // ==========================================================================
  // 0. CHẨN ĐOÁN — chỉ ghi số đếm và cấu trúc khóa, KHÔNG ghi nội dung tin nhắn / khóa giải mã
  // ==========================================================================
  const diag = {
    startedAt: new Date(PAGE_LOAD_TIME).toISOString(),
    path: location.pathname,
    websockets: [],
    workers: [],
    cmdCounts: {},
    cipherKeySeen: 0,
    decodeOk: 0,
    decodeFail: 0,
    errors: [],
    jsonParseHits: 0,
    workerMsgHits: 0,
    msgTypeCounts: {},
    capturedCount: 0,
    undoCount: 0,
    undoMatchedInMain: 0,
    fiberRequests: 0,
    fiberFound: 0,
    shapeSamples: []
  };
  const logBuf = [];

  function dlog(tag, data) {
    try {
      logBuf.push({ t: new Date().toISOString(), tag, data });
      if (logBuf.length > 300) logBuf.splice(0, logBuf.length - 300);
    } catch (_) {}
  }

  function pushErr(where, err) {
    diag.errors.push({
      t: new Date().toISOString(),
      where,
      err: String((err && err.message) || err).slice(0, 200)
    });
    if (diag.errors.length > 40) diag.errors.shift();
  }

  // Chỉ mô tả tên khóa + kiểu dữ liệu, không lấy giá trị
  function describeShape(obj, depth = 0) {
    if (obj === null) return 'null';
    if (Array.isArray(obj)) {
      if (depth >= 4) return `Array(${obj.length})`;
      return { arrayLen: obj.length, item: obj.length ? describeShape(obj[0], depth + 1) : 'empty' };
    }
    if (typeof obj === 'object') {
      if (depth >= 4) return 'Object';
      const out = {};
      for (const k of Object.keys(obj).slice(0, 40)) out[k] = describeShape(obj[k], depth + 1);
      return out;
    }
    return typeof obj;
  }

  function addShapeSample(label, obj) {
    if (diag.shapeSamples.length >= 30) return;
    try {
      diag.shapeSamples.push({ label, shape: describeShape(obj) });
    } catch (_) {}
  }

  function emit(type, payload) {
    try {
      window.postMessage({ source: SRC_MAIN, type, payload }, location.origin);
    } catch (_) {}
  }

  // ==========================================================================
  // 1. TÊN NGƯỜI DÙNG / NHÓM
  // ==========================================================================
  let myUid = '';
  const userNames = new Map(); // uid -> { name, avatar }
  const groupNames = new Map(); // groupId -> { name, avatar }
  const pendingUsers = {};
  const pendingGroups = {};
  let namesTimer = null;
  let myUidDirty = false;

  function isHttpsUrl(u) {
    return typeof u === 'string' && /^https:\/\//i.test(u);
  }

  function scheduleNamesEmit() {
    if (namesTimer) return;
    namesTimer = setTimeout(() => {
      namesTimer = null;
      const users = { ...pendingUsers };
      const groups = { ...pendingGroups };
      for (const k of Object.keys(pendingUsers)) delete pendingUsers[k];
      for (const k of Object.keys(pendingGroups)) delete pendingGroups[k];
      if (!Object.keys(users).length && !Object.keys(groups).length && !myUidDirty) return;
      myUidDirty = false;
      emit('ZL_NAMES', { myUid, users, groups });
    }, 600);
  }

  function setUser(uid, name, avatar) {
    const id = String(uid || '').trim();
    if (!id || id === '0') return;
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanAvatar = isHttpsUrl(avatar) ? avatar : '';
    const prev = userNames.get(id) || { name: '', avatar: '' };
    const next = { name: cleanName || prev.name, avatar: cleanAvatar || prev.avatar };
    if (next.name === prev.name && next.avatar === prev.avatar) return;
    userNames.set(id, next);
    pendingUsers[id] = next;
    scheduleNamesEmit();
  }

  function setGroup(gid, name, avatar) {
    const id = String(gid || '').trim();
    if (!id) return;
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanAvatar = isHttpsUrl(avatar) ? avatar : '';
    const prev = groupNames.get(id) || { name: '', avatar: '' };
    const next = { name: cleanName || prev.name, avatar: cleanAvatar || prev.avatar };
    if (next.name === prev.name && next.avatar === prev.avatar && groupNames.has(id)) return;
    groupNames.set(id, next);
    pendingGroups[id] = next;
    scheduleNamesEmit();
  }

  function inspectNamesNode(node) {
    try {
      if (node.gridInfoMap && typeof node.gridInfoMap === 'object') {
        for (const [gid, info] of Object.entries(node.gridInfoMap)) {
          if (info && typeof info === 'object') setGroup(gid, info.name, info.avt || info.fullAvt);
        }
      }
      if (node.changed_profiles && typeof node.changed_profiles === 'object') {
        for (const [uid, p] of Object.entries(node.changed_profiles)) {
          if (p && typeof p === 'object') setUser(uid, p.displayName || p.zaloName, p.avatar);
        }
      }
      // Dữ liệu đăng nhập: chỉ lấy uid của chính mình, tuyệt đối không giữ lại zpw_enk / khóa phiên
      if (typeof node.zpw_enk === 'string' && node.uid && !myUid) {
        myUid = String(node.uid);
        myUidDirty = true;
        scheduleNamesEmit();
      }
      if (
        node.userId &&
        (typeof node.displayName === 'string' || typeof node.zaloName === 'string') &&
        typeof node.avatar === 'string'
      ) {
        setUser(node.userId, node.displayName || node.zaloName, node.avatar);
      }
      if (
        node.groupId &&
        typeof node.name === 'string' &&
        (node.avt !== undefined || node.fullAvt !== undefined || node.totalMember !== undefined)
      ) {
        setGroup(node.groupId, node.name, node.avt || node.fullAvt);
      }
    } catch (_) {}
  }

  // ==========================================================================
  // 2. CHUẨN HÓA TIN NHẮN ZALO
  // ==========================================================================
  function toIdStr(v) {
    if (v === null || v === undefined) return '';
    const s = String(v).trim();
    return s === '0' ? '' : s;
  }

  function parseMaybeJson(v) {
    if (typeof v !== 'string') return v;
    const t = v.trim();
    if (!(t.startsWith('{') && t.endsWith('}'))) return v;
    try {
      return origJSONParse(t);
    } catch (_) {
      return v;
    }
  }

  function formatBytes(n) {
    if (!n || n < 1024) return `${n || 0} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  function buildStickerUrl(id) {
    return `https://zalo-api.zadn.vn/api/emoticon/sticker/webpc?eid=${encodeURIComponent(id)}&size=130`;
  }

  function extractContent(msgType, rawContent) {
    const type = String(msgType || '');
    const content = parseMaybeJson(rawContent);
    const res = { text: '', attachments: [], kind: 'text' };
    if (content === null || content === undefined) return res;
    if (typeof content !== 'object') {
      res.text = String(content);
      return res;
    }

    let params = parseMaybeJson(content.params);
    if (!params || typeof params !== 'object') params = {};
    const title = typeof content.title === 'string' ? content.title.trim() : '';
    const desc = typeof content.description === 'string' ? content.description.trim() : '';
    const href = isHttpsUrl(content.href) ? content.href : '';
    const thumb = isHttpsUrl(content.thumb) ? content.thumb : '';

    if (/photo|image|doodle|gif/i.test(type)) {
      res.kind = 'image';
      const best = [params.hd, params.rawUrl, content.hdUrl, content.normalUrl, href, thumb].find(isHttpsUrl);
      if (best) res.attachments.push(best);
      res.text = desc || (title && !/\.(jpe?g|png|webp|gif|heic)$/i.test(title) ? title : '');
    } else if (/voice|audio/i.test(type)) {
      res.kind = 'audio';
      const u = [href, params.m4a, params.url].find(isHttpsUrl);
      if (u) res.attachments.push(`${u}#zl=audio`);
    } else if (/video/i.test(type)) {
      res.kind = 'video';
      const u = [href, params.video, params.url].find(isHttpsUrl);
      if (u) res.attachments.push(`${u}#zl=video`);
      res.text = desc;
    } else if (/file/i.test(type)) {
      res.kind = 'file';
      const name = title || (typeof params.fileName === 'string' ? params.fileName : '') || 'Tệp đính kèm';
      const size = Number(params.fileSize) || 0;
      res.text = `📎 ${name}${size ? ` (${formatBytes(size)})` : ''}`;
      if (href) res.attachments.push(`${href}#zl=file&name=${encodeURIComponent(name)}`);
    } else if (/sticker/i.test(type)) {
      res.kind = 'sticker';
      res.text = '[Nhãn dán]';
      if (content.id !== undefined && content.id !== null) res.attachments.push(buildStickerUrl(content.id));
    } else if (/recommended|link/i.test(type)) {
      res.kind = 'link';
      res.text = [title, desc, href].filter(Boolean).join('\n') || `[${type}]`;
    } else if (/location/i.test(type)) {
      res.text = `📍 Vị trí${title ? ': ' + title : ''}`;
    } else {
      res.text =
        (typeof content.msg === 'string' && content.msg) || title || desc || `[${type || 'Tin nhắn'}]`;
      if (href && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(href)) res.attachments.push(href);
    }
    return res;
  }

  function getUndoTarget(raw) {
    const type = String(raw.msgType || '');
    const content = parseMaybeJson(raw.content);
    if (!content || typeof content !== 'object') return null;
    if (type !== 'chat.undo' && !('deleteMsg' in content)) return null;
    const msgId = toIdStr(content.globalMsgId !== undefined ? content.globalMsgId : content.msgId);
    const cliMsgId = toIdStr(content.cliMsgId);
    if (!msgId && !cliMsgId) return null;
    return { msgId, cliMsgId };
  }

  function normalizeMessage(raw, groupHint, via) {
    const msgId = toIdStr(raw.msgId !== undefined ? raw.msgId : raw.globalMsgId);
    const cliMsgId = toIdStr(raw.cliMsgId);
    if (!msgId && !cliMsgId) return null;
    const uidFrom = String(raw.uidFrom === undefined || raw.uidFrom === null ? '' : raw.uidFrom).trim();
    const idTo = String(raw.idTo === undefined || raw.idTo === null ? '' : raw.idTo).trim();
    // Zalo đánh dấu tin do chính tài khoản đang đăng nhập gửi bằng uidFrom = "0"
    const isSelf = uidFrom === '0' || Boolean(myUid && uidFrom === myUid);
    const isGroup = groupHint === true || groupNames.has(idTo);
    const threadId = isGroup ? idTo : isSelf ? idTo : uidFrom;
    const ts = Number(raw.ts) || Date.now();
    return {
      msgId,
      cliMsgId,
      msgType: String(raw.msgType || ''),
      uidFrom: isSelf ? myUid || '0' : uidFrom,
      idTo,
      isSelf,
      isGroup,
      threadId,
      ts,
      dName: typeof raw.dName === 'string' ? raw.dName.trim() : '',
      via
    };
  }

  // ==========================================================================
  // 3. BỘ NHỚ TẠM TRONG TAB + GỬI SANG CONTENT SCRIPT
  // ==========================================================================
  const recentById = new Map(); // msgId hoặc "c:<cliMsgId>" -> tin đã chuẩn hóa
  const seenKeys = new Map();
  const pendingCaptured = [];
  let captureTimer = null;

  function capMap(map, max) {
    if (map.size <= max) return;
    const overflow = map.size - max;
    let i = 0;
    for (const k of map.keys()) {
      if (i++ >= overflow) break;
      map.delete(k);
    }
  }

  function rememberRecent(msg) {
    if (msg.msgId) recentById.set(msg.msgId, msg);
    if (msg.cliMsgId) recentById.set(`c:${msg.cliMsgId}`, msg);
    capMap(recentById, MAX_RECENT * 2);
  }

  function lookupRecent(target) {
    return (
      (target.msgId && recentById.get(target.msgId)) ||
      (target.cliMsgId && recentById.get(`c:${target.cliMsgId}`)) ||
      null
    );
  }

  function flushCaptured() {
    if (captureTimer) {
      clearTimeout(captureTimer);
      captureTimer = null;
    }
    if (!pendingCaptured.length) return;
    const batch = pendingCaptured.splice(0, pendingCaptured.length);
    emit('ZL_MSG_CAPTURED', { msgs: batch });
  }

  function scheduleFlushCaptured() {
    if (captureTimer) return;
    captureTimer = setTimeout(flushCaptured, 150);
  }

  function handleUndo(base, target) {
    diag.undoCount++;
    const original = lookupRecent(target);
    if (original) diag.undoMatchedInMain++;
    // Đẩy hết tin đang chờ sang content trước để content chắc chắn có bản gốc
    flushCaptured();
    emit('ZL_MSG_RECALLED', {
      target,
      original: original || null,
      recallerUid: base.uidFrom,
      recallerIsSelf: base.isSelf,
      threadId: base.threadId,
      isGroup: base.isGroup,
      recallTs: base.ts || Date.now(),
      dName: base.dName
    });
    dlog('UNDO', { via: base.via, hasOriginalInMain: Boolean(original), isGroup: base.isGroup });
  }

  function handleRawMessage(raw, groupHint, via) {
    const type = String(raw.msgType || '');
    diag.msgTypeCounts[type] = (diag.msgTypeCounts[type] || 0) + 1;

    const base = normalizeMessage(raw, groupHint, via);
    if (!base) return;
    if (Date.now() - base.ts > MAX_MSG_AGE_MS) return;

    const dedupeKey = `${base.msgId}|${base.cliMsgId}|${type}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.set(dedupeKey, 1);
    capMap(seenKeys, MAX_RECENT * 3);

    const undo = getUndoTarget(raw);
    if (undo) {
      handleUndo(base, undo);
      return;
    }

    const c = extractContent(type, raw.content);
    if (!c.text && c.attachments.length === 0) return;

    const msg = {
      ...base,
      text: c.text.slice(0, MAX_TEXT_LEN),
      attachments: c.attachments,
      kind: c.kind,
      // Tin đến theo thời gian thực (không phải lịch sử tải lại) → content sẽ lưu đệm ảnh/ghi âm ngay
      live: base.ts >= PAGE_LOAD_TIME - 30000 && Date.now() - base.ts < 120000
    };
    rememberRecent(msg);
    diag.capturedCount++;
    if (!base.isSelf && base.dName && base.uidFrom && !userNames.has(base.uidFrom)) {
      setUser(base.uidFrom, base.dName, '');
    }
    pendingCaptured.push(msg);
    scheduleFlushCaptured();
  }

  // Duyệt một payload bất kỳ để tìm object tin nhắn (có msgType + msgId/cliMsgId)
  function inspectPayload(root, via, initialGroupHint, maxNodes = 20000) {
    const stack = [{ node: root, depth: 0, group: initialGroupHint }];
    let visited = 0;
    while (stack.length) {
      const { node, depth, group } = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (++visited > maxNodes || depth > 10) continue;
      if (node instanceof ArrayBuffer || ArrayBuffer.isView(node)) continue;
      if (typeof Blob !== 'undefined' && node instanceof Blob) continue;

      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          const v = node[i];
          if (v && typeof v === 'object') stack.push({ node: v, depth: depth + 1, group });
        }
        continue;
      }

      if (typeof node.msgType === 'string' && (node.msgId !== undefined || node.cliMsgId !== undefined)) {
        try {
          handleRawMessage(node, group, via);
        } catch (e) {
          pushErr('handleRawMessage', e);
        }
        continue; // không đi sâu vào trích dẫn (quote) để tránh ghi trùng
      }

      inspectNamesNode(node);

      const keys = Object.keys(node);
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i];
        const v = node[key];
        if (!v || typeof v !== 'object') continue;
        let g = group;
        if (/^group/i.test(key)) g = true;
        else if (key === 'msgs' && g === undefined) g = false;
        stack.push({ node: v, depth: depth + 1, group: g });
      }
    }
  }

  // ==========================================================================
  // 4. GIẢI MÃ KHUNG WEBSOCKET CỦA ZALO
  //    Header 4 byte: [version u8][cmd u16 LE][subCmd u8], phần sau là JSON UTF-8.
  //    cmd=1 mang { key } = khóa AES-GCM của phiên; cmd=501 (cá nhân) / 521 (nhóm) mang
  //    { data, encrypt }: 0 = JSON thô, 1 = base64 + nén, 2 = AES-GCM + nén, 3 = AES-GCM không nén.
  // ==========================================================================
  function safeParse(s) {
    try {
      return origJSONParse(s);
    } catch (_) {
      return null;
    }
  }

  function b64ToBytes(s) {
    try {
      const clean = String(s).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
      const pad = clean.length % 4 ? '='.repeat(4 - (clean.length % 4)) : '';
      const bin = atob(clean + pad);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch (_) {
      return null;
    }
  }

  const aesKeyCache = new Map();
  async function getAesKey(b64) {
    if (aesKeyCache.has(b64)) return aesKeyCache.get(b64);
    const raw = b64ToBytes(b64);
    if (!raw) throw new Error('khóa phiên không hợp lệ');
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['decrypt']);
    aesKeyCache.set(b64, key);
    if (aesKeyCache.size > 10) aesKeyCache.delete(aesKeyCache.keys().next().value);
    return key;
  }

  async function inflateBytes(u8) {
    if (typeof DecompressionStream === 'undefined' || !u8 || u8.length < 2) return null;
    let formats;
    if (u8[0] === 0x1f && u8[1] === 0x8b) formats = ['gzip'];
    else if ((u8[0] & 0x0f) === 8 && ((u8[0] << 8) | u8[1]) % 31 === 0) formats = ['deflate', 'deflate-raw'];
    else formats = ['deflate-raw', 'deflate', 'gzip'];
    for (const f of formats) {
      try {
        const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream(f));
        return new Uint8Array(await new Response(stream).arrayBuffer());
      } catch (_) {}
    }
    return null;
  }

  async function decodeEventData(parsed, cipherKey) {
    const raw = parsed.data;
    const enc = Number(parsed.encrypt);
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw !== 'string' || !raw) return null;
    if (enc === 0) return safeParse(raw);

    let bytes;
    if (enc === 1) {
      bytes = b64ToBytes(raw);
    } else {
      let s = raw;
      try {
        s = decodeURIComponent(raw);
      } catch (_) {}
      bytes = b64ToBytes(s);
    }
    if (!bytes) throw new Error('base64 lỗi');

    let plain = bytes;
    if (enc === 2 || enc === 3) {
      if (!cipherKey) throw new Error('chưa có khóa phiên (cmd=1)');
      if (bytes.length < 48) throw new Error('payload quá ngắn');
      const key = await getAesKey(cipherKey);
      plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: bytes.subarray(0, 16), additionalData: bytes.subarray(16, 32), tagLength: 128 },
          key,
          bytes.subarray(32)
        )
      );
    }

    if (enc !== 3) {
      const inflated = await inflateBytes(plain);
      if (inflated) {
        const viaInflate = safeParse(utf8Decoder.decode(inflated));
        if (viaInflate) return viaInflate;
      }
    }
    return safeParse(utf8Decoder.decode(plain));
  }

  async function processFrameObject(parsed, state, cmd, subCmd) {
    if (!parsed || typeof parsed !== 'object') return;
    if (typeof parsed.key === 'string' && !('data' in parsed)) {
      state.cipherKey = parsed.key; // chỉ giữ trong bộ nhớ của tab, không bao giờ ghi log / gửi đi
      diag.cipherKeySeen++;
      return;
    }
    if ('data' in parsed && 'encrypt' in parsed) {
      try {
        const decoded = await decodeEventData(parsed, state.cipherKey);
        if (decoded) {
          diag.decodeOk++;
          addShapeSample(`ws cmd=${cmd}/${subCmd} enc=${parsed.encrypt}`, decoded);
          // 501/551 = tin cá nhân, 521 = tin nhóm (theo zca-js); cmd khác để bộ duyệt tự đoán
          inspectPayload(decoded, 'ws', cmd === 521 ? true : cmd === 501 || cmd === 551 ? false : undefined);
        } else {
          diag.decodeFail++;
        }
      } catch (e) {
        diag.decodeFail++;
        pushErr(`decode cmd=${cmd}/${subCmd} enc=${parsed.encrypt}`, e);
      }
      return;
    }
    inspectPayload(parsed, 'ws', undefined);
  }

  async function processFrameBytes(u8, state) {
    if (!u8 || u8.length < 4) return;
    const version = u8[0];
    const cmd = u8[1] | (u8[2] << 8);
    const subCmd = u8[3];
    const ck = `${version}:${cmd}:${subCmd}`;
    diag.cmdCounts[ck] = (diag.cmdCounts[ck] || 0) + 1;
    if (u8.length === 4) return;
    const parsed = safeParse(utf8Decoder.decode(u8.subarray(4)));
    if (!parsed) return;
    await processFrameObject(parsed, state, cmd, subCmd);
  }

  function attachWebSocket(ws, url) {
    const info = {
      url: String(url).replace(/\?.*$/, '?…'),
      openedAt: new Date().toISOString(),
      frames: 0
    };
    diag.websockets.push(info);
    if (diag.websockets.length > 20) diag.websockets.shift();

    // Xử lý tuần tự để khung chứa khóa phiên (cmd=1) luôn được đọc trước các khung mã hóa
    const state = { cipherKey: '', chain: Promise.resolve() };
    const enqueue = (fn) => {
      state.chain = state.chain.then(fn).catch((e) => pushErr('ws-frame', e));
    };

    ws.addEventListener('message', (ev) => {
      info.frames++;
      const d = ev.data;
      if (typeof d === 'string') {
        enqueue(() => processFrameObject(safeParse(d), state, -1, -1));
      } else if (d instanceof ArrayBuffer) {
        const u8 = new Uint8Array(d);
        enqueue(() => processFrameBytes(u8, state));
      } else if (ArrayBuffer.isView(d)) {
        const u8 = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        enqueue(() => processFrameBytes(u8, state));
      } else if (typeof Blob !== 'undefined' && d instanceof Blob) {
        const bufPromise = d.arrayBuffer();
        enqueue(() => bufPromise.then((b) => processFrameBytes(new Uint8Array(b), state)));
      }
    });
  }

  const OrigWebSocket = window.WebSocket;
  if (typeof OrigWebSocket === 'function') {
    const WrappedWebSocket = function WebSocket(url, protocols) {
      const ws = arguments.length > 1 ? new OrigWebSocket(url, protocols) : new OrigWebSocket(url);
      try {
        attachWebSocket(ws, String(url || ''));
      } catch (e) {
        pushErr('attachWebSocket', e);
      }
      return ws;
    };
    WrappedWebSocket.prototype = OrigWebSocket.prototype;
    Object.setPrototypeOf(WrappedWebSocket, OrigWebSocket);
    window.WebSocket = WrappedWebSocket;
  }

  // ==========================================================================
  // 5. JSON.parse — bắt dữ liệu Zalo đã tự giải mã (lịch sử chat, thông tin nhóm, hồ sơ)
  // ==========================================================================
  const JSON_TRIGGERS = ['"msgType"', '"gridInfoMap"', '"changed_profiles"', '"zpw_enk"'];
  if (ENABLE_JSON_PARSE_HOOK) JSON.parse = function parse(text, reviver) {
    const result = origJSONParse.apply(this, arguments);
    try {
      if (
        typeof text === 'string' &&
        text.length > 30 &&
        text.length < 20000000 &&
        result &&
        typeof result === 'object'
      ) {
        for (const trig of JSON_TRIGGERS) {
          if (text.includes(trig)) {
            diag.jsonParseHits++;
            if (trig === '"msgType"') addShapeSample('json', result);
            inspectPayload(result, 'json', undefined);
            break;
          }
        }
      }
    } catch (e) {
      pushErr('json-hook', e);
    }
    return result;
  };

  // ==========================================================================
  // 6. WORKER — phòng trường hợp Zalo xử lý WebSocket trong Worker rồi chuyển object về trang
  // ==========================================================================
  function wrapWorkerCtor(name) {
    const Orig = window[name];
    if (typeof Orig !== 'function') return;
    const Wrapped = function (url, opts) {
      const w = arguments.length > 1 ? new Orig(url, opts) : new Orig(url);
      try {
        diag.workers.push({
          type: name,
          url: String((url && url.href) || url || '').replace(/\?.*$/, ''),
          at: new Date().toISOString()
        });
        if (diag.workers.length > 20) diag.workers.shift();
        const target = name === 'SharedWorker' ? w.port : w;
        target.addEventListener('message', (ev) => {
          try {
            const d = ev.data;
            if (d && typeof d === 'object') {
              const before = diag.capturedCount + diag.undoCount;
              inspectPayload(d, 'worker', undefined, 5000);
              if (diag.capturedCount + diag.undoCount > before) diag.workerMsgHits++;
            } else if (typeof d === 'string' && d.includes('"msgType"')) {
              const parsed = safeParse(d);
              if (parsed) {
                diag.workerMsgHits++;
                inspectPayload(parsed, 'worker', undefined);
              }
            }
          } catch (_) {}
        });
      } catch (e) {
        pushErr(`wrap-${name}`, e);
      }
      return w;
    };
    Wrapped.prototype = Orig.prototype;
    Object.setPrototypeOf(Wrapped, Orig);
    window[name] = Wrapped;
  }
  wrapWorkerCtor('Worker');
  wrapWorkerCtor('SharedWorker');

  // ==========================================================================
  // 7. REACT FIBER — tìm msgId cho dòng "Tin nhắn đã được thu hồi" mà content script đánh dấu
  // ==========================================================================
  function pickIds(o) {
    const rawMsgId = toIdStr(o.msgId !== undefined ? o.msgId : o.globalMsgId);
    const rawCli = toIdStr(o.cliMsgId);
    const msgId = /^\d{6,}$/.test(rawMsgId) ? rawMsgId : '';
    const cliMsgId = /^\d{6,}$/.test(rawCli) ? rawCli : '';
    return msgId || cliMsgId ? { msgId, cliMsgId } : null;
  }

  function findIdsInProps(props, depth, seen) {
    if (!props || typeof props !== 'object' || depth > 3 || seen.has(props)) return null;
    seen.add(props);
    const direct = pickIds(props);
    if (direct) return direct;
    for (const k of ['msg', 'message', 'data', 'item', 'msgInfo', 'messageInfo', 'chat']) {
      const v = props[k];
      if (v && typeof v === 'object') {
        const r = findIdsInProps(v, depth + 1, seen);
        if (r) return r;
      }
    }
    return null;
  }

  function resolveFiberIdsForElement(el) {
    let cur = el;
    for (let up = 0; cur && up < 8; up++, cur = cur.parentElement) {
      const keys = Object.keys(cur);
      const propsKey = keys.find((k) => k.startsWith('__reactProps$'));
      if (propsKey) {
        const r = findIdsInProps(cur[propsKey], 0, new WeakSet());
        if (r) return r;
      }
      const fiberKey = keys.find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
      if (fiberKey) {
        let f = cur[fiberKey];
        for (let i = 0; f && i < 15; i++, f = f.return) {
          const r = findIdsInProps(f.memoizedProps, 0, new WeakSet());
          if (r) return r;
        }
        return null;
      }
    }
    return null;
  }

  // ==========================================================================
  // 8. NHẬN YÊU CẦU TỪ CONTENT SCRIPT
  // ==========================================================================
  window.addEventListener('message', (ev) => {
    if (ev.source !== window || !ev.data || ev.data.source !== SRC_CONTENT) return;
    const { type } = ev.data;

    if (type === 'ZL_REQ_FIBER_IDS') {
      diag.fiberRequests++;
      const els = document.querySelectorAll('[data-zl-notice-req="1"]');
      let found = 0;
      els.forEach((el) => {
        el.setAttribute('data-zl-notice-req', '2');
        try {
          const r = resolveFiberIdsForElement(el);
          if (r) {
            if (r.msgId) el.setAttribute('data-zl-mid', r.msgId);
            if (r.cliMsgId) el.setAttribute('data-zl-cmid', r.cliMsgId);
            found++;
          }
        } catch (_) {}
      });
      diag.fiberFound += found;
      emit('ZL_FIBER_IDS_DONE', { count: els.length, found });
    } else if (type === 'ZL_REQ_DEBUG') {
      emit('ZL_DEBUG_DUMP', {
        diag,
        logs: logBuf,
        myUidKnown: Boolean(myUid),
        userNamesCount: userNames.size,
        groupNamesCount: groupNames.size,
        recentInMain: recentById.size,
        hasDecompressionStream: typeof DecompressionStream !== 'undefined',
        hasSubtleCrypto: Boolean(window.crypto && crypto.subtle)
      });
    } else if (type === 'ZL_REQ_FLUSH') {
      flushCaptured();
    }
  });

  dlog('INIT', { path: location.pathname });
})();
