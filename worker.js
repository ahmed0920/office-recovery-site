/* Office & PDF Recovery Lab — module web worker.
   Runs Pyodide off the UI thread so the page stays responsive.
   The selected file never leaves the browser. */

import { loadPyodide } from 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/pyodide.mjs';

let pyodide = null;
let stopRequested = false;
let currentJob = 0;

self.wantStop = () => stopRequested;
self.report = (data) => self.postMessage(Object.assign({ type: 'progress', job: currentJob }, data));

let PY_CODE = null;

async function ensureReady(){
  if(pyodide) return pyodide;
  self.postMessage({ type:'loading', text:'جاري تحميل محرك Python (Pyodide)...' });
  pyodide = await loadPyodide({ indexURL: 'https://cdn.jsdelivr.net/pyodide/v314.0.8/full/' });
  self.postMessage({ type:'loading', text:'جاري تحميل مكتبات التشفير...' });
  await pyodide.loadPackage(['micropip', 'cryptography', 'cffi']);
  const micropip = pyodide.pyimport('micropip');
  await micropip.install(['msoffcrypto-tool', 'olefile', 'pypdf']);
  if(!PY_CODE){
    const r = await fetch('engine.py');
    if(!r.ok) throw new Error('engine.py missing');
    PY_CODE = await r.text();
  }
  await pyodide.runPythonAsync(PY_CODE);
  return pyodide;
}

self.onmessage = async (e) => {
  const msg = e.data;

  if(msg.type === 'init'){
    try{
      await ensureReady();
      self.postMessage({ type:'ready' });
    }catch(err){
      self.postMessage({ type:'error', message:'فشل تحميل المحرك: ' + (err && err.message ? err.message : err) });
    }
    return;
  }

  if(msg.type === 'stop'){
    stopRequested = true;
    return;
  }

  if(msg.type === 'start'){
    try{
      currentJob = msg.job;
      stopRequested = false;
      const py = await ensureReady();
      py.FS.writeFile('/input.bin', msg.bytes);
      const kind = py.runPython('detect_kind()');
      self.postMessage({ type:'loading', text:'نوع الملف: ' + kind });
      py.globals.set('WORDS_JSON', JSON.stringify(msg.words || ''));
      py.globals.set('OPTS_JSON', JSON.stringify({
        r_case: !!msg.r_case, r_suffix: !!msg.r_suffix,
        r_leet: !!msg.r_leet, r_years: !!msg.r_years
      }));
      const raw = await py.runPythonAsync('await attack(WORDS_JSON, OPTS_JSON)');
      const result = JSON.parse(raw);
      result.type = 'done';
      result.job = msg.job;
      self.postMessage(result);
    }catch(err){
      self.postMessage({ type:'error', job: msg.job, message: String(err && err.message ? err.message : err) });
    }
  }
};
