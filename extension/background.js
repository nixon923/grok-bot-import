chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'count') {
    chrome.action.setBadgeBackgroundColor({ color: '#5ce1ff' });
    chrome.action.setBadgeText({ text: message.count ? String(message.count) : '' });
  }
});
