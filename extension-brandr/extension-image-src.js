/**
 * Direct alicdn image URLs for extension UI (no server proxy).
 */
(function (global) {
  'use strict';

  function extensionImageSrc(url) {
    const u = String(url || '').trim();
    if (!u) return '';
    if (u.startsWith('//')) return `https:${u}`;
    return u;
  }

  function setExtensionImageSrc(img, url) {
    if (!img) return;
    img.src = extensionImageSrc(url);
  }

  global.ExtensionImageSrc = {
    extensionImageSrc,
    setExtensionImageSrc
  };
})(typeof window !== 'undefined' ? window : global);
