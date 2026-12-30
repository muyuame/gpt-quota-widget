(() => {
  'use strict';
  const series = [['five', '5 小时'], ['week', '每周']];
  const day = 86400000, interval = 600000;
  const left = 36, width = 308;
  const y = value => 128 - value * 1.18;
  const pad = n => String(n).padStart(2, '0');
  const date = d => pad(d.getMonth() + 1) + '/' + pad(d.getDate());
  const time = d => pad(d.getHours()) + ':' + pad(d.getMinutes());
  const percent = value => Number.isFinite(value) ? Number(value.toFixed(2)) + '%' : '—';

  // A reset changes the comparison baseline for only the affected window.
  function change(previous, point, key) {
    if (!Number.isFinite(point[key])) return '暂无读数';
    if (!previous) return '首次记录';
    const before = previous[key + 'Reset'], after = point[key + 'Reset'];
    if (Number.isFinite(before) && (before <= point.at ||
        (Number.isFinite(after) && Math.abs(after - before) > 60000))) return '已重置';
    if (!Number.isFinite(previous[key]) ||
        Math.floor(point.at / interval) - Math.floor(previous.at / interval) > 1) return '记录中断';
    return Math.round((point[key] - previous[key]) * 100) / 100;
  }

  function drawPath(points, key, x) {
    const path = [];
    points.forEach((point, index) => {
      if (!Number.isFinite(point[key])) return;
      const join = typeof change(points[index - 1], point, key) === 'number';
      // A zero-length stroke with round caps makes isolated samples visible.
      path.push((join ? 'L' : 'M') + x(point.at).toFixed(2) + ',' + y(point[key]).toFixed(2) + (join ? '' : 'l0,0'));
    });
    return path.join('');
  }

  function create(root) {
    let days = 1, all = [], points = [], generation = 0, start = 0, index = -1, message = '';
    const x = at => left + (at - start) * width / (days * day);
    function el(parent, tag, cls, text = '') {
      const node = document.createElement(tag);
      node.className = 'whale-history-' + cls;
      node.textContent = text;
      parent.append(node);
      return node;
    }
    function svg(parent, tag, attrs) {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      parent.append(node);
      return node;
    }
    const toolbar = el(root, 'div', 'toolbar');
    el(toolbar, 'strong', 'title', '剩余额度');
    const range = el(toolbar, 'div', 'range');
    range.setAttribute('role', 'group');
    range.setAttribute('aria-label', '查看时段');
    for (const [n, label] of [[1, '24 小时'], [7, '7 天'], [30, '30 天']]) {
      const button = el(range, 'button', 'option', label);
      button.dataset.days = n;
      button.onclick = () => { days = n; render(); };
    }
    const body = el(root, 'div', 'body');
    const stats = el(body, 'div', 'stats');
    const fields = series.map(([key, label]) => {
      const column = el(stats, 'div', key);
      el(column, 'div', 'label', label);
      return { key, value: el(column, 'strong', 'value'), delta: el(column, 'span', 'delta') };
    });
    const chart = svg(body, 'svg', { class: 'whale-history-chart', viewBox: '0 0 352 156',
      tabindex: 0, role: 'slider', 'aria-label': '剩余额度，左右方向键逐条查看', 'aria-valuemin': 0 });
    const stamp = el(body, 'div', 'stamp');
    const note = el(root, 'div', 'note');
    note.setAttribute('role', 'status');

    function select(i) {
      if (i === index || !points[i]) return;
      index = i;
      const point = points[i], when = new Date(point.at), cx = x(point.at);
      const marker = chart.querySelector('g');
      marker.replaceChildren();
      svg(marker, 'line', { x1: cx, x2: cx, y1: 6, y2: 128, stroke: '#9aa9bf', 'stroke-dasharray': '3 3' });
      for (const { key, value, delta } of fields) {
        const diff = change(points[i - 1], point, key);
        value.textContent = percent(point[key]);
        delta.textContent = typeof diff !== 'number' ? diff : diff === 0 ? '持平' :
          (diff < 0 ? '−' : '+') + Math.abs(diff) + ' 个百分点';
        if (Number.isFinite(point[key])) svg(marker, 'circle', { cx, cy: y(point[key]), r: 4, 'data-series': key });
      }
      stamp.textContent = (i === points.length - 1 ? '最近记录  ' : '选中记录  ') +
        date(when) + ' ' + time(when) + '  ·  共 ' + points.length.toLocaleString() + ' 条';
      chart.setAttribute('aria-valuenow', i);
      chart.setAttribute('aria-valuetext', stamp.textContent + '，5 小时 ' + percent(point.five) + '，每周 ' + percent(point.week));
    }

    function render(selectedAt) {
      for (const button of range.children) button.setAttribute('aria-pressed', String(+button.dataset.days === days));
      start = Date.now() - days * day;
      points = all.filter(point => point.at >= start);
      chart.replaceChildren();
      index = -1;
      body.hidden = !points.length;
      if (!points.length) {
        stamp.textContent = '';
        chart.removeAttribute('aria-valuetext');
        for (const { value, delta } of fields) value.textContent = delta.textContent = '';
        note.textContent = message || (all.length ? '这个时段内没有记录，可切换到更长的时段。' :
          '等待首次额度读数。挂件运行时每 10 分钟记录一次，保留最近 30 天。');
        return;
      }
      for (const tick of [0, 25, 50, 75, 100]) {
        svg(chart, 'line', { x1: left, x2: left + width, y1: y(tick), y2: y(tick), stroke: '#e6eaf2' });
        svg(chart, 'text', { x: left - 7, y: y(tick) + 4, 'text-anchor': 'end' }).textContent = tick + '%';
      }
      for (let i = 0; i <= 4; i++) {
        const d = new Date(start + days * day * i / 4);
        svg(chart, 'text', { x: left + width * i / 4, y: 148, 'text-anchor': i === 4 ? 'end' : i ? 'middle' : 'start' })
          .textContent = i === 4 ? '现在' : days === 1 ? time(d) : date(d);
      }
      for (const [key] of series) svg(chart, 'path', { 'data-series': key, d: drawPath(points, key, x) });
      svg(chart, 'g', {});
      chart.setAttribute('aria-valuemax', points.length - 1);
      const selected = points.findIndex(point => point.at === selectedAt);
      select(selected >= 0 ? selected : points.length - 1);
      const hint = points.length === 1 ? '当前时段仅有一条记录，下一次采样后可对比变化。' :
        '悬停查看与上次记录的变化。重置或缺测处断开。';
      note.textContent = message || hint + '\n每 10 分钟记录一次，保存在本机，最多保留 30 天。';
    }

    chart.onpointermove = event => {
      if (!points.length) return;
      const rect = chart.getBoundingClientRect();
      const target = start + ((event.clientX - rect.left) * 352 / rect.width - left) / width * days * day;
      let lo = 0, hi = points.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (points[mid].at < target) lo = mid + 1; else hi = mid;
      }
      select(lo > 0 && target - points[lo - 1].at < points[lo].at - target ? lo - 1 : lo);
    };
    chart.onpointerleave = () => select(points.length - 1);
    chart.onkeydown = event => {
      const keys = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: points.length - 1 };
      if (!Object.hasOwn(keys, event.key)) return;
      event.preventDefault();
      select(keys[event.key]);
    };
    function clear() {
      generation++;
      all = [];
      message = '正在读取额度记录…';
      render();
    }
    async function refresh() {
      const current = ++generation;
      try {
        const response = await fetch('/api/quota-history', { cache: 'no-store' });
        if (!response.ok) throw Error();
        const data = await response.json();
        if (generation !== current) return;
        all = data.points;
        message = data.message || '';
      } catch {
        if (generation !== current) return;
        all = [];
        message = '暂时无法读取额度记录，请稍后再试。';
      }
      render(index < points.length - 1 ? points[index]?.at : null);
    }
    clear();
    return { refresh, clear };
  }

  if (typeof module !== 'undefined') module.exports = { change, drawPath };
  if (typeof window !== 'undefined') window.WhaleQuotaHistory = { create };
})();
