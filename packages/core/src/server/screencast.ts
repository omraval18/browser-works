// Live video: Chrome DevTools Page.startScreencast relayed over a WebSocket.
// Input (mouse, keyboard) goes back through CDP Input.dispatch*, only from an
// authorized viewer and only while a human step is open. Input is never logged.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { BrowserWorks } from '../app.ts';

const KEYS: Record<string, { code: string; keyCode: number }> = {
  Enter: { code: 'Enter', keyCode: 13 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
};

export function attachScreencast(app: BrowserWorks) {
  const wss = new WebSocketServer({ noServer: true });
  const sockets = new Map<string, Set<WebSocket>>();

  const pushSteps = (runId: string) => {
    for (const ws of sockets.get(runId) ?? []) ws.send(JSON.stringify({ type: 'steps', steps: app.human.openSteps(runId) }));
  };
  app.human.onChange = pushSteps;

  async function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = new URL(req.url ?? '/', 'http://x');
    const m = /^\/ws\/runs\/([\w-]+)$/.exec(url.pathname);
    if (!m) return socket.destroy();
    const runId = m[1];
    if (!(await app.verifyViewerToken(runId, url.searchParams.get('token')))) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => void serve(ws, runId));
  }

  async function serve(ws: WebSocket, runId: string) {
    const set = sockets.get(runId) ?? new Set();
    set.add(ws);
    sockets.set(runId, set);
    const page = await app.pageForRun(runId);
    if (!page) return ws.close(4404, 'no page');
    const cdp = await page.context().newCDPSession(page);
    let meta: { deviceWidth: number; deviceHeight: number; offsetTop: number; pageScaleFactor: number } | null = null;
    cdp.on('Page.screencastFrame', (f: any) => {
      meta = f.metadata;
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'frame', data: f.data, meta: f.metadata }));
      cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 });
    // Ask for a first frame even if nothing repaints.
    await page.evaluate(() => document.body && (document.body.style.outline = document.body.style.outline)).catch(() => {});
    ws.send(JSON.stringify({ type: 'steps', steps: app.human.openSteps(runId) }));

    ws.on('message', async (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (msg.type !== 'mouse' && msg.type !== 'key') return;
      if (!app.human.hasOpenStep(runId)) {
        ws.send(JSON.stringify({ type: 'error', error: 'no_open_human_step' }));
        return;
      }
      try {
        if (msg.type === 'mouse') {
          const scale = meta?.pageScaleFactor ?? 1;
          const x = Number(msg.x) / scale;
          const y = Number(msg.y) / scale;
          if (msg.event === 'mouseWheel') await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: Number(msg.deltaX) || 0, deltaY: Number(msg.deltaY) || 0 });
          else if (['mousePressed', 'mouseReleased', 'mouseMoved'].includes(msg.event))
            await cdp.send('Input.dispatchMouseEvent', { type: msg.event, x, y, button: msg.event === 'mouseMoved' ? 'none' : 'left', clickCount: Number(msg.clickCount) || 1 });
        } else {
          const special = KEYS[msg.key];
          if (msg.event === 'keyDown') {
            if (msg.key === 'Enter') await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
            else if (special) await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: msg.key, code: special.code, windowsVirtualKeyCode: special.keyCode });
            else if (typeof msg.text === 'string' && msg.text.length === 1) await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: msg.key, text: msg.text, unmodifiedText: msg.text });
          } else if (msg.event === 'keyUp') {
            await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: msg.key, code: special?.code ?? msg.code, windowsVirtualKeyCode: special?.keyCode });
          }
        }
        ws.send(JSON.stringify({ type: 'ack' }));
      } catch {
        ws.send(JSON.stringify({ type: 'error', error: 'input_failed' }));
      }
    });
    ws.on('close', () => {
      set.delete(ws);
      cdp.send('Page.stopScreencast').catch(() => {});
      cdp.detach().catch(() => {});
    });
  }

  return { onUpgrade, close: () => wss.close() };
}
