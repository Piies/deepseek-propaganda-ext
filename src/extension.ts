import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.ogv', '.ogg', '.mov', '.m4v']);
const MODES = ['loop', 'shuffle', 'repeat-one'] as const;
type Mode = typeof MODES[number];

function getConfig() {
	return vscode.workspace.getConfiguration('deepseekPropaganda');
}

function getVideosFolder(context: vscode.ExtensionContext): string {
	const configured = getConfig().get<string>('videosFolder', '').trim();
	return configured || path.join(context.extensionPath, 'videos');
}

function listVideos(folder: string): string[] {
	try {
		return fs.readdirSync(folder)
			.filter(name => VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()))
			.sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}
}

class VideoPlayerProvider implements vscode.WebviewViewProvider {
	public static readonly viewType = 'deepseekPropaganda.player';
	private view?: vscode.WebviewView;
	private watcher?: vscode.FileSystemWatcher;

	constructor(private readonly context: vscode.ExtensionContext) {}

	resolveWebviewView(view: vscode.WebviewView) {
		this.view = view;
		const folder = getVideosFolder(this.context);

		view.webview.options = {
			enableScripts: true,
			localResourceRoots: [vscode.Uri.file(folder)],
		};
		view.webview.html = this.getHtml(view.webview);

		view.webview.onDidReceiveMessage(msg => {
			switch (msg.type) {
				case 'ready':
					this.sendPlaylist();
					break;
				case 'setMode':
					if (MODES.includes(msg.mode)) {
						getConfig().update('mode', msg.mode, vscode.ConfigurationTarget.Global);
					}
					break;
				case 'error':
					vscode.window.showWarningMessage(
						`Couldn't play "${msg.file}". VS Code's built-in player may not support its codec — try WebM or H.264 MP4.`
					);
					break;
			}
		});

		this.watcher?.dispose();
		this.watcher = vscode.workspace.createFileSystemWatcher(
			new vscode.RelativePattern(vscode.Uri.file(folder), '*')
		);
		const refresh = () => this.sendPlaylist();
		this.watcher.onDidCreate(refresh);
		this.watcher.onDidDelete(refresh);
		view.onDidDispose(() => this.watcher?.dispose());
	}

	/** Re-read the folder and push it to the webview. */
	sendPlaylist() {
		if (!this.view) { return; }
		const folder = getVideosFolder(this.context);
		const files = listVideos(folder).map(name => ({
			name,
			src: this.view!.webview.asWebviewUri(vscode.Uri.file(path.join(folder, name))).toString(),
		}));
		this.view.webview.postMessage({
			type: 'playlist',
			files,
			mode: getConfig().get<Mode>('mode', 'loop'),
			muted: getConfig().get<boolean>('muted', false),
			folder,
		});
	}

	next() {
		this.view?.webview.postMessage({ type: 'next' });
	}

	reveal() {
		vscode.commands.executeCommand(`${VideoPlayerProvider.viewType}.focus`);
	}

	private getHtml(webview: vscode.Webview): string {
		const nonce = Array.from({ length: 32 }, () => Math.random().toString(36)[2]).join('');
		return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; media-src ${webview.cspSource}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style nonce="${nonce}">
  body { padding: 8px; display: flex; flex-direction: column; gap: 8px; }
  video { width: 100%; max-height: 60vh; background: #000; border-radius: 4px; }
  .row { display: flex; gap: 6px; align-items: center; }
  select, button {
    background: var(--vscode-button-secondaryBackground);
    color: var(--vscode-button-secondaryForeground);
    border: 1px solid var(--vscode-widget-border, transparent);
    border-radius: 3px; padding: 4px 8px; font: inherit; cursor: pointer;
  }
  select { flex: 1; }
  button:hover { background: var(--vscode-button-secondaryHoverBackground); }
  #title { font-size: 11px; opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #empty { display: none; opacity: .8; }
</style>
</head>
<body>
  <video id="v" controls playsinline></video>
  <div id="title"></div>
  <div class="row">
    <button id="prev" title="Previous">⏮</button>
    <select id="mode" title="Playback mode">
      <option value="loop">🔁 Loop all</option>
      <option value="shuffle">🔀 Shuffle</option>
      <option value="repeat-one">🔂 Repeat one</option>
    </select>
    <button id="next" title="Next">⏭</button>
  </div>
  <div id="empty"></div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const v = document.getElementById('v');
  const modeSel = document.getElementById('mode');
  const title = document.getElementById('title');
  const empty = document.getElementById('empty');

  let files = [];
  let order = [];      // indices into files, in play order for the current cycle
  let pos = -1;        // position within order
  let current = null;  // file name currently loaded

  function shuffled(n, avoidFirst) {
    const a = Array.from({ length: n }, (_, i) => i);
    for (let i = n - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    // don't start a new cycle with the video that just played
    if (n > 1 && a[0] === avoidFirst) { [a[0], a[1]] = [a[1], a[0]]; }
    return a;
  }

  function buildOrder(lastIdx) {
    order = modeSel.value === 'shuffle'
      ? shuffled(files.length, lastIdx)
      : files.map((_, i) => i);
    pos = -1;
  }

  function play(idx) {
    const f = files[idx];
    if (!f) { return; }
    current = f.name;
    title.textContent = f.name;
    v.loop = modeSel.value === 'repeat-one';
    v.src = f.src;
    v.play().catch(() => { v.muted = true; v.play().catch(() => {}); });
  }

  function step(delta) {
    if (!files.length) { return; }
    const lastIdx = order[pos] ?? -1;
    pos += delta;
    if (pos >= order.length || pos < 0) {
      buildOrder(lastIdx);
      pos = delta > 0 ? 0 : order.length - 1;
    }
    play(order[pos]);
  }

  v.addEventListener('ended', () => step(1));   // only fires when loop is off
  v.addEventListener('error', () => {
    vscode.postMessage({ type: 'error', file: current });
    setTimeout(() => step(1), 500);
  });

  document.getElementById('next').onclick = () => step(1);
  document.getElementById('prev').onclick = () => step(-1);
  modeSel.onchange = () => {
    v.loop = modeSel.value === 'repeat-one';
    const lastIdx = order[pos] ?? -1;
    buildOrder(lastIdx);
    // keep the current video as position 0 of the new order
    const at = order.indexOf(lastIdx);
    if (at >= 0) { [order[0], order[at]] = [order[at], order[0]]; pos = 0; }
    vscode.postMessage({ type: 'setMode', mode: modeSel.value });
  };

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'next') { step(1); return; }
    if (data.type !== 'playlist') { return; }

    const wasPlaying = current;
    files = data.files;
    modeSel.value = data.mode;
    if (data.muted) { v.muted = true; }

    if (!files.length) {
      v.removeAttribute('src'); v.load();
      title.textContent = '';
      empty.style.display = 'block';
      empty.textContent = 'No videos found in ' + data.folder;
      return;
    }
    empty.style.display = 'none';

    const idx = files.findIndex(f => f.name === wasPlaying);
    buildOrder(idx);
    if (idx >= 0) {
      // folder changed while playing: keep the current video going
      const at = order.indexOf(idx);
      [order[0], order[at]] = [order[at], order[0]];
      pos = 0;
    } else {
      step(1);
    }
  });

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
	}
}

export function activate(context: vscode.ExtensionContext) {
	const provider = new VideoPlayerProvider(context);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VideoPlayerProvider.viewType, provider, {
			webviewOptions: { retainContextWhenHidden: true },
		}),
		vscode.commands.registerCommand('deepseekPropaganda.open', () => provider.reveal()),
		vscode.commands.registerCommand('deepseekPropaganda.next', () => provider.next()),
		vscode.commands.registerCommand('deepseekPropaganda.refresh', () => provider.sendPlaylist()),
		vscode.commands.registerCommand('deepseekPropaganda.openFolder', () => {
			vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(getVideosFolder(context)));
		}),
		vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration('deepseekPropaganda.videosFolder')) {
				vscode.window.showInformationMessage('Reload the window to apply the new videos folder.');
			}
		}),
	);
}

export function deactivate() {}
