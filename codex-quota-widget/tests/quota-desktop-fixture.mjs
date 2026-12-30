import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { makeFixture as baseFixture } from './desktop-fixture.mjs';
import { assertHeadUnobstructed } from './head-hit-regression.mjs';
const pause = ms => new Promise(r => setTimeout(r, ms));
const quotaFixture = { delay: 0, usedPercent: 12, fail: false };
let lastQuota = null;
export async function makeFixture(dataDir) {
  const options = await baseFixture(dataDir);
  fs.writeFileSync(path.join(dataDir, 'display-mode.json'), JSON.stringify({ mode: 'subscription' }));
  fs.writeFileSync(path.join(dataDir, 'ui-state.json'), JSON.stringify({ 'dshw-account-view': 'subscription' }));
  options.quotaService = {
    peek() { return lastQuota; },
    async get() {
      const { delay, usedPercent, fail } = quotaFixture;
      if (delay) await pause(delay);
      if (fail) throw Error('simulated offline');
      return lastQuota = { available: true, source: 'fixture', observedAt: Date.now(), windows: [
      { id: 'codex:primary', limitId: 'codex', usedPercent, windowDurationMins: 300, resetsAt: Date.now() + 3600000 },
      { id: 'codex:secondary', limitId: 'codex', usedPercent: 2, windowDurationMins: 10080, resetsAt: Date.now() + 86400000 },
    ] }; }, close() {},
  };
  return options;
}

function mockHistory() {
  const step = 600000, latest = Date.now() - 60000, points = [];
  const usage = [0, 2, 4, 10, 11, 18, 19, 25, 26, 29];
  for (let age = 30 * 144 - 1; age >= 0; age--) {
    if (age >= 68 && age <= 76) continue; // 90 minutes offline, between resets.
    // End 21 ten-minute samples into a five-hour window and 683 into a week.
    const at = latest - age * step, slot = 144 * 30 + 21 - age;
    const five = slot % 30, week = (4 * 1008 + 683 - age) % 1008;
    const pace = 1.1 + (Math.floor(slot / 30) % 4) * 0.5;
    points.push({ at, five: 100 - Math.round(usage[Math.floor(five / 3)] * pace), week: 100 - Math.floor(week / 12),
      fiveReset: at + (30 - five) * step, weekReset: at + (1008 - week) * step });
  }
  window.__quotaFetch = window.fetch;
  window.__quotaPoints = points;
  window.fetch = (url, options) => url === '/api/quota-history' && (!options?.method || options.method === 'GET')
    ? Promise.resolve(Response.json({ ok: true, points: window.__quotaPoints })) : window.__quotaFetch(url, options);
}

async function verifyHistory({ ev, wait, window, output }) {
  const stamp = "document.querySelector('.whale-history-stamp').textContent";
  const chart = "document.querySelector('svg.whale-history-chart')";
  const before = await ev("({open:!!document.querySelector('.dshwv-menu-open'),page:WhaleDashboard.page})");
  await ev(`(${mockHistory})()`);
  try {
    if (!before.open) await ev("document.querySelector('.dshwv-menu-btn').click()");
    await wait("document.querySelector('.dshwv-menu-open [data-page=history]')?.checkVisibility({opacityProperty:true})", 'history tab');
    await ev("document.querySelector('[data-page=history]').click()");
    await wait("document.querySelector('#whale-page-history svg.whale-history-chart')?.checkVisibility()", 'quota history chart');
    for (const days of [7, 30, 1]) {
      const button = `document.querySelector('#whale-page-history [data-days="${days}"]')`;
      await ev(`${button}.click()`);
      await wait(`${button}.ariaPressed === 'true' && ${stamp}.replaceAll(',', '').includes('${days * 144 - 9}')`, days + ' day sample count');
    }
    const stats = await ev("document.querySelector('.whale-history-stats').textContent");
    assert.match(stats, /72(?:\.0+)?%/);
    assert.match(stats, /44(?:\.0+)?%/);
    const line = await ev(`${chart}.querySelector('path[data-series=five]').getAttribute('d')`);
    assert.ok(line.split('M').length > 2, 'five-hour path breaks across missing samples');
    const latest = await ev(stamp);
    const arrow = key => ev(`${chart}.dispatchEvent(new KeyboardEvent('keydown',{key:'${key}',bubbles:true}))`);
    await arrow('ArrowLeft');
    assert.notEqual(await ev(stamp), latest, 'left selects the previous sample');
    await arrow('ArrowRight');
    assert.equal(await ev(stamp), latest, 'right returns to the last sample');
    await ev(`(() => { const chart = ${chart}, r = chart.getBoundingClientRect();
      chart.dispatchEvent(new PointerEvent('pointermove', { clientX: r.x + r.width / 3 })); })()`);
    assert.notEqual(await ev(stamp), latest, 'hover selects an earlier sample');
    await ev(`${chart}.dispatchEvent(new PointerEvent('pointerleave'))`);
    assert.equal(await ev(stamp), latest);
    await wait("getComputedStyle(document.querySelector('.dshwv-menu-open')).opacity === '1'", 'menu transition');
    const rect = await ev(`(() => {
      const {x,y,width,height} = document.querySelector('.dshwv-menu-open').getBoundingClientRect();
      return {x:Math.round(x),y:Math.round(y),width:Math.round(width),height:Math.round(height)};
    })()`);
    window.webContents.invalidate();
    await pause(100);
    fs.writeFileSync(path.join(output, 'quota-history-preview.png'), (await window.webContents.capturePage(rect)).toPNG());
    assert.equal(await ev(`(() => {
      const m = document.querySelector('.dshwv-menu-open'), scroll = m.querySelector('.whale-dashboard-scroll');
      const r = m.getBoundingClientRect();
      return scroll.scrollHeight <= scroll.clientHeight && m.contains(document.elementFromPoint(r.right-55, r.bottom-40));
    })()`), true, 'the menu fits and the bubble cannot cover its footer');
    assert.equal(await ev(`(() => {
      const m = document.querySelector('.dshwv-menu-open'), scroll = m.querySelector('.whale-dashboard-scroll');
      m.style.setProperty('width', '328px', 'important');
      m.style.setProperty('height', '300px', 'important');
      const fits = scroll.scrollWidth <= scroll.clientWidth && scroll.clientHeight > 0 &&
        getComputedStyle(scroll).overflowY === 'auto';
      m.style.removeProperty('width'); m.style.removeProperty('height');
      return fits;
    })()`), true, 'a compact menu can scroll vertically without horizontal clipping');
    await ev(`window.__quotaPoints=[{...window.__quotaPoints.at(-1), five:null, fiveReset:null}]; WhaleDashboard.select('history')`);
    await wait("document.querySelector('.whale-history-note').textContent.includes('仅有一条')", 'first observation');
    assert.equal(await ev("document.querySelector('.whale-history-five .whale-history-value').textContent"), '—');
    assert.match(await ev("document.querySelector('.whale-history-week').textContent"), /44%首次记录/);
    assert.equal(await ev(`${chart}.querySelector('path[data-series=five]').getAttribute('d')`), '');
    assert.equal(await ev(`${chart}.querySelectorAll('circle[data-series=week]').length`), 1);
    window.webContents.invalidate();
    await pause(100);
    fs.writeFileSync(path.join(output, 'quota-history-first.png'), (await window.webContents.capturePage(rect)).toPNG());
    await ev(`window.__quotaPoints=[]; WhaleDashboard.select('history')`);
    await wait("document.querySelector('.whale-history-note').textContent.includes('等待首次')", 'empty history');
    assert.equal(await ev(`${chart}.checkVisibility()`), false);
  } finally {
    await ev(`window.fetch=window.__quotaFetch; delete window.__quotaFetch; delete window.__quotaPoints;
      WhaleDashboard.select('${before.page}');
      if (!!document.querySelector('.dshwv-menu-open') !== ${before.open}) document.querySelector('.dshwv-menu-btn').click();`);
  }
}

export async function verifyDesktop({ app, window, screen, setHost, setTestCursor, dispatcher, dataDir, errors, renderInfo }) {
  const output = process.env.WHALE_DESKTOP_VERIFY_DIR;
  fs.mkdirSync(output, { recursive: true });
  const ev = code => window.webContents.executeJavaScript(code);
  const checks = [];
  const wait = async (code, title, timeout = 8000) => {
    const at = Date.now();
    while (Date.now() - at < timeout) { if (await ev(code)) return; await pause(60); }
    throw Error('Timed out: ' + title);
  };
  const area = screen.getPrimaryDisplay().workArea;
  await setHost({ hostAlive: true, hostPid: 123456, window: '0', visible: true, attached: true,
    bounds: screen.dipToScreenRect(null, { x: area.x + 30, y: area.y + 30, width: 950, height: 700 }) });
  const ignore = window.setIgnoreMouseEvents.bind(window);
  window.setIgnoreMouseEvents = () => ignore(true, { forward: false });
  ignore(true, { forward: false });
  const click = async (x, y) => {
    window.focus(); setTestCursor({ x, y });
    window.webContents.sendInputEvent({ type: 'mouseMove', x, y }); await pause(80);
    window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x, y }); await pause(100);
    const transform = await ev("document.querySelector('.dshwv-body').style.transform");
    window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x, y }); await pause(300);
    return transform;
  };
  const clickBubble = async () => {
    const p = await ev("(()=>{const r=document.querySelector('.quota-inside').getBoundingClientRect();return {x:Math.round(r.x+r.width*.5),y:Math.round(r.y+r.height*.5)}})()");
    await click(p.x,p.y);
  };
  try {
    await wait("document.querySelector('.dshwv-img')?.naturalWidth === 1052", 'user image'); checks.push('user AVIF rendered with original alpha as PNG');
    await wait("document.querySelectorAll('.quota-value').length === 2", 'quota bubble');
    assert.deepEqual(await ev("[...document.querySelectorAll('.quota-value')].map(e=>e.textContent)"), ['88%', '98%']); checks.push('remaining quota in both windows');
    assert.equal(await ev("WhaleAccountView.mode"), 'subscription'); checks.push('subscription selected on first launch');
    await pause(600);
    await verifyHistory({ ev, wait, window, output });
    checks.push('quota history menu, 24-hour / 7-day / 30-day ranges, gaps and keyboard selection');
    const initialScale = await ev("document.querySelector('.dshwv-range').value");
    const scaling = [];
    for (const scale of [.6, 1, 1.8, 2.5]) {
      await ev(`(()=>{const input=document.querySelector('.dshwv-range');input.value='${scale}';input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await pause(450);
      const layout = await ev("(()=>{const r=document.querySelector('.dshwv-root').getBoundingClientRect(),b=document.querySelector('.whale-account-card').getBoundingClientRect(),p=document.querySelector('.dshwv-pop').getBoundingClientRect(),a=document.querySelector('.dshwv-img').getBoundingClientRect();return {root:r.toJSON(),bubble:b.toJSON(),original:p.toJSON(),image:a.toJSON(),heading:parseFloat(getComputedStyle(document.querySelector('.whale-account-header strong')).fontSize),label:parseFloat(getComputedStyle(document.querySelector('.quota-row span')).fontSize),number:parseFloat(getComputedStyle(document.querySelector('.quota-value')).fontSize)}})()");
      for (const key of ['left','top','width','height']) assert.ok(Math.abs(layout.bubble[key]-layout.original[key])<1, `scale ${scale} ${key}: ${JSON.stringify(layout)}`);
      assert.ok(Math.abs(layout.heading-layout.root.width*66/1026)<.1);
      assert.ok(Math.abs(layout.label-layout.root.width*52/1026)<.1);
      assert.ok(Math.abs(layout.number-layout.root.width*128/1026)<.1);
      await assertHeadUnobstructed(ev,click,'scale '+scale);
      scaling.push({scale,...layout});
      const viewport = {x:Math.max(0,Math.floor(layout.root.left-16)),y:Math.max(0,Math.floor(layout.root.top-16)),width:Math.ceil(layout.root.width+32),height:Math.ceil(layout.root.height+32)};
      fs.writeFileSync(path.join(output,`widget-scale-${scale}.png`),(await window.webContents.capturePage(viewport)).toPNG());
    }
    await ev(`(()=>{const input=document.querySelector('.dshwv-range');input.value='${initialScale}';input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await pause(450);
    checks.push('bubble silhouette, origin, labels and numbers scale with the original pet stage at 0.6 / 1 / 1.8 / 2.5');
    const effect = await ev("(()=>{const s=getComputedStyle(document.querySelector('.quota-value'));return {animation:s.animationName,background:s.backgroundImage,position:s.backgroundPosition}})()");
    assert.equal(effect.animation,'quota-number-flow');
    assert.match(effect.background,/linear-gradient/);
    await pause(400);
    assert.notEqual(await ev("getComputedStyle(document.querySelector('.quota-value')).backgroundPosition"),effect.position);
    assert.equal(await ev("getComputedStyle(document.querySelectorAll('.quota-value')[1]).animationName"),'none');
    checks.push('only the main remaining percentage has a moving purple gradient');
    const point = await ev("(()=>{const r=document.querySelector('.dshwv-img').getBoundingClientRect();return {x:Math.round(r.x+r.width*.5),y:Math.round(r.y+r.height*.62)}})()");
    const pressed = await click(point.x, point.y);
    assert.ok(pressed.includes('scale'), pressed); checks.push('original press squash');
    assert.equal(await ev("!!document.querySelector('.whale-account-card')"), true);
    assert.deepEqual(await ev("[...document.querySelectorAll('.quota-value')].map(e=>e.textContent)"), ['88%', '98%']);
    await clickBubble();
    assert.ok((await ev("document.querySelector('.quota-random-content')?.textContent"))?.trim());
    await click(point.x, point.y);
    assert.equal(await ev("!!document.querySelector('.quota-random-content')"), true);
    await clickBubble();
    assert.equal(await ev("!!document.querySelector('.whale-account-card')"), false); checks.push('character keeps quota open; first bubble click shows phrase; second bubble click closes');
    quotaFixture.delay = 1300; quotaFixture.usedPercent = 10;
    await ev("WhaleAccountView.toggleBubble(document)");
    assert.deepEqual(await ev("[...document.querySelectorAll('.quota-value')].map(e=>e.textContent)"), ['88%', '98%']);
    assert.equal(await ev("document.querySelector('.quota-update-status').textContent"), '更新中');
    checks.push('slow refresh immediately displays cached percentages and updating indicator');
    await wait("document.querySelector('.quota-value')?.textContent === '90%'", 'fresh quota replaces cache');
    assert.equal(await ev("document.querySelector('.quota-update-status').textContent"), '');
    checks.push('new snapshot replaces old values and removes updating indicator');
    quotaFixture.delay = 100; quotaFixture.fail = true;
    await ev("WhaleAccountView.refresh(true)");
    assert.deepEqual(await ev("[...document.querySelectorAll('.quota-value')].map(e=>e.textContent)"), ['90%', '98%']);
    assert.equal(await ev("document.querySelector('.quota-update-status').textContent"), '更新失败');
    checks.push('failed refresh preserves the last percentages');
    quotaFixture.delay = 0; quotaFixture.fail = false; quotaFixture.usedPercent = 12;
    await ev("WhaleAccountView.refresh(true)");
    // Hover the painted body, then click the real refresh control in its visible area.
    const bodyPoint=await ev("(()=>{const r=document.querySelector('.quota-inside').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()");
    setTestCursor(bodyPoint);window.webContents.sendInputEvent({type:'mouseMove',...bodyPoint});await pause(100);
    const refreshPoint=await ev("(()=>{const e=document.querySelector('.quota-actions button'),r=e.getBoundingClientRect(),p={x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};return {...p,isButton:document.elementFromPoint(p.x,p.y)===e,nativeHit:__whaleInputTest.hit(p)}})()");
    assert.equal(refreshPoint.isButton,true,'visible refresh button remains clickable');assert.equal(refreshPoint.nativeHit,true);
    quotaFixture.usedPercent=14;await click(refreshPoint.x,refreshPoint.y);
    await wait("document.querySelector('.quota-value')?.textContent==='86%'",'refresh control fetches the next snapshot');
    quotaFixture.usedPercent=12;await ev("WhaleAccountView.refresh(true)");
    checks.push('manual refresh button remains clickable inside the painted bubble');
    quotaFixture.delay = 1100;
    await ev("window.__randomRefresh=WhaleAccountView.refresh(true); true");
    await clickBubble();
    const firstPhrase = await ev("document.querySelector('.quota-random-content').textContent");
    assert.ok(firstPhrase.trim());
    assert.ok(!/鲸|大肥鱼|DeepSleep|dsh/i.test(firstPhrase),firstPhrase);
    assert.equal(await ev("!!document.querySelector('.quota-random-content .dshwv-trow')"),true);
    await ev("window.__randomRefresh");
    assert.equal(await ev("document.querySelector('.quota-random-content').textContent"),firstPhrase);
    await assertHeadUnobstructed(ev,click,'random phrase');
    checks.push('head clicks through transparent bubble bounds without advancing or closing a phrase');
    const randomViewport = await ev("(()=>{const a=document.querySelector('.dshwv-img').getBoundingClientRect(),b=document.querySelector('.whale-account-card').getBoundingClientRect();return {x:Math.max(0,Math.floor(Math.min(a.left,b.left)-16)),y:Math.max(0,Math.floor(Math.min(a.top,b.top)-16)),width:Math.ceil(Math.max(a.right,b.right)-Math.min(a.left,b.left)+16),height:Math.ceil(Math.max(a.bottom,b.bottom)-Math.min(a.top,b.top)+16)}})()");
    window.webContents.invalidate();await pause(60);
    fs.writeFileSync(path.join(output,'random-bubble-preview.png'),(await window.webContents.capturePage(randomViewport)).toPNG());
    await click(point.x, point.y);
    assert.equal(await ev("document.querySelector('.quota-random-content').textContent"),firstPhrase);
    await clickBubble(); assert.equal(await ev("!!document.querySelector('.whale-account-card')"),false);
    checks.push('bubble opens a stable random phrase, late quota refresh does not replace it, second bubble click closes');
    quotaFixture.delay = 0;
    await click(point.x,point.y);
    assert.deepEqual(await ev("[...document.querySelectorAll('.quota-value')].map(e=>e.textContent)"), ['88%', '98%']);
    await clickBubble();
    const secondPhrase = await ev("document.querySelector('.quota-random-content').textContent");
    assert.notEqual(secondPhrase,firstPhrase);
    await clickBubble();await ev("WhaleAccountView.toggleBubble(document)");
    await wait("document.querySelector('.quota-value')?.textContent === '88%'",'normal quota restored after random');
    checks.push('new character opening shows quota and first bubble click picks a different phrase');
    await pause(450);
    const nearby = await ev("(()=>{const a=document.querySelector('.dshwv-img').getBoundingClientRect(),b=document.querySelector('.whale-account-card').getBoundingClientRect(),r=document.querySelector('.dshwv-root').getBoundingClientRect();return {overlap:b.bottom-a.top,target:r.width*(700/1026-.4055)}})()");
    assert.ok(Math.abs(nearby.overlap-nearby.target)<1, JSON.stringify(nearby));
    checks.push('thought bubble sits beside the top of the character');
    await ev("WhaleDashboard.refresh(true)");
    assert.deepEqual(await ev("[...document.querySelectorAll('.whale-quota-box strong')].map(e=>e.textContent)"), ['剩余 88.0%', '剩余 98.0%']); checks.push('dashboard quota and reset detail');
    assert.deepEqual(await ev("[...document.querySelectorAll('.whale-quota-box strong')].map(e=>getComputedStyle(e).color)"), ['rgb(52, 75, 148)','rgb(52, 75, 148)']);
    window.focus(); setTestCursor(point);
    window.webContents.sendInputEvent({type:'mouseMove', ...point}); await pause(80);
    window.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point});
    for(let n=1;n<=15;n++) {
      const x=Math.round(point.x+(25-point.x)*n/15);setTestCursor({x,y:point.y});
      window.webContents.sendInputEvent({type:'mouseMove',x,y:point.y});await pause(16);
    }
    window.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:25,y:point.y});
    await wait("document.querySelector('.dshwv-root').classList.contains('dshwv-left')", 'left snap');
    await wait("document.querySelector('.whale-account-card').classList.contains('quota-left')", 'mirrored bubble');
    const mirrored = await ev("(()=>{const r=document.querySelector('.dshwv-root').getBoundingClientRect(),b=document.querySelector('.whale-account-card').getBoundingClientRect(),i=document.querySelector('.quota-inside').getBoundingClientRect();return {root:r.toJSON(),bubble:b.toJSON(),inside:i.toJSON()}})()");
    assert.ok(Math.abs(mirrored.bubble.left-mirrored.root.left)<1);
    assert.ok(Math.abs(mirrored.bubble.width-mirrored.root.width)<1);
    assert.ok(Math.abs((mirrored.inside.left+mirrored.inside.width/2-mirrored.bubble.left)/mirrored.bubble.width-.5575)<.01);
    await pause(450); // Let the drag-release squash settle before sampling head pixels.
    await assertHeadUnobstructed(ev,click,'left mirror');
    checks.push('drag snaps left and mirrors character and thought bubble; mirrored head remains clickable');
    await ev("window.dispatchEvent(new Event('whale-reset-position'))");await pause(600);
    // Exercise the real backend tracker -> local route -> automatic UI poll.
    const settingsFile = path.join(dataDir, '.dshw-size.json');
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    fs.writeFileSync(settingsFile, JSON.stringify({ ...settings, turnCostOn: true, turnCostCloseMs: 300 }));
    await ev("WhaleAccountView.close()");
    const meta = { id: 'fixture:quota-round', outcome: 'completed', notify: true, ts: Date.now() };
    dispatcher.quotaTurns.begin(meta);
    quotaFixture.usedPercent = 16; quotaFixture.delay = 850;
    const complete = dispatcher.quotaTurns.end(meta);
    await ev("WhaleAccountView.pollQuotaTurns()");
    await wait("!!document.querySelector('.whale-account-card')", 'auto bubble');
    assert.equal(await ev("document.querySelector('.quota-update-status').textContent"), '更新中');
    await pause(350);
    assert.equal(await ev("!!document.querySelector('.whale-account-card')"), true);
    checks.push('completion automatically opens a bubble and waits for the fresh reading');
    await complete; await ev("WhaleAccountView.pollQuotaTurns()");
    assert.deepEqual(await ev("[...document.querySelectorAll('.quota-turn-value')].map(e=>e.textContent)"), ['4%','0%']);
    assert.deepEqual(await ev("[...document.querySelectorAll('.quota-turn-value')].map(e=>getComputedStyle(e).color)"), ['rgb(158, 75, 80)','rgb(158, 75, 80)']);
    assert.deepEqual(await ev("[...document.querySelectorAll('.quota-turn-value')].map(e=>getComputedStyle(e).animationName)"), ['none','none']);
    assert.equal(await ev("document.querySelector('.whale-account-header strong').textContent"), '本轮消耗（观测）');
    window.webContents.invalidate();
    await ev("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
    await pause(60);
    const turnViewport = await ev("(()=>{const a=document.querySelector('.dshwv-img').getBoundingClientRect(),b=document.querySelector('.whale-account-card').getBoundingClientRect();return {x:Math.max(0,Math.floor(Math.min(a.left,b.left)-16)),y:Math.max(0,Math.floor(Math.min(a.top,b.top)-16)),width:Math.ceil(Math.max(a.right,b.right)-Math.min(a.left,b.left)+16),height:Math.ceil(Math.max(a.bottom,b.bottom)-Math.min(a.top,b.top)+16)}})()");
    fs.writeFileSync(path.join(output, 'quota-turn-preview.png'), (await window.webContents.capturePage(turnViewport)).toPNG());
    await wait("!document.querySelector('.whale-account-card')", 'auto close after the final reading');
    checks.push('measured percentage-point consumption replaces updating and automatically closes');
    await ev("WhaleAccountView.pollQuotaTurns()");
    assert.equal(await ev("!!document.querySelector('.whale-account-card')"), false);
    checks.push('the completed round never replays on subsequent polls');
    await ev("WhaleAccountView.showTurn({id:'fixture:clicked-turn',phase:'updating',completedAt:Date.now(),windows:[]},300)");
    await clickBubble();
    const turnPhrase = await ev("document.querySelector('.quota-random-content').textContent");
    await ev("WhaleAccountView.showTurn({id:'fixture:clicked-turn',phase:'complete',windows:[{percentagePoints:4,windowDurationMins:300}]},300)");
    await pause(400);
    assert.equal(await ev("document.querySelector('.quota-random-content').textContent"),turnPhrase);
    await clickBubble();
    assert.equal(await ev("!!document.querySelector('.whale-account-card')"),false);
    checks.push('consumption bubble switches to phrase, then closes on the next bubble click');
    await ev("WhaleAccountView.showTurn({id:'fixture:head-outline',phase:'complete',windows:[{percentagePoints:4,windowDurationMins:300},{percentagePoints:0,windowDurationMins:10080}]},0)");
    await pause(450); await assertHeadUnobstructed(ev,click,'consumption');
    await clickBubble(); await clickBubble();
    checks.push('consumption head clicks leave the current bubble unchanged');
    quotaFixture.usedPercent = 12; quotaFixture.delay = 0;
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
    await ev("WhaleAccountView.toggleBubble(document)");
    await wait("document.querySelector('.quota-value')?.textContent === '88%'", 'normal quota restored');
    assert.equal(await ev("getComputedStyle(document.querySelector('.quota-value')).animationName"), 'quota-number-flow');
    assert.equal(await ev("getComputedStyle(document.querySelectorAll('.quota-value')[1]).color"), 'rgb(103, 65, 140)');
    await pause(500);
    const viewport = await ev("(()=>{const a=document.querySelector('.dshwv-img').getBoundingClientRect(),b=document.querySelector('.whale-account-card').getBoundingClientRect();return {x:Math.floor(Math.min(a.left,b.left)-20),y:Math.floor(Math.min(a.top,b.top)-20),width:Math.ceil(Math.max(a.right,b.right)-Math.min(a.left,b.left)+40),height:Math.ceil(Math.max(a.bottom,b.bottom)-Math.min(a.top,b.top)+40)}})()");
    fs.writeFileSync(path.join(output, 'widget-preview.png'), (await window.webContents.capturePage(viewport)).toPNG());
    const snapshot = await ev("({body:document.body.innerText,card:document.querySelector('.whale-account-card').getBoundingClientRect().toJSON(),image:document.querySelector('.dshwv-img').getBoundingClientRect().toJSON()})");
    assert.equal(errors.length, 0, errors.join('\n'));
    fs.writeFileSync(path.join(output, 'quota-desktop.json'), JSON.stringify({ ok: true, checks, errors, snapshot, scaling, rendering: renderInfo() }, null, 2));
    app.quit();
  } catch (error) {
    fs.writeFileSync(path.join(output, 'quota-desktop.json'), JSON.stringify({ ok: false, checks, error: error.stack, errors }, null, 2));
    app.exit(1);
  }
}
