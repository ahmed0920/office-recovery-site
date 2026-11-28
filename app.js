const $ = id => document.getElementById(id);

const PYODIDE_VERSION = 'v314.0.8';
const PYODIDE_BASE = `https://cdn.jsdelivr.net/pyodide/${PYODIDE_VERSION}/full/`;

const state = {
  worker: null,
  ready: false,
  busy: false,
  bytes: null,
  fileName: "",
  job: 0,
  found: null,
  decrypted: null,
  elapsed: 0,
  tried: 0,
  fallback: false,
  py: null,
  stopFlag: false,
  enginePromise: null,
  onMessage: null,
};

function fmt(n){ return Number(n || 0).toLocaleString('en-US'); }
function setBar(ratio){
  const r = Math.max(0, Math.min(1, Number(ratio) || 0));
  $('bar').style.transform = 'scaleX(' + r.toFixed(4) + ')';
}
function log(text){
  const box = $('log');
  box.textContent += text + '\n';
  box.scrollTop = box.scrollHeight;
}
function toast(text){
  const el = $('toast');
  el.textContent = text;
  el.classList.add('on');
  setTimeout(() => el.classList.remove('on'), 2300);
}
function checkButtons(){
  $('start').disabled = !state.bytes || !state.ready || state.busy;
  $('stop').disabled = !state.busy;
}
function handleMessage(e){
  const m = e.data;
  if(m.job && m.job !== state.job) return;

  if(m.type === 'ready'){
    state.ready = true;
    $('status').textContent = 'المحرك جاهز ✅ — اختر ملف وابدأ.';
    log('ENGINE READY');
    checkButtons();
    return;
  }
  if(m.type === 'loading'){
    $('status').textContent = m.text || 'جاري تحميل محرك الاستعادة...';
    log(m.text || 'loading engine');
    return;
  }
  if(m.type === 'progress'){
    state.tried = m.tried || 0;
    state.elapsed = m.elapsed || 0;
    $('s_tried').textContent = fmt(state.tried);
    $('s_rate').textContent = fmt(m.rate || 0);
    $('s_time').textContent = state.elapsed + 's';
    if(m.total) setBar(state.tried / m.total);
    if(m.message) $('status').textContent = m.message;
    if(m.line) log(m.line);
    return;
  }
  if(m.type === 'done'){
    state.busy = false;
    $('progress').classList.remove('running');
    checkButtons();
    state.tried = m.tried || 0;
    state.elapsed = m.elapsed || 0;
    $('s_tried').textContent = fmt(state.tried);
    $('s_time').textContent = state.elapsed + 's';
    if(m.found){
      state.found = m.password;
      state.decrypted = m.decryptedBase64 || null;
      $('pw').textContent = m.password || '';
      $('result').hidden = false;
      $('status').textContent = 'تم ✅ — كلمة السر في الصندوق.';
      log('FOUND ' + m.password);
    }else{
      $('status').textContent = m.message || 'خلصت المحاولات وما اتلقتش كلمة سر.';
      log(/إيقاف/.test(m.message || '') ? 'STOPPED' : 'DONE — not found');
    }
    return;
  }
  if(m.type === 'error'){
    if(!state.fallback && /محرك|worker|network|classic|failed|import/i.test(m.message || '')){
      startFallback(m.message);
      return;
    }
    state.busy = false;
    $('progress').classList.remove('running');
    checkButtons();
    $('status').textContent = m.message || 'خطأ';
    log('ERROR ' + (m.message || ''));
  }
}

function dispatch(m){
  if(state.onMessage) state.onMessage({ data: m });
}

/* ---------- Web Worker (preferred) ---------- */
function initWorker(){
  state.onMessage = handleMessage;
  try{
    state.worker = new Worker('worker.js', { type: 'module' });
  }catch(e){
    startFallback(e.message);
    return;
  }
  state.worker.onmessage = state.onMessage;
  state.worker.onerror = (e) => { $('progress').classList.remove('running'); startFallback(e.message || 'worker error'); };
  state.worker.postMessage({ type: 'init' });
}

/* ---------- Main-thread fallback for restricted browsers ---------- */
function loadScript(src){
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('تعذّر تحميل ' + src));
    document.head.appendChild(s);
  });
}

function mainPy(){
  if(state.enginePromise) return state.enginePromise;
  state.enginePromise = (async () => {
    dispatch({ type:'loading', text:'جاري تحميل المحرك داخل الصفحة...' });
    if(typeof window.loadPyodide !== 'function') await loadScript(PYODIDE_BASE + 'pyodide.js');
    const py = await window.loadPyodide({ indexURL: PYODIDE_BASE });
    dispatch({ type:'loading', text:'جاري تحميل مكتبات التشفير...' });
    await py.loadPackage(['micropip', 'cryptography', 'cffi']);
    const micropip = py.pyimport('micropip');
    await micropip.install(['msoffcrypto-tool', 'olefile', 'pypdf']);
    const response = await fetch('engine.py');
    if(!response.ok) throw new Error('engine.py missing');
    const code = await response.text();
    window.report = (d) => dispatch(Object.assign({ type:'progress', job: state.job }, d));
    window.wantStop = () => state.stopFlag;
    await py.runPythonAsync(code);
    state.py = py;
    return py;
  })();
  return state.enginePromise;
}

async function startFallback(reason){
  if(state.fallback) return;
  state.fallback = true;
  state.busy = false;
  if(state.worker){
    try{ state.worker.terminate(); }catch(e){}
    state.worker = null;
  }
  log('FALLBACK ' + (reason || ''));
  try{
    await mainPy();
    dispatch({ type:'ready' });
  }catch(e){
    dispatch({ type:'error', message:'فشل تحميل المحرك: ' + e.message });
  }
}

async function runFallback(msg){
  state.stopFlag = false;
  const py = await mainPy();
  py.FS.writeFile('/input.bin', msg.bytes);
  py.globals.set('WORDS_JSON', JSON.stringify(msg.words || ''));
  py.globals.set('OPTS_JSON', JSON.stringify({
    r_case: !!msg.r_case, r_suffix: !!msg.r_suffix,
    r_leet: !!msg.r_leet, r_years: !!msg.r_years
  }));
  const raw = await py.runPythonAsync('await attack(WORDS_JSON, OPTS_JSON)');
  const result = JSON.parse(raw);
  result.type = 'done';
  result.job = msg.job;
  dispatch(result);
}

/* ---------- File input ---------- */
async function loadFile(file){
  if(!file) return;
  if(!/\.(doc|xls|ppt|docx|xlsx|pptx|pdf)$/i.test(file.name)){
    toast('الصيغة دي مش مدعومة');
    return;
  }
  state.bytes = new Uint8Array(await file.arrayBuffer());
  state.fileName = file.name;
  state.found = null;
  state.decrypted = null;
  $('result').hidden = true;
  setBar(0);
  $('s_tried').textContent = '0';
  $('s_rate').textContent = '0';
  $('s_time').textContent = '0s';
  const meta = $('meta');
  const name = document.createElement('b');
  name.textContent = file.name;
  meta.replaceChildren(name, document.createElement('br'),
    document.createTextNode('الحجم: ' + fmt(file.size) + ' بايت · النوع: ' + (file.type || 'ملف محلي')));
  meta.style.display = 'block';
  $('status').textContent = state.ready ? 'الملف جاهز. راجع الإعدادات واضغط ابدأ.' : 'جاري تجهيز المحرك...';
  log('LOADED ' + file.name);
  checkButtons();
}

$('drop').addEventListener('click', () => $('file').click());
$('drop').addEventListener('keydown', e => { if(e.key === 'Enter' || e.key === ' '){ e.preventDefault(); $('file').click(); } });
$('file').addEventListener('change', e => loadFile(e.target.files[0]));
['dragenter','dragover'].forEach(ev => $('drop').addEventListener(ev, e => { e.preventDefault(); $('drop').classList.add('over'); }));
['dragleave','drop'].forEach(ev => $('drop').addEventListener(ev, e => { e.preventDefault(); $('drop').classList.remove('over'); }));
$('drop').addEventListener('drop', e => loadFile(e.dataTransfer.files[0]));

/* ---------- Controls ---------- */
$('start').addEventListener('click', () => {
  if(!$('confirm').checked){ toast('لازم توافق أولًا إن الملف بتاعك'); return; }
  if(!state.ready || !state.bytes || state.busy) return;
  state.busy = true;
  $('progress').classList.add('running');
  state.job++;
  state.found = null;
  state.decrypted = null;
  $('result').hidden = true;
  setBar(0);
  $('s_tried').textContent = '0';
  $('s_rate').textContent = '0';
  $('s_time').textContent = '0s';
  checkButtons();
  const msg = {
    type: 'start',
    job: state.job,
    bytes: state.bytes.slice(),
    fileName: state.fileName,
    words: $('words').value,
    r_case: $('r_case').checked,
    r_suffix: $('r_suffix').checked,
    r_leet: $('r_leet').checked,
    r_years: $('r_years').checked,
  };
  log('START');
  if(state.fallback){
    runFallback(msg).catch(e => dispatch({ type:'error', job: msg.job, message:e.message }));
  }else{
    state.worker.postMessage(msg, [msg.bytes.buffer]);
  }
});

$('stop').addEventListener('click', () => {
  if(state.fallback) state.stopFlag = true;
  else state.worker.postMessage({ type: 'stop', job: state.job });
  $('status').textContent = 'جاري الإيقاف...';
});

$('reset').addEventListener('click', () => {
  state.job++;
  if(state.busy){
    if(state.fallback) state.stopFlag = true;
    else state.worker.postMessage({ type: 'stop', job: state.job });
  }
  $('file').value = '';
  $('meta').style.display = 'none';
  $('log').textContent = '';
  $('result').hidden = true;
  setBar(0);
  $('s_tried').textContent = '0';
  $('s_rate').textContent = '0';
  $('s_time').textContent = '0s';
  state.bytes = null; state.found = null; state.decrypted = null; state.busy = false;
  $('progress').classList.remove('running');
  $('status').textContent = state.ready ? 'المحرك جاهز ✅ — اختر ملف وابدأ.' : 'جاري تحميل المحرك...';
  checkButtons();
});

$('copy').addEventListener('click', async () => {
  try{ await navigator.clipboard.writeText($('pw').textContent); toast('اتنسخت'); }
  catch(e){ toast('اختار النص وانسخه يدويًا'); }
});

$('dl').addEventListener('click', () => {
  if(!state.decrypted) return;
  const bin = atob(state.decrypted);
  const arr = new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) arr[i] = bin.charCodeAt(i);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([arr], { type: 'application/octet-stream' }));
  a.download = 'unlocked_' + state.fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

$('report').addEventListener('click', () => {
  const txt =
    'Office & PDF Recovery Lab - تقرير\n' +
    'الملف: ' + state.fileName + '\n' +
    'المحاولات: ' + state.tried + '\n' +
    'الوقت: ' + state.elapsed + ' ثانية\n' +
    'نتيجة: ' + (state.found ? 'تم العثور على كلمة السر' : 'لم يتم العثور') + '\n' +
    'كلمة السر: ' + (state.found || '-') + '\n' +
    'ملاحظة: استخدم هذا على ملفات تملكها أنت فقط.\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([txt], { type: 'text/plain;charset=utf-8' }));
  a.download = 'recovery_report.txt';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

function setMotion(on, replay){
  const root = document.documentElement;
  root.dataset.motion = on ? 'on' : 'off';
  root.classList.toggle('force-motion', on);
  $('motion').checked = on;
  if(on && replay){
    document.querySelectorAll('.notice,.grid .card,.info').forEach(el => {
      el.style.animation = 'none';
      void el.offsetWidth;
      el.style.animation = '';
    });
  }
}
let motionOn = true;
try{ motionOn = localStorage.getItem('office-recovery-motion') !== 'off'; }catch(e){}
setMotion(motionOn, false);
$('motion').addEventListener('change', (e) => {
  setMotion(e.target.checked, true);
  try{ localStorage.setItem('office-recovery-motion', e.target.checked ? 'on' : 'off'); }catch(err){}
});

initWorker();
