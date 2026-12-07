import {
	debounce,
	getLinkpath,
	MarkdownView,
	Notice,
	Plugin,
	TAbstractFile,
	TFile,
	TFolder,
	View,
	ViewState,
	WorkspaceLeaf,
} from "obsidian";
import { createEditorGuard, refreshGuardEffect } from "./editor-guard";
import { EditorView } from "@codemirror/view";
import { clampLimit, DEFAULT_SETTINGS, ReadOnlyFoldersSettings } from "./defaults";
import { HistoryEntry, HistoryKind, KIND_LABEL } from "./history";
import { HistoryModal, ReadOnlyFoldersSettingTab } from "./settings";


/** 같은 파일·같은 종류의 차단 알림을 반복해서 띄우지 않는 간격 */
const BLOCK_THROTTLE_MS = 1500;
/** 사후 감지 알림을 모아서 띄우는 간격 (동기화 등으로 여러 파일이 한꺼번에 바뀔 때) */
const DETECT_BATCH_MS = 1000;
const BLOCK_NOTICE_MS = 5000;
const DETECT_NOTICE_MS = 10000;

const BLOCK_MESSAGE: Partial<Record<HistoryKind, string>> = {
	"edit-blocked": "읽기 모드로만 열 수 있습니다.",
	"editor-blocked": "내용을 편집할 수 없습니다.",
	"checkbox-blocked": "체크박스를 바꿀 수 없습니다.",
	"property-blocked": "속성을 바꿀 수 없습니다.",
};

const DETECT_TITLE: Partial<Record<HistoryKind, string>> = {
	modified: "보호된 노트가 변경되었습니다",
	renamed: "보호된 노트의 이름이 바뀌었거나 이동되었습니다",
	"moved-in": "보호 폴더로 파일이 이동되었습니다",
	deleted: "보호된 노트가 삭제되었습니다",
	created: "보호 폴더에 새 파일이 생겼습니다",
};

export default class ReadOnlyFoldersPlugin extends Plugin {
	settings: ReadOnlyFoldersSettings = { ...DEFAULT_SETTINGS };

	private statusEl: HTMLElement | null = null;
	/** 마지막으로 읽기 모드로 확인한 파일 경로 (뷰 단위). 편집 모드로 바뀌면 사용자 전환으로 본다. */
	private previewSeen = new WeakMap<MarkdownView, string>();
	private lastBlockNotice = new Map<string, number>();
	private pendingDetect: HistoryEntry[] = [];
	private detectTimer: number | null = null;
	private settingTab: ReadOnlyFoldersSettingTab | null = null;

	private requestSave = debounce(() => void this.saveData(this.settings), 1000, true);

	async onload() {
		await this.loadSettings();

		this.settingTab = new ReadOnlyFoldersSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("rof-status");
		this.statusEl.hide();

		// 1) 열 때부터 읽기 모드로 + 편집 모드 전환 차단
		this.patchSetViewState();

		// 2) 다른 경로로 편집 모드가 된 경우 되돌리기
		this.registerEvent(this.app.workspace.on("file-open", () => this.enforceAll()));
		this.registerEvent(this.app.workspace.on("layout-change", () => this.enforceAll()));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.enforceAll()));

		// 3) 편집기 안전망 (캔버스 노트 카드 등)
		this.registerEditorExtension(createEditorGuard(this));

		// 4) 읽기 모드에서도 가능한 수정(체크박스, 속성) 차단
		this.registerDomGuards(document);
		this.registerEvent(
			this.app.workspace.on("window-open", (_win, window) => this.registerDomGuards(window.document)),
		);

		this.addCommand({
			id: "open-history",
			name: "보호 이력 보기",
			callback: () => new HistoryModal(this.app, this).open(),
		});

		this.app.workspace.onLayoutReady(() => {
			this.enforceAll();
			// 5) 사후 감지 (시작 시 색인 중 발생하는 create 이벤트를 피하려고 레이아웃 준비 후 등록)
			this.registerVaultEvents();
		});
	}

	onunload() {
		if (this.detectTimer !== null) window.clearTimeout(this.detectTimer);
		this.requestSave.run();
		this.app.workspace.iterateAllLeaves((leaf) => leaf.view.containerEl.removeClass("rof-protected"));
	}

	// ───────────────────────── 설정 ─────────────────────────

	async loadSettings() {
		const data = (await this.loadData()) as Partial<ReadOnlyFoldersSettings> | null;
		this.settings = {
			folders: Array.isArray(data?.folders) ? data.folders : [],
			historyLimit: clampLimit(data?.historyLimit ?? DEFAULT_SETTINGS.historyLimit),
			history: Array.isArray(data?.history) ? data.history : [],
		};
		this.trimHistory();
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	/** 보호 폴더 목록이 바뀐 뒤 호출: 열린 노트와 편집기에 즉시 반영 */
	async onFoldersChanged() {
		await this.saveSettings();
		this.enforceAll();
		// 열린 편집기의 입력 차단 여부 다시 판정
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!(leaf.view instanceof MarkdownView)) return;
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const cm = (leaf.view.editor as any)?.cm;
			if (cm instanceof EditorView) cm.dispatch({ effects: refreshGuardEffect.of(null) });
		});
	}

	// ───────────────────────── 경로 판정 ─────────────────────────

	/** path 를 보호하는 폴더. 없으면 null */
	getProtectingFolder(path: string): string | null {
		for (const folder of this.settings.folders) {
			if (path === folder || path.startsWith(folder + "/")) return folder;
		}
		return null;
	}

	isProtected(path: string): boolean {
		return this.getProtectingFolder(path) !== null;
	}

	// ───────────────────────── 읽기 모드 강제 ─────────────────────────

	/**
	 * Obsidian 은 노트 열기, Cmd+E, 보기 전환 버튼, 뒤로/앞으로 이동을 모두 WorkspaceLeaf.setViewState 로 처리한다.
	 * 여기서 보호된 노트의 mode 를 'preview' 로 바꿔치기하면 편집 화면이 한 번도 뜨지 않는다.
	 */
	private patchSetViewState() {
		const proto = WorkspaceLeaf.prototype;
		const original = proto.setViewState;
		let enabled = true;
		const plugin = this;
		const patched = function (this: WorkspaceLeaf, viewState: ViewState, eState?: unknown) {
			if (enabled) {
				try {
					viewState = plugin.interceptViewState(this, viewState);
				} catch (e) {
					console.error("[read-only-folders]", e);
				}
			}
			return original.call(this, viewState, eState);
		};
		proto.setViewState = patched;
		this.register(() => {
			enabled = false; // 다른 플러그인이 뒤에 덧씌운 경우에도 안전하게 비활성
			if (proto.setViewState === patched) proto.setViewState = original;
		});
	}

	private interceptViewState(leaf: WorkspaceLeaf, viewState: ViewState): ViewState {
		if (viewState?.type !== "markdown") return viewState;
		const state = viewState.state ?? {};
		const path = typeof state.file === "string" ? state.file : null;
		if (!path || !this.isProtected(path) || state.mode === "preview") return viewState;

		// 같은 노트를 읽기 모드로 보던 중에 편집 모드를 요청 = 사용자가 전환을 시도
		const view = leaf.view;
		if (
			state.mode === "source" &&
			view instanceof MarkdownView &&
			view.file?.path === path &&
			view.getMode() === "preview"
		) {
			this.reportBlocked("edit-blocked", path);
		}
		return { ...viewState, state: { ...state, mode: "preview" } };
	}

	/** 열린 모든 노트를 검사해 보호된 노트가 편집 모드면 읽기 모드로 되돌린다. */
	enforceAll() {
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) return;
			const path = view.file?.path;
			const isProt = !!path && this.isProtected(path);
			view.containerEl.toggleClass("rof-protected", isProt);
			if (!path || !isProt) {
				this.previewSeen.delete(view);
				return;
			}
			if (view.getMode() === "preview") {
				this.previewSeen.set(view, path);
				return;
			}
			if (this.previewSeen.get(view) === path) this.reportBlocked("edit-blocked", path);
			const vs = leaf.getViewState();
			void leaf.setViewState({ ...vs, state: { ...vs.state, mode: "preview" } });
		});
		this.updateStatusBar();
	}

	private updateStatusBar() {
		if (!this.statusEl) return;
		const file = this.app.workspace.getActiveFile();
		const folder = file ? this.getProtectingFolder(file.path) : null;
		if (folder) {
			this.statusEl.setText("🔒 읽기 전용");
			this.statusEl.setAttribute("aria-label", `보호 폴더: ${folder}`);
			this.statusEl.show();
		} else {
			this.statusEl.hide();
		}
	}

	// ───────────────────────── 읽기 모드 내 수정 차단 ─────────────────────────

	private registerDomGuards(doc: Document) {
		/** 보호된 노트에 속한 요소면 이벤트를 막고 경로를 돌려준다. */
		const guard = (evt: Event, target: HTMLElement): string | null => {
			const path = this.findFileOfElement(target);
			if (!path || !this.isProtected(path)) return null;
			evt.preventDefault();
			evt.stopImmediatePropagation();
			return path;
		};

		// 체크박스 (읽기 모드, 임베드, 캔버스 카드)
		this.registerDomEvent(
			doc,
			"click",
			(evt) => {
				const target = evt.target;
				if (!(target instanceof HTMLElement) || !target.matches(".task-list-item-checkbox")) return;
				const path = guard(evt, target);
				if (path) this.reportBlocked("checkbox-blocked", path);
			},
			{ capture: true },
		);

		// 속성(Properties): 링크 클릭과 접기/펴기 외의 조작은 모두 막는다.
		const propertyGuard = (evt: Event) => {
			const target = evt.target;
			if (!(target instanceof HTMLElement)) return;
			if (!target.closest(".metadata-container")) return;
			if (target.closest("a, .internal-link, .external-link, .metadata-properties-heading")) return;
			const path = guard(evt, target);
			if (!path) return;
			if (evt.type === "focusin") target.blur();
			if (evt.type !== "mousedown") this.reportBlocked("property-blocked", path);
		};
		for (const type of ["mousedown", "click", "focusin", "beforeinput", "paste", "drop", "dragstart"] as const) {
			this.registerDomEvent(doc, type, propertyGuard, { capture: true });
		}
	}

	/** DOM 요소가 속한 노트 경로를 찾는다. (임베드 > 캔버스 카드 > 탭 순) */
	private findFileOfElement(el: HTMLElement): string | null {
		let hostView: View | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!hostView && leaf.view.containerEl.contains(el)) hostView = leaf.view;
		});
		// MarkdownView, 캔버스, 사이드바 '파일 속성' 뷰 등은 모두 file 을 가진다.
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const viewFile = (hostView as any)?.file;
		const hostPath: string | null = viewFile instanceof TFile ? viewFile.path : null;

		// ![[노트]] 임베드
		const embed = el.closest(".internal-embed");
		const src = embed?.getAttribute("src");
		if (src) {
			const dest = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(src), hostPath ?? "");
			if (dest) return dest.path;
		}

		// 캔버스의 노트 카드 (비공개 API — 없으면 건너뜀)
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const canvas = (hostView as any)?.canvas;
		if (canvas?.nodes instanceof Map) {
			for (const node of canvas.nodes.values()) {
				if (node?.nodeEl?.contains(el) && node.file?.path) return node.file.path as string;
			}
		}

		return hostPath;
	}

	// ───────────────────────── 사후 감지 ─────────────────────────

	private registerVaultEvents() {
		const { vault } = this.app;
		this.registerEvent(
			vault.on("modify", (file) => {
				if (this.isProtected(file.path)) this.reportDetected("modified", file.path);
			}),
		);
		this.registerEvent(
			vault.on("delete", (file) => {
				if (this.isProtected(file.path)) this.reportDetected("deleted", file.path, folderNote(file));
			}),
		);
		this.registerEvent(
			vault.on("create", (file) => {
				if (this.isProtected(file.path)) this.reportDetected("created", file.path, folderNote(file));
			}),
		);
		this.registerEvent(
			vault.on("rename", (file, oldPath) => {
				if (this.isProtected(oldPath)) {
					let detail = `이전 경로: ${oldPath}`;
					if (file instanceof TFolder && this.settings.folders.includes(oldPath)) {
						detail += " — 보호 폴더 자체의 이름이 바뀌어 설정의 경로가 더 이상 맞지 않습니다. 설정을 확인하세요.";
					}
					this.reportDetected("renamed", file.path, detail);
				} else if (this.isProtected(file.path)) {
					this.reportDetected("moved-in", file.path, `이전 경로: ${oldPath}`);
				}
			}),
		);
	}

	// ───────────────────────── 알림 · 이력 ─────────────────────────

	/** 사전 차단: 즉시 알림 (같은 파일·종류는 잠시 묶음) */
	reportBlocked(kind: HistoryKind, path: string) {
		const key = `${kind}:${path}`;
		const now = Date.now();
		const last = this.lastBlockNotice.get(key) ?? 0;
		if (now - last < BLOCK_THROTTLE_MS) return;
		this.lastBlockNotice.set(key, now);

		this.addHistory({ time: now, kind, path });

		const frag = createFragment((f) => {
			f.createDiv({ cls: "rof-notice-title", text: "🔒 수정이 금지된 노트입니다" });
			f.createDiv({ text: `${basename(path)} — ${BLOCK_MESSAGE[kind] ?? ""}` });
			f.createDiv({ cls: "rof-notice-sub", text: `보호 폴더: ${this.getProtectingFolder(path) ?? "-"}` });
		});
		this.showNotice(frag, BLOCK_NOTICE_MS, "rof-notice-block");
	}

	/** 사후 감지: 이력은 즉시, 알림은 모아서 */
	reportDetected(kind: HistoryKind, path: string, detail?: string) {
		const entry: HistoryEntry = { time: Date.now(), kind, path, detail };
		this.addHistory(entry);
		this.pendingDetect.push(entry);
		if (this.detectTimer === null) {
			this.detectTimer = window.setTimeout(() => this.flushDetectNotice(), DETECT_BATCH_MS);
		}
	}

	private flushDetectNotice() {
		this.detectTimer = null;
		const entries = this.pendingDetect;
		this.pendingDetect = [];
		if (entries.length === 0) return;

		const frag = createFragment((f) => {
			if (entries.length === 1) {
				const e = entries[0];
				f.createDiv({ cls: "rof-notice-title", text: `⚠️ ${DETECT_TITLE[e.kind] ?? KIND_LABEL[e.kind]}` });
				f.createDiv({ text: e.path });
				if (e.detail) f.createDiv({ cls: "rof-notice-sub", text: e.detail });
			} else {
				f.createDiv({ cls: "rof-notice-title", text: `⚠️ 보호된 파일 ${entries.length}건이 변경되었습니다` });
				const counts = new Map<HistoryKind, number>();
				for (const e of entries) counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
				f.createDiv({
					text: [...counts].map(([k, n]) => `${KIND_LABEL[k]} ${n}`).join(", "),
				});
			}
			f.createDiv({
				cls: "rof-notice-sub",
				text: "외부 앱, 동기화, 다른 플러그인, 링크 자동 업데이트 등으로 바뀌었을 수 있습니다. 클릭하면 이력을 엽니다.",
			});
		});
		const notice = this.showNotice(frag, DETECT_NOTICE_MS, "rof-notice-detect");
		noticeEl(notice).addEventListener("click", () => new HistoryModal(this.app, this).open());
	}

	private showNotice(frag: DocumentFragment, duration: number, cls: string): Notice {
		const notice = new Notice(frag, duration);
		noticeEl(notice).addClass("rof-notice", cls);
		return notice;
	}

	private addHistory(entry: HistoryEntry) {
		this.settings.history.push(entry);
		this.trimHistory();
		this.requestSave();
		this.settingTab?.onHistoryChanged();
	}

	trimHistory() {
		const over = this.settings.history.length - this.settings.historyLimit;
		if (over > 0) this.settings.history.splice(0, over);
	}

	async clearHistory() {
		this.settings.history = [];
		await this.saveSettings();
		this.settingTab?.onHistoryChanged();
	}
}


function basename(path: string): string {
	return path.split("/").pop() ?? path;
}

function folderNote(file: TAbstractFile): string | undefined {
	return file instanceof TFolder ? "폴더" : undefined;
}

function noticeEl(notice: Notice): HTMLElement {
	// containerEl 은 1.8 이후 API. 이전 버전은 noticeEl.
	const n = notice as Notice & { containerEl?: HTMLElement };
	return n.containerEl ?? n.noticeEl;
}
