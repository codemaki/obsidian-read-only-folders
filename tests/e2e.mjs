// 실제 Obsidian 으로 돌리는 테스트: npm run test:e2e
//
// 임시 프로필(--user-data-dir)과 임시 vault 로 Obsidian 을 따로 띄우고 DevTools 프로토콜로 조작한다.
// 서로 독립적인 그룹마다 Obsidian 을 하나씩 띄워 동시에 돌린다. 한 그룹만: node tests/e2e.mjs canvas
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const OBSIDIAN = process.env.OBSIDIAN_PATH ?? "/Applications/Obsidian.app/Contents/MacOS/Obsidian";
const REPO = fileURLToPath(new URL("..", import.meta.url));
const TIMEOUT_MS = 90_000;
const NOTE = '---\ntags: [a, b]\nlink: "[[free]]"\n---\n# T\n\n- [ ] task\n\ntext line\n';
const PLUGIN_DIR = ".obsidian/plugins/read-only-folders";
const DATA = `${PLUGIN_DIR}/data.json`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const canvasOf = (file) =>
	JSON.stringify({ nodes: [{ id: "n1", type: "file", file, x: 0, y: 0, width: 500, height: 500 }], edges: [] });

const FILES = {
	"보호/sub/note.md": NOTE,
	"보호/n2.md": "x\n",
	"보호/n3.md": "y\n",
	"보호/A.md": "[[B]] [[B|별칭]] [md](../other/B.md)\n",
	"보호/A2.md": "[[B]]\n",
	"other/A3.md": "[[B]]\n", // 보호되지 않은 노트는 개수에 넣지 않는다
	"상위/잠금/k.md": "k\n",
	"other/B.md": "b\n",
	"free.md": NOTE,
	"c.canvas": canvasOf("보호/sub/note.md"),
	".obsidian/community-plugins.json": '["read-only-folders"]',
	[DATA]: JSON.stringify({ folders: ["보호", "상위/잠금"], historyLimit: 3000, history: [] }),
};

/** Obsidian 안에서 쓸 도우미. window 에 붙인다. */
async function installHelpers() {
	window.Z = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	await app.plugins.setEnable(true);
	if (!app.plugins.plugins["read-only-folders"]) await app.plugins.enablePlugin("read-only-folders");
	// 새 vault 의 '작성자를 신뢰하시나요?' 창이 화면을 가려 클릭을 가로챈다.
	for (let i = 0; i < 5; i++) {
		document.querySelectorAll(".modal-container .modal-close-button").forEach((b) => b.click());
		await Z(200);
	}
	document.querySelectorAll(".modal-container").forEach((m) => m.remove());

	window.P = () => app.plugins.plugins["read-only-folders"];
	window.file = (p) => app.vault.getAbstractFileByPath(p);
	window.kinds = () => P().settings.history.map((h) => h.kind);
	window.reset = () => {
		P().settings.history.length = 0;
		P().lastBlockNotice.clear();
		document.querySelectorAll(".notice").forEach((n) => n.remove());
	};
	window.alerts = () => [...document.querySelectorAll(".notice")].filter((n) => n.innerText.includes("⚠️")).length;
	window.mode = (leaf) => leaf.view.getMode();
	window.inReading = (leaf, sel) => leaf.view.containerEl.querySelector(".markdown-reading-view " + sel);
	window.lockButton = (leaf) => leaf.view.containerEl.querySelector(".rof-lock-button");
	window.openNote = async (p, m) => {
		const leaf = app.workspace.getLeaf("tab");
		await leaf.openFile(file(p), m ? { state: { mode: m } } : undefined);
		app.workspace.setActiveLeaf(leaf, { focus: true });
		await Z(700);
		return leaf;
	};
	return !!P();
}

const GROUPS = {
	async reading({ ev, check, send, note, restore, unchanged }) {
		check("편집 모드로 열어도 읽기 모드", await ev(async () => {
			window.L = await openNote("보호/sub/note.md", "source");
			return mode(L) === "preview";
		}));
		check("Cmd+E 차단", await ev(async () => {
			reset();
			app.commands.executeCommandById("markdown:toggle-preview");
			await Z(400);
			return mode(L) === "preview" && kinds().includes("edit-blocked");
		}));
		await ev(() => inReading(L, ".task-list-item-checkbox").click());
		check("체크박스 차단", await unchanged());
		await restore();

		await ev(() => {
			const icon = inReading(L, ".multi-select-pill-remove-button svg");
			icon.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
		});
		check("태그 X 아이콘(SVG) 차단", await unchanged());
		await restore();

		for (const sel of [".metadata-properties-heading", ".multi-select-pill", ".metadata-property-icon"]) {
			check(`우클릭 메뉴 차단: ${sel}`, await ev(async (sel) => {
				const el = inReading(L, sel);
				let reached = false;
				el.addEventListener("contextmenu", () => (reached = true), { once: true });
				el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
				await Z(200);
				document.querySelectorAll(".menu").forEach((m) => m.remove());
				return !reached;
			}, sel));
		}

		await ev(() => {
			app.workspace.setActiveLeaf(L, { focus: true });
			document.activeElement?.blur();
			const clipboardData = new DataTransfer();
			clipboardData.setData("obsidian/properties", JSON.stringify({ hacked: "1" }));
			document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
		});
		check("속성 붙여넣기 차단", await unchanged());
		await restore();

		check("속성 접기는 가능", await ev(async () => {
			const box = inReading(L, ".metadata-container");
			const before = box.classList.contains("is-collapsed");
			const toggle = () => box.querySelector(".metadata-properties-heading").click();
			toggle();
			await Z(300);
			const after = box.classList.contains("is-collapsed");
			toggle();
			await Z(300);
			return before !== after;
		}));

		const pos = await ev(async () => {
			reset();
			const link = inReading(L, ".metadata-container .internal-link");
			link.scrollIntoView({ block: "center" });
			await Z(300);
			const box = link.getBoundingClientRect();
			return { x: box.x + Math.min(8, box.width / 2), y: box.y + box.height / 2 };
		});
		for (const type of ["mousePressed", "mouseReleased"]) {
			await send("Input.dispatchMouseEvent", { type, ...pos, button: "left", clickCount: 1 });
		}
		await sleep(1000);
		check("속성 안의 링크는 차단 알림 없이 열림", await ev(
			() => app.workspace.getActiveFile()?.path === "free.md" && !kinds().includes("property-blocked"),
		));
	},

	async canvas({ ev, check, vault, note, restore, unchanged }) {
		await ev(async () => {
			const leaf = await openNote("c.canvas");
			const node = [...leaf.view.canvas.nodes.values()][0];
			leaf.view.canvas.zoomToFit();
			await Z(500);
			node.startEditing();
			await Z(800);
			window.E = node.child.editMode.editor;
		});
		check("캔버스 카드: 편집 API 차단", await ev(async () => {
			E.setLine(E.lastLine(), "HACK");
			await Z(200);
			return !E.getValue().includes("HACK");
		}));
		check("캔버스 카드: 서식 명령(userEvent 없음) 차단", await ev(() => {
			const before = E.getValue();
			E.cm.dispatch({ changes: { from: 0, insert: "ZZ" } });
			return E.getValue() === before;
		}));
		check("캔버스 카드: 실행 취소 차단(readOnly)", await ev(() => E.cm.state.readOnly));
		check("캔버스 카드: 파일 그대로", await unchanged());
		await restore();
		fs.appendFileSync(note, "external\n");
		await sleep(1500);
		check("캔버스 카드: 외부 변경은 반영됨", await ev(() => E.getValue().includes("external")));
		await restore();
		check("보호 해제하면 열린 카드도 바로 편집 가능", await ev(async () => {
			const folders = P().settings.folders;
			await P().setFolders([]);
			await Z(300);
			const editable = E.cm.contentDOM.getAttribute("contenteditable");
			await P().setFolders(folders);
			return editable === "true";
		}));
		check("보호되지 않은 노트는 편집·실행 취소 가능", await ev(async () => {
			const { view } = await openNote("free.md", "source");
			view.editor.replaceRange("Q", { line: 7, ch: 0 });
			const typed = view.editor.getValue().includes("Q");
			view.editor.undo();
			return view.getMode() === "source" && typed && !view.editor.getValue().includes("Q");
		}));
		await ev(async () => {
			const leaf = app.workspace.openPopoutLeaf();
			await leaf.openFile(file("보호/sub/note.md"));
			await Z(2500);
			inReading(leaf, ".task-list-item-checkbox").click();
			window.popout = leaf;
		});
		check("팝아웃 창의 체크박스 차단", (await ev(() => popout.view.containerEl.ownerDocument !== document)) && (await unchanged()));
		await ev(() => popout.detach());

		// 링크 자동 업데이트
		const a = path.join(vault, "보호/A.md");
		const result = await ev(async () => {
			app.vault.setConfig("alwaysUpdateLinks", true);
			reset();
			await app.fileManager.renameFile(file("other/B.md"), "other/BBB.md");
			await Z(3500);
			const summaries = [...document.querySelectorAll(".notice")].map((n) => n.innerText).filter((t) => t.includes("🔗"));
			return { kinds: kinds(), alerts: alerts(), summaries };
		});
		check("이름이 바뀐 노트의 링크는 업데이트됨", fs.readFileSync(a, "utf8") === "[[BBB]] [[BBB|별칭]] [md](BBB.md)\n");
		check("링크 업데이트는 경고 없이 노트마다 이력", result.alerts === 0 && result.kinds.join() === "link-updated,link-updated", result);
		check(
			"링크 업데이트 요약 알림은 한 번, 보호된 노트 수만",
			result.summaries.length === 1 && result.summaries[0].includes("보호된 노트 2개"),
			result,
		);
		check("요약 알림을 클릭하면 이력 창", await ev(async () => {
			[...document.querySelectorAll(".notice")].find((n) => n.innerText.includes("🔗")).click();
			await Z(300);
			const opened = !!document.querySelector(".rof-history-modal");
			document.querySelectorAll(".modal-close-button").forEach((b) => b.click());
			return opened;
		}));
		fs.appendFileSync(a, "external\n");
		await sleep(2500);
		check("그 뒤의 외부 변경은 알림", await ev(() => alerts() === 1 && kinds().join() === "link-updated,link-updated,modified"));
	},

	async settings({ ev, check, vault }) {
		const dataFile = path.join(vault, DATA);
		const data = JSON.parse(fs.readFileSync(dataFile, "utf8"));
		data.folders.push("free-dir");
		await sleep(1500);
		fs.writeFileSync(dataFile, JSON.stringify(data));
		await sleep(1500);
		await ev(async () => {
			P().reportDetected("modified", "보호/n2.md");
			await Z(2500);
		});
		check("동기화된 설정을 덮어쓰지 않음", JSON.parse(fs.readFileSync(dataFile, "utf8")).folders.includes("free-dir"));

		check("보호 폴더 이름을 바꿔도 보호 유지, 이력은 한 건", await ev(async () => {
			reset();
			await app.vault.rename(file("보호"), "새보호");
			await Z(1500);
			return P().isLocked("새보호/n2.md") && kinds().join() === "renamed";
		}));
		check("상위 폴더 이름을 바꿔도 보호 유지", await ev(async () => {
			await app.vault.rename(file("상위"), "상위2");
			await Z(1500);
			return P().isLocked("상위2/잠금/k.md");
		}));
		check("설정 화면 표시", await ev(async () => {
			app.setting.open();
			app.setting.openTabById("read-only-folders");
			await Z(500);
			const text = app.setting.activeTab.containerEl.innerText;
			app.setting.close();
			return text.includes("새보호");
		}));
		check("이력 2만 건도 1초 안에 열림", await ev(() => {
			P().settings.historyLimit = 100000;
			for (let i = 0; i < 20000; i++) P().settings.history.push({ time: Date.now(), kind: "modified", path: `a/${i}.md` });
			const start = performance.now();
			app.commands.executeCommandById("read-only-folders:open-history");
			document.body.offsetHeight; // 레이아웃까지 끝낸 시간을 잰다
			const elapsed = performance.now() - start;
			document.querySelectorAll(".modal-close-button").forEach((b) => b.click());
			reset();
			return elapsed < 1000;
		}));

		await ev(() => app.plugins.disablePlugin("read-only-folders"));
		await sleep(1500);
		const broken = '{"folders":["보호"';
		fs.writeFileSync(dataFile, broken);
		const warned = await ev(async () => {
			await app.plugins.enablePlugin("read-only-folders");
			await Z(500);
			P().reportDetected("modified", "x.md");
			await Z(2500);
			return [...document.querySelectorAll(".notice")].some((n) => n.innerText.includes("손상"));
		});
		check("손상된 설정 파일은 경고하고 덮어쓰지 않음", warned && fs.readFileSync(dataFile, "utf8") === broken);
		check("플러그인을 끄면 원래대로", await ev(async () => {
			await app.plugins.disablePlugin("read-only-folders");
			const leaf = await openNote("새보호/sub/note.md", "source");
			return mode(leaf) === "source" && !Object.hasOwn(app.metadataCache, "updateInternalLinks");
		}));
	},

	async tempEdit({ ev, check, send, note, vault }) {
		const read = () => fs.readFileSync(note, "utf8");
		check("자물쇠 버튼이 보이고 잠겨 있음", await ev(async () => {
			window.L = await openNote("보호/sub/note.md");
			return lockButton(L).isShown() && mode(L) === "preview";
		}));
		check("버튼을 누르면 편집 모드", await ev(async () => {
			reset();
			lockButton(L).click();
			await Z(700);
			return mode(L) === "source" && !L.view.editor.cm.state.readOnly;
		}));
		await ev(() => {
			L.view.editor.focus();
			L.view.editor.setCursor(L.view.editor.lastLine(), 0);
		});
		await send("Input.insertText", { text: "TYPED" });
		await sleep(3000);
		check("입력이 저장되고 알림 없음", read().includes("TYPED") && (await ev(() => kinds().join() === "temp-edit-start")));
		check("다른 노트는 계속 잠김", await ev(async () => {
			const leaf = await openNote("보호/n2.md", "source");
			const locked = mode(leaf) === "preview";
			leaf.detach();
			await Z(600);
			return locked && !P().isLocked("보호/sub/note.md");
		}));
		await ev(async () => {
			app.workspace.setActiveLeaf(L, { focus: true });
			L.view.editor.replaceRange("LAST", { line: L.view.editor.lastLine(), ch: 0 });
			lockButton(L).click();
			await Z(3500);
		});
		check("다시 잠그면 마지막 입력까지 저장", read().includes("LAST") && (await ev(
			() => mode(L) === "preview" && kinds().join() === "temp-edit-start,temp-edit-end",
		)));
		check("명령과 상태 표시줄로도 전환", await ev(async () => {
			app.commands.executeCommandById("read-only-folders:toggle-temp-edit");
			await Z(500);
			const on = mode(L) === "source" && P().statusEl.innerText.includes("임시");
			P().statusEl.click();
			await Z(500);
			return on && mode(L) === "preview";
		}));
		check("다른 노트로 이동하면 잠김", await ev(async () => {
			lockButton(L).click();
			await Z(500);
			await L.openFile(file("free.md"));
			await Z(900);
			const ok = P().isLocked("보호/sub/note.md") && !lockButton(L)?.isShown();
			await L.openFile(file("보호/sub/note.md"));
			await Z(500);
			return ok && mode(L) === "preview";
		}));
		check("이름을 바꿔도 유지되고 탭을 닫으면 잠김", await ev(async () => {
			lockButton(L).click();
			await Z(500);
			await app.vault.rename(L.view.file, "보호/sub/note9.md");
			await Z(700);
			const kept = !P().isLocked("보호/sub/note9.md") && mode(L) === "source";
			L.detach();
			await Z(900);
			return kept && P().isLocked("보호/sub/note9.md");
		}));
		await sleep(5200);
		await ev(() => reset());
		fs.appendFileSync(path.join(vault, "보호/sub/note9.md"), "external");
		await sleep(2000);
		check("끝난 뒤의 외부 변경은 다시 감지", await ev(() => kinds().includes("modified")));
		check("플러그인을 끄면 버튼 제거", await ev(async () => {
			const leaf = await openNote("보호/n2.md");
			const had = !!lockButton(leaf);
			await app.plugins.disablePlugin("read-only-folders");
			return had && !lockButton(leaf);
		}));
	},
};

async function freePort() {
	const server = net.createServer().listen(0, "127.0.0.1");
	await new Promise((resolve) => server.once("listening", resolve));
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function connect(port) {
	let page;
	for (let i = 0; i < 60 && !page; i++) {
		await sleep(500);
		const targets = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json(), () => []);
		page = targets.find((t) => t.type === "page" && t.url.includes("index.html"));
	}
	if (!page) throw new Error("Obsidian 창을 찾지 못했습니다");
	const ws = new WebSocket(page.webSocketDebuggerUrl);
	await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
	const pending = new Map();
	ws.onmessage = ({ data }) => {
		const msg = JSON.parse(data);
		const call = pending.get(msg.id);
		pending.delete(msg.id);
		if (msg.error) call?.reject(new Error(msg.error.message));
		else call?.resolve(msg.result);
	};
	let id = 0;
	const send = (method, params = {}) =>
		new Promise((resolve, reject) => {
			pending.set(++id, { resolve, reject });
			ws.send(JSON.stringify({ id, method, params }));
		});
	/** Obsidian 안에서 함수를 실행한다. 바깥 변수는 인자로만 넘길 수 있다. */
	const ev = async (fn, ...args) => {
		const expression = `(${fn})(...${JSON.stringify(args)})`;
		const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
		if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
		return r.result.value;
	};
	return { send, ev };
}

async function runGroup(name) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "rof-e2e-"));
	const vault = path.join(root, "vault");
	const profile = path.join(root, "profile");
	for (const [file, text] of Object.entries(FILES)) {
		fs.mkdirSync(path.dirname(path.join(vault, file)), { recursive: true });
		fs.writeFileSync(path.join(vault, file), text);
	}
	for (const f of ["main.js", "manifest.json", "styles.css"]) {
		fs.copyFileSync(path.join(REPO, f), path.join(vault, PLUGIN_DIR, f));
	}
	fs.mkdirSync(profile);
	fs.writeFileSync(
		path.join(profile, "obsidian.json"),
		JSON.stringify({ vaults: { e2e0000000000000: { path: vault, ts: Date.now(), open: true } }, updateDisabled: true }),
	);

	const lines = [];
	let failed = 0;
	const check = (title, passed, info) => {
		if (!passed) failed++;
		lines.push(`  ${passed ? "✔" : "✖"} ${title}${!passed && info ? ` ${JSON.stringify(info)}` : ""}`);
	};

	const port = await freePort();
	const child = spawn(OBSIDIAN, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], { stdio: "ignore" });
	const exited = new Promise((resolve) => (child.once("exit", resolve), child.once("error", resolve)));
	let timer;
	try {
		const timeout = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error("시간 초과")), TIMEOUT_MS);
			child.once("error", reject);
		});
		const scenario = async () => {
			const { send, ev } = await connect(port);
			await send("Emulation.setFocusEmulationEnabled", { enabled: true });
			for (let i = 0; i < 40; i++) {
				if (await ev(() => !!window.app?.workspace?.layoutReady)) break;
				await sleep(500);
			}
			if (!(await ev(installHelpers))) throw new Error("플러그인이 켜지지 않았습니다");
			const note = path.join(vault, "보호/sub/note.md");
			const restore = async () => {
				fs.writeFileSync(note, NOTE);
				await sleep(800);
			};
			const unchanged = async () => {
				await sleep(2500); // Obsidian 의 자동 저장(2초)을 기다린다
				return fs.readFileSync(note, "utf8") === NOTE;
			};
			await GROUPS[name]({ send, ev, check, vault, note, restore, unchanged });
		};
		await Promise.race([scenario(), timeout]);
	} catch (e) {
		check(`중단됨: ${e.message.split("\n")[0]}`, false);
	} finally {
		clearTimeout(timer);
		child.kill();
		await Promise.race([exited, sleep(5000)]);
		fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
	console.log([`${name}`, ...lines].join("\n"));
	return failed;
}

const names = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(GROUPS);
const unknown = names.filter((n) => !GROUPS[n]);
if (unknown.length > 0) {
	console.error(`없는 그룹: ${unknown.join(", ")} (가능: ${Object.keys(GROUPS).join(", ")})`);
	process.exit(1);
}
const failed = (await Promise.all(names.map(runGroup))).reduce((a, b) => a + b, 0);
console.log(failed === 0 ? "\n모두 통과" : `\n${failed}개 실패`);
process.exit(failed === 0 ? 0 : 1);
