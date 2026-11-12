const server = document.getElementById('server');
const token = document.getElementById('token');
const store = document.getElementById('store');
chrome.storage.sync.get(['server', 'token', 'store'], (saved) => {
  server.value = saved.server || '';
  token.value = saved.token || '';
  store.value = saved.store || '';
});
document.getElementById('save').addEventListener('click', () => {
  chrome.storage.sync.set({ server: server.value.trim(), token: token.value.trim(), store: store.value.trim() }, () => {
    document.getElementById('status').textContent = 'Saved.';
  });
});
