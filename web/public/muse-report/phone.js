const key = location.hash.slice(1);
const box = document.querySelector('textarea'),
  preview = document.querySelector('#preview'),
  send = document.querySelector('button'),
  statusLine = document.querySelector('[role=status]');
const valid = /^[0-9a-f]{64}$/.test(key);
if (!valid) statusLine.textContent = '请使用 Tynk 生成的专属手机链接。';
const add = (tag, text) => {
  const el = document.createElement(tag);
  el.textContent = text;
  preview.append(el);
  return el;
};
const percent = (p) => {
  if (p == null) return;
  add('div', '已使用 ' + p + '%');
  const bar = add('progress', '');
  bar.max = 100;
  bar.value = p;
};
box.oninput = () => {
  const q = museReadNumbers(box.value);
  if (valid) statusLine.textContent = '';
  preview.replaceChildren();
  send.disabled = !q || !valid;
  if (!q) {
    add('div', '未识别到额度，请核对粘贴内容。');
    return;
  }
  if (q.weeklyUsedPercent != null) {
    add('b', q.freePlan ? '免费版 · 周限额' : '周限额');
    if (q.weeklyResetLabel) add('div', '重置时间 ' + q.weeklyResetLabel);
    percent(q.weeklyUsedPercent);
  }
  if (q.extraUsedPercent != null || q.remainingTokens != null) {
    if (q.weeklyUsedPercent != null) add('hr', '');
    add('b', '额外的使用额度');
    if (q.remainingTokens != null)
      add(
        'div',
        '剩余 ' +
          (q.approximate ? '约 ' : '') +
          (q.remainingTokens >= 1e8
            ? q.remainingTokens / 1e8 + ' 亿'
            : q.remainingTokens.toLocaleString('en-US')) +
          ' 个词元',
      );
    if (q.neverExpires) add('div', '从不过期');
    percent(q.extraUsedPercent);
  }
};
send.onclick = async () => {
  const balance = museReadNumbers(box.value);
  if (!balance || !valid) return;
  send.disabled = true;
  box.disabled = true;
  try {
    const res = await fetch('/api/usage/muse/report', {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ sentAt: Date.now(), manualSnapshot: true, status: 'ok', balance }),
    });
    if (!res.ok) throw Error();
    box.value = '';
    statusLine.textContent = '已上报。下次请粘贴最新读数。';
  } catch {
    send.disabled = false;
    statusLine.textContent = '上报失败，请检查链接、读数和网络。';
  } finally {
    box.disabled = false;
  }
};
