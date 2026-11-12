/**
 * AI sparkle icon — ✨ emoji styled black (light UI) or white (dark UI).
 */
(function (global) {
  'use strict';

  /**
   * @param {number} size - font-size in px
   * @param {string} [className]
   * @param {'dark'|'light'} [tone] - dark = black on white; light = white on purple pill
   */
  function singleHtml(size, className, tone) {
    const t = tone === 'light' ? 'is-light' : 'is-dark';
    const parts = ['agent-sparkle-emoji', t];
    if (className) parts.push(className);
    return (
      `<span class="${parts.join(' ')}" style="font-size:${size}px" aria-hidden="true">✨</span>`
    );
  }

  global.ExtensionSparkles = { singleHtml };
})(typeof window !== 'undefined' ? window : global);
