import {
	Component,
	debounce,
	getLinkpath,
	MarkdownView,
	Notice,
	Plugin,
	setIcon,
	setTooltip,
	TAbstractFile,
	TFile,
	TFolder,
	View,
	ViewState,
	WorkspaceLeaf,
} from "obsidian";
import { createEditorGuard } from "./editor-guard";
import { DEFAULT_SETTINGS, parseSettings, ReadOnlyFoldersSettings } from "./defaults";
import { HistoryEntry, HistoryKind, KIND_LABEL } from "./history";
import { isInside, normalizeFolders, remapPath } from "./paths";
import { HistoryModal, ReadOnlyFoldersSettingTab } from "./settings";

/** 같은 파일·같은 종류의 차단 알림을 반복해서 띄우지 않는 간격 */
const BLOCK_THROTTLE_MS = 1500;
/** 사후 감지 알림을 모아서 띄우는 간격 (동기화 등으로 여러 파일이 한꺼번에 바뀔 때) */
const DETECT_BATCH_MS = 1000;
const BLOCK_NOTICE_MS = 5000;
const DETECT_NOTICE_MS = 10000;
/** 폴더 이름 변경에 딸려 오는 하위 파일 rename 이벤트를 같은 변경으로 보는 시간 */
const FOLDER_RENAME_MS = 10000;

/** 노트가 닫혔는지 확인하기까지 기다리는 시간 (탭을 다른 창으로 옮기는 동안 잠깐 사라지는 것은 무시) */
const TEMP_EDIT_CHECK_MS = 300;
/** 임시 수정을 끝낸 직후 Obsidian 이 늦게 저장하는 내용을 '변경 감지'로 보지 않는 시간 (자동 저장 지연은 2초) */
const TEMP_EDIT_GRACE_MS = 5000;
/** 링크 업데이트가 끝난 뒤 늦게 오는 변경 이벤트를 기다리는 시간 */
const LINK_UPDATE_GRACE_MS = 2000;

/** 속성(Properties) 영역에서 가로챌 이벤트 */
const PROPERTY_EVENTS = [
	"mousedown",
	"click",
	"dblclick",
	"contextmenu",
	"focusin",
	"keydown",
	"beforeinput",
	"cut",
	"paste",
	"drop",
	"dragstart",
] as const;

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
	// Plugin 에 비공개 settingTab 필드가 있어 이름을 다르게 둔다.
	private rofTab: ReadOnlyFoldersSettingTab | null = null;
	private editorGuard = createEditorGuard(this);
	/** 창(document)별 DOM 이벤트. 팝아웃 창이 닫히면 함께 해제한다. */
	private domGuards = new Map<Document, Component>();
	private folderRenames: { from: string; to: string; time: number }[] = [];
	/** 아직 파일에 저장하지 않은 이력. 다른 기기에서 설정이 동기화돼 들어올 때 잃지 않으려고 따로 둔다. */
	private unsavedHistory: HistoryEntry[] = [];
	/** data.json 이 깨져 읽지 못한 상태. 사용자가 설정을 직접 바꾸기 전에는 덮어쓰지 않는다. */
	private dataUnreadable = false;

	/** 임시 수정을 허용한 노트 경로. 저장하지 않으므로 재시작하면 모두 다시 잠긴다. */
	private tempEdits = new Set<string>();
	/** 임시 수정이 끝난 노트와 그 시각 */
	private tempEditEnded = new Map<string, number>();
	/** Obsidian 이 링크를 고치는 중인 파일 경로 */
	private linkUpdating = new Set<string>();
	/** 링크가 업데이트됐지만 아직 요약 알림을 띄우지 않은 보호된 노트 */
	private linkUpdated = new Set<string>();
	/** 노트 상단의 임시 수정 버튼 (뷰 단위) */
	private lockButtons = new Map<MarkdownView, HTMLElement>();

	private requestSave = debounce(
		() => {
			if (!this.dataUnreadable) void this.saveSettings();
		},
		1000,
		true,
	);
	private requestApply = debounce(() => this.applyProtection(), 100, true);
	private requestTempEditCheck = debounce(() => this.endClosedTempEdits(), TEMP_EDIT_CHECK_MS, true);
	/** 여러 노트가 이어서 바뀌므로 잠잠해진 뒤 한 번만 알린다. */
	private requestLinkNotice = debounce(() => this.showLinkNotice(), DETECT_BATCH_MS, true);
	private requestTabRefresh = debounce(() => this.rofTab?.onHistoryChanged(), 200);

	async onload() {
		await this.loadSettings();

		this.rofTab = new ReadOnlyFoldersSettingTab(this.app, this);
		this.addSettingTab(this.rofTab);

		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("rof-status");
		this.statusEl.hide();
		this.registerDomEvent(this.statusEl, "click", () => {
			const file = this.app.workspace.getActiveFile();
			if (file) this.toggleTempEdit(file.path);
		});

		// 1) 열 때부터 읽기 모드로 + 편집 모드 전환 차단
		this.patchSetViewState();
		this.patchLinkUpdate();

		// 2) 다른 경로로 편집 모드가 된 경우 되돌리기
		this.registerEvent(this.app.workspace.on("file-open", () => this.enforceAll()));
		this.registerEvent(this.app.workspace.on("layout-change", () => this.enforceAll()));
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.enforceAll()));

		// 3) 편집기 안전망 (캔버스 노트 카드 등)
		this.registerEditorExtension(this.editorGuard.extension);

		// 4) 읽기 모드에서도 가능한 수정(체크박스, 속성) 차단
		this.addDomGuards(document);
		this.registerEvent(this.app.workspace.on("window-open", (_win, win) => this.addDomGuards(win.document)));
		this.registerEvent(this.app.workspace.on("window-close", (_win, win) => this.removeDomGuards(win.document)));

		this.addCommand({
			id: "toggle-temp-edit",
			name: "이 노트 임시 수정 켜기/끄기",
			checkCallback: (checking) => {
				const path = this.app.workspace.getActiveFile()?.path;
				if (!path || !this.isProtected(path) || !this.findNoteLeaf(path)) return false;
				if (!checking) this.toggleTempEdit(path);
				return true;
			},
		});
		this.addCommand({
			id: "open-history",
			name: "보호 이력 보기",
			callback: () => new HistoryModal(this.app, this).open(),
		});

		this.app.workspace.onLayoutReady(() => {
			// 플러그인을 켜기 전에 이미 열려 있던 팝아웃 창
			this.app.workspace.iterateAllLeaves((leaf) => this.addDomGuards(leaf.view.containerEl.ownerDocument));
			this.applyProtection();
			// 5) 사후 감지 (시작 시 색인 중 발생하는 create 이벤트를 피하려고 레이아웃 준비 후 등록)
			this.registerVaultEvents();
		});
	}

	onunload() {
		if (this.detectTimer !== null) window.clearTimeout(this.detectTimer);
		this.requestApply.cancel();
		this.requestTempEditCheck.cancel();
		this.requestLinkNotice.cancel();
		this.requestTabRefresh.cancel();
		this.requestSave.run();
		this.app.workspace.iterateAllLeaves((leaf) => leaf.view.containerEl.removeClass("rof-protected", "rof-temp-edit"));
		for (const button of this.lockButtons.values()) button.remove();
		this.lockButtons.clear();
	}

	// ───────────────────────── 설정 ─────────────────────────

	async loadSettings() {
		// 파일이 없으면 null, 있는데 JSON 이 깨졌으면 undefined
		const data: unknown = await this.loadData();
		this.dataUnreadable = data === undefined;
		if (this.dataUnreadable) {
			new Notice(
				"⚠️ Read-only Folders: 설정 파일(data.json)이 손상되어 보호 폴더 목록을 불러오지 못했습니다. " +
					"지금은 아무 폴더도 보호되지 않습니다. 파일을 복구하거나 설정에서 폴더를 다시 추가하세요.",
				0,
			);
		}
		this.settings = parseSettings(data);
		this.trimHistory();
	}

	async saveSettings() {
		this.dataUnreadable = false;
		this.unsavedHistory = [];
		await this.saveData(this.settings);
	}

	/** 동기화 등으로 data.json 이 밖에서 바뀐 경우. 다시 읽지 않으면 다음 이력 저장 때 옛 폴더 목록으로 덮어쓰게 된다. */
	async onExternalSettingsChange() {
		const data: unknown = await this.loadData();
		if (!data) return; // 삭제됐거나 아직 덜 써진 파일이면 지금 설정을 유지
		this.settings = parseSettings(data);
		this.settings.history.push(...this.unsavedHistory);
		this.trimHistory();
		this.dataUnreadable = false;
		this.applyProtection();
		this.rofTab?.refresh();
	}

	/** 보호 폴더 목록을 바꾸고 열린 노트와 편집기에 즉시 반영한 뒤 저장한다. */
	async setFolders(folders: string[]) {
		this.settings.folders = normalizeFolders(folders);
		this.applyProtection();
		await this.saveSettings();
	}

	private applyProtection() {
		this.enforceAll();
		this.editorGuard.refresh();
	}

	// ───────────────────────── 경로 판정 ─────────────────────────

	/** path 를 보호하는 폴더. 없으면 null */
	getProtectingFolder(path: string): string | null {
		for (const folder of this.settings.folders) {
			if (isInside(path, folder)) return folder;
		}
		return null;
	}

	/** 보호 폴더 안에 있는지 (임시 수정 중이어도 true) */
	isProtected(path: string): boolean {
		return this.getProtectingFolder(path) !== null;
	}

	/** 지금 수정을 막아야 하는지. 차단은 모두 이 값으로 판정한다. */
	isLocked(path: string): boolean {
		return this.isProtected(path) && !this.tempEdits.has(path);
	}

	// ───────────────────────── 임시 수정 ─────────────────────────

	toggleTempEdit(path: string) {
		if (this.tempEdits.has(path)) this.endTempEdit(path);
		else this.startTempEdit(path);
	}

	/** 노트 하나만 잠시 풀고 편집 모드로 바꾼다. 노트를 닫으면 자동으로 다시 잠긴다. */
	private startTempEdit(path: string) {
		const leaf = this.findNoteLeaf(path);
		if (!leaf || !this.isLocked(path)) return;
		this.tempEdits.add(path);
		this.addHistory({ time: Date.now(), kind: "temp-edit-start", path });
		this.applyProtection();
		const vs = leaf.getViewState();
		void leaf.setViewState({ ...vs, state: { ...vs.state, mode: "source" } }, { focus: true });
		new Notice(`🔓 임시 수정 중: ${basename(path)}\n노트를 닫거나 다른 노트로 이동하면 다시 잠깁니다.`);
	}

	private endTempEdit(path: string) {
		if (!this.tempEdits.delete(path)) return;
		this.tempEditEnded.set(path, Date.now());
		this.addHistory({ time: Date.now(), kind: "temp-edit-end", path });
		// 읽기 모드로 돌아가면서 Obsidian 이 편집하던 내용을 저장한다.
		this.applyProtection();
		new Notice(`🔒 다시 잠갔습니다: ${basename(path)}`);
	}

	/** 더 이상 어느 탭에도 열려 있지 않은 노트의 임시 수정을 끝낸다. */
	private endClosedTempEdits() {
		for (const path of [...this.tempEdits]) {
			if (!this.isProtected(path)) this.tempEdits.delete(path);
			else if (!this.findNoteLeaf(path)) this.endTempEdit(path);
		}
	}

	/** 임시 수정으로 생긴 변경인지 (끝낸 직후의 늦은 저장 포함) */
	private isTempEditChange(path: string): boolean {
		if (this.tempEdits.has(path)) return true;
		const ended = this.tempEditEnded.get(path);
		if (ended === undefined) return false;
		if (Date.now() - ended < TEMP_EDIT_GRACE_MS) return true;
		this.tempEditEnded.delete(path);
		return false;
	}

	/** 노트가 열린 탭. 여러 개면 마지막으로 쓰던 탭 */
	private findNoteLeaf(path: string): WorkspaceLeaf | null {
		const shows = (leaf: WorkspaceLeaf | null) => leaf?.view instanceof MarkdownView && leaf.view.file?.path === path;
		const recent = this.app.workspace.getMostRecentLeaf();
		if (shows(recent)) return recent;
		return this.app.workspace.getLeavesOfType("markdown").find(shows) ?? null;
	}

	/** 노트 상단의 임시 수정 버튼을 상태에 맞춘다. 보호된 노트에만 보인다. */
	private updateLockButton(view: MarkdownView, path: string | undefined) {
		let button = this.lockButtons.get(view);
		if (!path || !this.isProtected(path)) {
			button?.hide();
			return;
		}
		if (!button) {
			button = view.addAction("lock", "", () => {
				if (view.file) this.toggleTempEdit(view.file.path);
			});
			button.addClass("rof-lock-button");
			this.lockButtons.set(view, button);
			// 탭이 닫히면 뷰를 붙들고 있지 않는다.
			view.register(() => this.lockButtons.delete(view));
		}
		const locked = this.isLocked(path);
		setIcon(button, locked ? "lock" : "lock-open");
		setTooltip(button, locked ? "임시로 수정 허용" : "임시 수정 끝내고 다시 잠그기");
		button.toggleClass("is-active", !locked);
		button.show();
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
		if (!path || !this.isLocked(path) || state.mode === "preview") return viewState;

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
			const locked = !!path && this.isLocked(path);
			view.containerEl.toggleClass("rof-protected", locked);
			view.containerEl.toggleClass("rof-temp-edit", !!path && this.tempEdits.has(path));
			this.updateLockButton(view, path);
			if (!path || !locked) {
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
		if (this.tempEdits.size > 0) this.requestTempEditCheck();
	}

	private updateStatusBar() {
		if (!this.statusEl) return;
		const file = this.app.workspace.getActiveFile();
		const folder = file ? this.getProtectingFolder(file.path) : null;
		if (folder) {
			const path = file?.path ?? "";
			const locked = this.isLocked(path);
			const canToggle = this.findNoteLeaf(path) !== null;
			this.statusEl.setText(locked ? "🔒 읽기 전용" : "🔓 임시 수정 중");
			this.statusEl.toggleClass("mod-clickable", canToggle);
			const hint = canToggle ? (locked ? " (클릭하면 임시로 수정 허용)" : " (클릭하면 다시 잠금)") : "";
			this.statusEl.setAttribute("aria-label", `보호 폴더: ${folder}${hint}`);
			this.statusEl.show();
		} else {
			this.statusEl.hide();
		}
	}

	// ───────────────────────── 읽기 모드 내 수정 차단 ─────────────────────────

	private addDomGuards(doc: Document) {
		if (this.domGuards.has(doc)) return;
		const guards = this.addChild(new Component());
		this.domGuards.set(doc, guards);

		// 체크박스 (읽기 모드, 임베드, 캔버스 카드)
		guards.registerDomEvent(
			doc,
			"click",
			(evt) => {
				const target = targetElement(evt);
				if (!target?.matches(".task-list-item-checkbox")) return;
				const path = this.protectedPathOf(target);
				if (!path) return;
				stopEvent(evt);
				this.reportBlocked("checkbox-blocked", path);
			},
			{ capture: true },
		);

		for (const type of PROPERTY_EVENTS) {
			guards.registerDomEvent(doc, type, (evt) => this.guardProperty(evt), { capture: true });
		}
		guards.registerDomEvent(doc, "paste", (evt) => this.guardPropertyPaste(evt), { capture: true });
	}

	private removeDomGuards(doc: Document) {
		const guards = this.domGuards.get(doc);
		if (!guards) return;
		this.domGuards.delete(doc);
		this.removeChild(guards);
	}

	/** 속성(Properties): 링크 클릭과 접기/펴기 외의 조작은 모두 막는다. */
	private guardProperty(evt: Event) {
		const target = targetElement(evt);
		if (!target?.closest(".metadata-container")) return;
		// 제목줄은 접기/펴기만 하지만, 우클릭 메뉴에는 속성 추가·모두 지우기가 있다.
		if (target.closest(".metadata-properties-heading") && evt.type !== "contextmenu") return;
		// '파일 속성' 뷰를 열면 영역 자체가 포커스를 받는다. 편집이 아니므로 둔다.
		if (evt.type === "focusin" && target.matches(".metadata-container")) return;
		if (evt.type === "keydown" && !isEditingKey(evt as KeyboardEvent)) return;

		const path = this.protectedPathOf(target);
		if (!path) return;

		if (target.closest("a, .internal-link, .external-link")) {
			if (evt.type === "click") return;
			if (evt.type === "mousedown") {
				// 링크는 열리게 두되, 바깥 속성 칸으로 포커스가 옮겨가 차단 알림이 뜨는 것은 막는다.
				evt.preventDefault();
				return;
			}
		}

		stopEvent(evt);
		if (evt.type === "focusin") (target as HTMLElement).blur();
		if (evt.type !== "mousedown") this.reportBlocked("property-blocked", path);
	}

	/**
	 * 다른 노트에서 복사한 속성은 포커스가 어디에 있든 활성 탭의 노트에 붙여넣어진다.
	 * (Obsidian 이 window 의 paste 이벤트를 활성 뷰로 넘긴다)
	 */
	private guardPropertyPaste(evt: ClipboardEvent) {
		if (!evt.clipboardData?.types.includes("obsidian/properties")) return;
		if (targetElement(evt)?.closest("input, textarea, [contenteditable='true']")) return;
		const path = fileOfView(this.app.workspace.getActiveViewOfType(View))?.path;
		if (!path || !this.isLocked(path)) return;
		stopEvent(evt);
		this.reportBlocked("property-blocked", path);
	}

	/** 요소가 잠긴 노트에 속하면 그 경로 */
	private protectedPathOf(el: Element): string | null {
		const path = this.findFileOfElement(el);
		return path && this.isLocked(path) ? path : null;
	}

	/** DOM 요소가 속한 노트 경로를 찾는다. (임베드 > 캔버스 카드 > 탭 순) */
	private findFileOfElement(el: Element): string | null {
		const hosts: View[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view.containerEl.contains(el)) hosts.push(leaf.view);
		});
		const host = hosts[0];
		// MarkdownView, 캔버스, 사이드바 '파일 속성' 뷰 등은 모두 file 을 가진다.
		let path = fileOfView(host)?.path ?? null;

		// 캔버스의 노트 카드 (비공개 API — 없으면 건너뜀)
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const canvas = (host as any)?.canvas;
		if (canvas?.nodes instanceof Map) {
			for (const node of canvas.nodes.values()) {
				if (node?.nodeEl?.contains(el) && node.file?.path) path = node.file.path as string;
			}
		}

		// ![[노트]] 임베드. 겹친 임베드의 링크는 바로 바깥 노트를 기준으로 풀어야 하므로 바깥쪽부터 따라간다.
		const embeds: string[] = [];
		for (let e = el.closest(".internal-embed[src]"); e; e = e.parentElement?.closest(".internal-embed[src]") ?? null) {
			embeds.unshift(e.getAttribute("src") ?? "");
		}
		for (const src of embeds) {
			const dest = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(src), path ?? "");
			if (dest) path = dest.path;
		}
		return path;
	}

	// ───────────────────────── 사후 감지 ─────────────────────────

	/**
	 * 다른 노트의 이름이 바뀌어 Obsidian 이 링크를 고칠 때, 대상 파일을 미리 알아 둔다.
	 * (비공개 API — 없으면 일반 변경으로 감지되어 알림이 뜬다)
	 */
	private patchLinkUpdate() {
		type LinkUpdater = { updateInternalLinks?: (updates: Map<string, unknown>) => Promise<void> };
		const cache = this.app.metadataCache as unknown as LinkUpdater;
		const original = cache.updateInternalLinks;
		if (typeof original !== "function") return;
		const pending = this.linkUpdating;
		let enabled = true;
		const patched = async function (this: LinkUpdater, updates: Map<string, unknown>) {
			if (!enabled) return original.call(this, updates);
			const paths = [...updates.keys()];
			for (const path of paths) pending.add(path);
			try {
				await original.call(this, updates);
			} finally {
				window.setTimeout(() => paths.forEach((path) => pending.delete(path)), LINK_UPDATE_GRACE_MS);
			}
		};
		const wasOwn = Object.prototype.hasOwnProperty.call(cache, "updateInternalLinks");
		cache.updateInternalLinks = patched;
		this.register(() => {
			enabled = false;
			if (cache.updateInternalLinks !== patched) return;
			if (wasOwn) cache.updateInternalLinks = original;
			else delete cache.updateInternalLinks;
		});
	}

	private registerVaultEvents() {
		const { vault } = this.app;
		this.registerEvent(
			vault.on("modify", (file) => {
				const byLinkUpdate = this.linkUpdating.delete(file.path);
				if (!this.isProtected(file.path) || this.isTempEditChange(file.path)) return;
				if (byLinkUpdate) this.reportLinkUpdated(file.path);
				else this.reportDetected("modified", file.path);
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
			vault.on("rename", (file, oldPath) => this.onRename(file, oldPath)),
		);
	}

	private onRename(file: TAbstractFile, oldPath: string) {
		// 열린 노트의 경로가 바뀌었을 수 있다. 하위 파일 이벤트까지 끝난 뒤 한 번만 다시 판정한다.
		this.requestApply();
		if (this.tempEdits.delete(oldPath)) this.tempEdits.add(file.path);
		// 폴더 이름을 바꾸면 폴더 다음에 하위 항목마다 이벤트가 온다. 폴더 한 건만 남긴다.
		if (this.isPartOfFolderRename(file.path, oldPath)) return;

		const wasProtected = this.isProtected(oldPath);
		if (file instanceof TFolder) {
			this.folderRenames.push({ from: oldPath, to: file.path, time: Date.now() });

			// 보호 폴더 자신이나 그 상위 폴더가 바뀌면 보호가 풀리지 않게 설정의 경로도 따라간다.
			const moved = this.settings.folders.filter((f) => isInside(f, oldPath));
			if (moved.length > 0) {
				const next = this.settings.folders.map((f) => remapPath(f, oldPath, file.path) ?? f);
				this.setFolders(next).catch((e) => console.error("[read-only-folders]", e));
				this.rofTab?.refresh();
				for (const from of moved) {
					const to = remapPath(from, oldPath, file.path) ?? from;
					this.reportDetected("renamed", to, `이전 경로: ${from} — 보호 폴더 설정도 새 경로로 바꿨습니다.`);
				}
				return;
			}
		}

		if (wasProtected) {
			this.reportDetected("renamed", file.path, `이전 경로: ${oldPath}`);
		} else if (this.isProtected(file.path)) {
			this.reportDetected("moved-in", file.path, `이전 경로: ${oldPath}`);
		}
	}

	private isPartOfFolderRename(path: string, oldPath: string): boolean {
		const now = Date.now();
		this.folderRenames = this.folderRenames.filter((r) => now - r.time < FOLDER_RENAME_MS);
		const parent = this.folderRenames.find((r) => oldPath !== r.from && remapPath(oldPath, r.from, r.to) === path);
		if (!parent) return false;
		parent.time = now;
		return true;
	}

	// ───────────────────────── 알림 · 이력 ─────────────────────────

	/** 사전 차단: 즉시 알림 (같은 파일·종류는 잠시 묶음) */
	reportBlocked(kind: HistoryKind, path: string) {
		const key = `${kind}:${path}`;
		const now = Date.now();
		const last = this.lastBlockNotice.get(key) ?? 0;
		if (now - last < BLOCK_THROTTLE_MS) return;
		for (const [k, t] of this.lastBlockNotice) {
			if (now - t >= BLOCK_THROTTLE_MS) this.lastBlockNotice.delete(k);
		}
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
				text: "외부 앱, 동기화, 다른 플러그인 등으로 바뀌었을 수 있습니다. 클릭하면 이력을 엽니다.",
			});
		});
		this.showHistoryNotice(frag, "rof-notice-detect");
	}

	/** 링크 자동 업데이트는 정상 동작이므로 경고하지 않고, 이력에 남긴 뒤 몇 개인지만 모아서 알린다. */
	private reportLinkUpdated(path: string) {
		this.addHistory({ time: Date.now(), kind: "link-updated", path });
		this.linkUpdated.add(path);
		this.requestLinkNotice();
	}

	private showLinkNotice() {
		const count = this.linkUpdated.size;
		this.linkUpdated.clear();
		if (count === 0) return;
		const frag = createFragment((f) => {
			f.createDiv({ cls: "rof-notice-title", text: `🔗 보호된 노트 ${count}개의 링크가 자동 업데이트되었습니다` });
			f.createDiv({ cls: "rof-notice-sub", text: "연결된 노트의 이름이나 위치가 바뀌었습니다. 클릭하면 이력을 엽니다." });
		});
		this.showHistoryNotice(frag, "rof-notice-link");
	}

	/** 클릭하면 이력 창이 열리는 알림 */
	private showHistoryNotice(frag: DocumentFragment, cls: string) {
		const notice = this.showNotice(frag, DETECT_NOTICE_MS, cls);
		noticeEl(notice).addEventListener("click", () => new HistoryModal(this.app, this).open());
	}

	private showNotice(frag: DocumentFragment, duration: number, cls: string): Notice {
		const notice = new Notice(frag, duration);
		noticeEl(notice).addClass("rof-notice", cls);
		return notice;
	}

	private addHistory(entry: HistoryEntry) {
		this.settings.history.push(entry);
		this.unsavedHistory.push(entry);
		this.trimHistory();
		this.requestSave();
		this.requestTabRefresh();
	}

	trimHistory() {
		const over = this.settings.history.length - this.settings.historyLimit;
		if (over > 0) this.settings.history.splice(0, over);
	}

	async clearHistory() {
		this.settings.history = [];
		await this.saveSettings();
		this.rofTab?.onHistoryChanged();
	}
}

/** 이벤트 대상 요소. 팝아웃 창의 요소와 SVG 아이콘도 잡아야 해서 instanceof HTMLElement 를 쓰지 않는다. */
function targetElement(evt: Event): Element | null {
	const node = evt.target as Node | null;
	return node?.nodeType === 1 /* ELEMENT_NODE */ ? (node as Element) : null;
}

/** 이동·복사 같은 단축키가 아니라 속성을 바꿀 수 있는 키인지 */
function isEditingKey(evt: KeyboardEvent): boolean {
	if (evt.key === "Backspace" || evt.key === "Delete") return true;
	if (evt.metaKey || evt.ctrlKey) return false;
	return !["Tab", "Escape", "Shift", "Alt", "Meta", "Control", "CapsLock"].includes(evt.key);
}

function stopEvent(evt: Event) {
	evt.preventDefault();
	evt.stopImmediatePropagation();
}

function fileOfView(view: View | null | undefined): TFile | null {
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const file = (view as any)?.file;
	return file instanceof TFile ? file : null;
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
