// Active-tab, isolated-world reader. The operator must explicitly pick and confirm the counters.
(() => {
  globalThis.tynkStopMuse?.();
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;bottom:18px;right:18px;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>
    section{width:304px;background:white;color:#213144;padding:18px;border-radius:14px;box-shadow:0 6px 32px #14355336;border:1px solid #d3dde8;font:13px/1.6 system-ui}
    b{font-size:15px}p{margin:6px 0;color:#506174}button{background:#edf3fb;color:#234c88;cursor:pointer;border:0;border-radius:6px;font:inherit;padding:5px 10px;margin:3px 0}
    button:disabled{opacity:.45}#send{background:#1e59a8;color:white;margin-right:10px}output{margin-left:10px;font-variant-numeric:tabular-nums}
  </style><section><b>Tynk · Muse 额度上报</b><p>点下方字段，再点用量页中对应的数字。看不到的字段留空。开始后每 2 分钟读取一次，刷新页面后需重新选取。</p>
  <div><button data-field="card">识别额度卡片</button><output>未选</output></div>
  <div><button data-field="remainingTokens">剩余</button><output>未选</output></div>
  <div><button data-field="totalTokens">总额</button><output>未选</output></div>
  <div><button data-field="usedTokens">已用</button><output>未选</output></div>
  <p id="status">核对数字后开始，仅发送选中的 Token 数和时间。</p>
  <button id="send" disabled>开始上报</button><button id="stop">关闭并停止</button></section>`;
  document.documentElement.append(host);
  const status = root.getElementById('status'),
    send = root.getElementById('send');
  let selecting = null,
    timer,
    busy = false;
  const chosen = new Map();
  function stop() {
    clearInterval(timer);
    document.removeEventListener('click', pick, true);
    host.remove();
  }
  globalThis.tynkStopMuse = stop;
  root.getElementById('stop').onclick = stop;
  function value(el) {
    if (!el.isConnected || !el.getClientRects().length) return;
    const text = el.innerText.trim();
    if (text.length > 100) return;
    const m = text.match(
      /^(?:剩余|可用|已用|总额|余额|remaining|used|total)?\s*[:：]?\s*(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?\s*([万亿KMB])?\s*(?:tokens?)?\s*(?:left|remaining|可用|剩余)?$/i,
    );
    if (!m) return;
    const unit = m[3]?.toUpperCase();
    const n =
      Number(m[1].replaceAll(',', '') + (m[2] || '')) * ({ 万: 1e4, 亿: 1e8, K: 1e3, M: 1e6, B: 1e9 }[unit] ?? 1);
    if (!Number.isSafeInteger(Math.round(n)) || Math.abs(n - Math.round(n)) > 0.0001) return;
    return { n: Math.round(n), approximate: !!unit };
  }
  function render() {
    const balance = {};
    for (const [field, { el, button }] of chosen) {
      if (field === 'card') {
        if (!el.isConnected || !el.getClientRects().length) return;
        const q = museReadNumbers(el.innerText);
        if (!q) return;
        button.nextElementSibling.textContent = [
          q.weeklyUsedPercent == null ? '' : '周已用 ' + q.weeklyUsedPercent + '%',
          q.weeklyResetLabel,
          q.extraUsedPercent == null ? '' : '额外已用 ' + q.extraUsedPercent + '%',
          q.remainingTokens == null ? '' : '剩余 ' + q.remainingTokens.toLocaleString('en-US'),
          q.neverExpires ? '从不过期' : '',
        ]
          .filter(Boolean)
          .join(' · ');
        return q;
      }
      const v = value(el);
      button.nextElementSibling.textContent = v
        ? (v.approximate ? '约 ' : '') + v.n.toLocaleString('en-US')
        : '失效，请重选';
      if (!v) return;
      balance[field] = v.n;
      if (v.approximate) balance.approximate = true;
    }
    const { totalTokens: t, remainingTokens: r, usedTokens: u } = balance;
    if (r == null && u == null) return;
    if (t != null && (r > t || u > t || (u != null && r != null && u + r !== t))) return;
    return balance;
  }
  for (const btn of root.querySelectorAll('[data-field]'))
    btn.onclick = () => {
      if (btn.dataset.field === 'card' || chosen.has('card')) {
        chosen.clear();
        for (const out of root.querySelectorAll('output')) out.textContent = '未选';
      }
      selecting = btn;
      chosen.delete(btn.dataset.field);
      btn.nextElementSibling.textContent = '未选';
      status.textContent = '请点击网页中单独显示的「' + btn.textContent + '」数字。可重新点击字段切换。';
      send.disabled = true;
    };
  root.addEventListener('click', (e) => e.stopPropagation());
  function pick(e) {
    if (!selecting || e.target === host || !e.isTrusted) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    let el = e.target;
    if (selecting.dataset.field === 'card') {
      let candidate;
      while (el && el !== document.body && el !== document.documentElement && el.innerText?.length <= 500) {
        const q = museReadNumbers(el.innerText);
        if (q) candidate = el;
        if (q?.weeklyUsedPercent != null && q?.remainingTokens != null) break;
        el = el.parentElement;
      }
      if (!candidate) {
        status.textContent = '未识别额度卡片，请分别选数字。';
        return;
      }
      chosen.set('card', { el: candidate, button: selecting });
      selecting = null;
      send.disabled = !render();
      status.textContent = '请核对额度和单位，切换账号前请先停止。';
      return;
    }
    if (!(el instanceof HTMLElement) || !value(el) || [...chosen.values()].some((v) => v.el === el)) {
      status.textContent = '请选一个独立的 Token 数字，不能选百分比或重复字段。';
      return;
    }
    chosen.set(selecting.dataset.field, { el, button: selecting });
    selecting = null;
    send.disabled = !render();
    status.textContent = send.disabled
      ? '请补充剩余或已用量，并核对数字。'
      : '核对数字后点开始，切换账号前请先停止。';
  }
  document.addEventListener('click', pick, true);
  async function report() {
    if (busy) return;
    const balance = render();
    if (!balance || !host.isConnected) {
      clearInterval(timer);
      status.textContent = '读数失效，已停止。请重新点击扩展图标。';
      return;
    }
    busy = true;
    const code = await chrome.runtime.sendMessage({ kind: 'muse-balance', balance }).catch(() => 0);
    busy = false;
    status.textContent =
      code === 200
        ? '已上报 · ' + new Date().toLocaleTimeString()
        : code === 403
          ? '绑定已失效，已停止。'
          : '未能上报，2 分钟后重试。';
    if (code === 403) clearInterval(timer);
  }
  send.onclick = () => {
    if (!render() || timer) return;
    for (const btn of root.querySelectorAll('[data-field],#send')) btn.disabled = true;
    timer = setInterval(report, 120000);
    void report();
  };
})();
