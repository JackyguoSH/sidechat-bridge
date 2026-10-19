const $ = id => document.getElementById(id);
$('version').textContent = chrome.runtime.getManifest().name + ' ' + chrome.runtime.getManifest().version + ' · 已开启页面自动连接';
async function request(message) {
  const result = await chrome.runtime.sendMessage(message);
  if (!result?.ok) throw new Error(result?.error || '设置连接失败。');
  return result;
}
request({ type: 'INFO' }).then(({ config, tabs }) => {
  tabs.forEach(tab => $('receiver').add(new Option(`${tab.title || 'ChatGPT'} · #${tab.id}`, String(tab.id))));
  $('receiver').value = config.receiverId || '';
  $('scope').value = config.limit;
  $('auto').checked = config.autoCopy;
}).catch(error => { $('status').textContent = error.message; });
$('save').addEventListener('click', async () => {
  try {
    await request({ type: 'PREFS', autoCopy: $('auto').checked, limit: Number($('scope').value), receiverId: $('receiver').value ? Number($('receiver').value) : null });
    $('status').textContent = '已保存。左侧选中文字复制，右侧检查后发送。';
  } catch (error) { $('status').textContent = error.message; }
});
