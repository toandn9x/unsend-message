const STORAGE_KEY_UNREAD_COUNT = 'fb_unread_unsent_count_v2';
// Khóa cũ của tính năng kiểm tra cập nhật (đã bỏ) — xóa để không còn sót chữ NEW trên icon
const LEGACY_UPDATE_INFO_KEY = 'fb_unsend_update_info_v1';

function refreshBadgeFromStorage() {
  chrome.storage.local.get([STORAGE_KEY_UNREAD_COUNT], (res) => {
    const unreadNum = Number(res[STORAGE_KEY_UNREAD_COUNT]) || 0;
    if (unreadNum > 0) {
      chrome.action.setBadgeText({ text: unreadNum > 99 ? '99+' : String(unreadNum) });
      chrome.action.setBadgeBackgroundColor({ color: '#ff4d4f' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  });
}

// ── Zalo: tải ảnh / ghi âm từ CDN Zalo (bỏ qua CORS nhờ host_permissions), nén ảnh WebP, trả về data URL ──
// Chỉ chấp nhận https tới *.zdn.vn / *.zadn.vn để service worker không thành proxy tải URL tùy ý.
const ZALO_MEDIA_HOST_RE = /^https:\/\/([a-z0-9-]+\.)*(zdn\.vn|zadn\.vn)(:\d+)?\//i;
const ZALO_MEDIA_LIMITS = { image: 15 * 1024 * 1024, audio: 4 * 1024 * 1024 };
const ZALO_IMAGE_MAX_DIM = 1280;

async function blobToDataUrl(blob, mimeType) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

function guessAudioMime(blobType, url) {
  if (/^audio\//i.test(blobType || '')) return blobType;
  if (/\.aac(\?|$)/i.test(url)) return 'audio/aac';
  if (/\.mp3(\?|$)/i.test(url)) return 'audio/mpeg';
  return 'audio/mp4';
}

async function fetchZaloMediaAsDataUrl(rawUrl, kind) {
  const url = String(rawUrl || '').split('#')[0];
  if (!ZALO_MEDIA_HOST_RE.test(url)) return { ok: false, error: 'host-not-allowed' };
  const mediaKind = kind === 'audio' ? 'audio' : 'image';

  const resp = await fetch(url, { credentials: 'omit', cache: 'force-cache' });
  if (!resp.ok) return { ok: false, error: `http-${resp.status}` };
  const blob = await resp.blob();
  if (!blob.size || blob.size > ZALO_MEDIA_LIMITS[mediaKind]) return { ok: false, error: 'size' };

  if (mediaKind === 'audio') {
    return { ok: true, dataUrl: await blobToDataUrl(blob, guessAudioMime(blob.type, url)) };
  }

  if (!/gif/i.test(blob.type) && typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      let w = bmp.width;
      let h = bmp.height;
      if (w > ZALO_IMAGE_MAX_DIM || h > ZALO_IMAGE_MAX_DIM) {
        const ratio = Math.min(ZALO_IMAGE_MAX_DIM / w, ZALO_IMAGE_MAX_DIM / h);
        w = Math.max(1, Math.round(w * ratio));
        h = Math.max(1, Math.round(h * ratio));
      }
      const canvas = new OffscreenCanvas(w, h);
      canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
      if (typeof bmp.close === 'function') bmp.close();
      const webp = await canvas.convertToBlob({ type: 'image/webp', quality: 0.82 });
      return { ok: true, dataUrl: await blobToDataUrl(webp, 'image/webp') };
    } catch (_) {}
  }
  const imageMime = /^image\//i.test(blob.type || '') ? blob.type : 'image/jpeg';
  return { ok: true, dataUrl: await blobToDataUrl(blob, imageMime) };
}

chrome.storage.local.remove(LEGACY_UPDATE_INFO_KEY, () => refreshBadgeFromStorage());

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && changes[STORAGE_KEY_UNREAD_COUNT]) {
    refreshBadgeFromStorage();
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;

  if (message.type === 'INCREMENT_UNREAD_BADGE') {
    chrome.storage.local.get([STORAGE_KEY_UNREAD_COUNT], (res) => {
      const nextCount = (Number(res[STORAGE_KEY_UNREAD_COUNT]) || 0) + 1;
      chrome.storage.local.set({ [STORAGE_KEY_UNREAD_COUNT]: nextCount }, () => {
        refreshBadgeFromStorage();
        sendResponse({ ok: true, count: nextCount });
      });
    });
    return true;
  }

  if (message.type === 'CLEAR_UNREAD_BADGE') {
    chrome.storage.local.set({ [STORAGE_KEY_UNREAD_COUNT]: 0 }, () => {
      refreshBadgeFromStorage();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'ZL_FETCH_MEDIA') {
    fetchZaloMediaAsDataUrl(message.url, message.kind)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err).slice(0, 120) }));
    return true;
  }
});
