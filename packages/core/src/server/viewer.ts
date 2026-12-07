// The only UI: a minimal viewer page. Live view (canvas), human-step
// controls, and a secure input. The token comes from the URL fragment, so it
// is not sent in Referer headers or server logs.
export const viewerHtml = (runId: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>browser-works viewer</title>
<meta name="referrer" content="no-referrer">
<style>
body{font-family:system-ui,sans-serif;margin:0;display:flex;gap:12px;padding:12px;background:#f4f4f4}
#live{background:#222;max-width:100%;cursor:crosshair;outline:none}
#side{width:300px}#status{font-size:13px;color:#555}.step{background:#fff;border:1px solid #ccc;padding:8px;margin:8px 0}
button{padding:4px 10px}input{width:100%;box-sizing:border-box;padding:4px;margin:4px 0}
</style></head><body>
<canvas id="live" width="1280" height="800" tabindex="0" aria-label="Live browser view"></canvas>
<div id="side"><h2>Run ${runId}</h2><p id="status">connecting...</p><div id="steps"></div>
<p style="font-size:12px;color:#777">Mouse and keyboard reach the browser only while a human step is open.</p></div>
<script>
const runId = ${JSON.stringify(runId)};
const token = new URLSearchParams(location.hash.slice(1)).get('token') || new URLSearchParams(location.search).get('token');
const canvas = document.getElementById('live'); const g = canvas.getContext('2d');
let meta = null; let open = [];
const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/runs/' + runId + '?token=' + encodeURIComponent(token));
ws.onopen = () => status('live');
ws.onclose = (e) => status('closed (' + e.code + ')');
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.type === 'frame') {
    meta = m.meta; const img = new Image();
    img.onload = () => { if (canvas.width !== img.width) { canvas.width = img.width; canvas.height = img.height; } g.drawImage(img, 0, 0); };
    img.src = 'data:image/jpeg;base64,' + m.data;
  } else if (m.type === 'steps') { open = m.steps; renderSteps(); }
  else if (m.type === 'error') status('input refused: ' + m.error);
};
function status(s) { document.getElementById('status').textContent = s; }
function renderSteps() {
  const el = document.getElementById('steps'); el.innerHTML = '';
  for (const s of open) {
    const d = document.createElement('div'); d.className = 'step';
    d.innerHTML = '<b></b><div></div>'; d.querySelector('b').textContent = s.kind + ': ' + s.label;
    if (s.secure) {
      const f = document.createElement('form');
      f.innerHTML = '<label>Value <input type="password" autocomplete="off"></label><button type="submit">Send securely</button>';
      f.onsubmit = async (e) => { e.preventDefault(); const i = f.querySelector('input'); const value = i.value; i.value = '';
        const r = await fetch('/runs/' + runId + '/human-steps/' + s.id + '/secret', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ value }) });
        status(r.ok ? 'sent' : 'secure input failed: ' + r.status); };
      d.appendChild(f);
    } else {
      const b = document.createElement('button'); b.textContent = 'I finished this step';
      b.onclick = async () => { const r = await fetch('/runs/' + runId + '/human-steps/' + s.id, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify({ action: 'done' }) }); status(r.ok ? 'step done' : 'failed: ' + r.status); };
      d.appendChild(b);
    }
    el.appendChild(d);
  }
}
function pos(e) { const r = canvas.getBoundingClientRect(); const sx = (meta ? meta.deviceWidth : canvas.width) / r.width; const sy = (meta ? meta.deviceHeight : canvas.height) / r.height; return { x: (e.clientX - r.left) * sx, y: (e.clientY - r.top) * sy }; }
const send = (m) => { if (ws.readyState === 1) ws.send(JSON.stringify(m)); };
canvas.addEventListener('mousedown', (e) => { canvas.focus(); send({ type: 'mouse', event: 'mousePressed', ...pos(e), button: 'left', clickCount: 1 }); });
canvas.addEventListener('mouseup', (e) => send({ type: 'mouse', event: 'mouseReleased', ...pos(e), button: 'left', clickCount: 1 }));
canvas.addEventListener('wheel', (e) => { e.preventDefault(); send({ type: 'mouse', event: 'mouseWheel', ...pos(e), deltaX: e.deltaX, deltaY: e.deltaY }); });
canvas.addEventListener('keydown', (e) => { e.preventDefault(); send({ type: 'key', event: 'keyDown', key: e.key, code: e.code, text: e.key.length === 1 ? e.key : undefined }); });
canvas.addEventListener('keyup', (e) => { e.preventDefault(); send({ type: 'key', event: 'keyUp', key: e.key, code: e.code }); });
</script></body></html>`;
