import {
	App,
	debounce,
	FileSystemAdapter,
	Modal,
	moment,
	normalizePath,
	Notice,
	PluginSettingTab,
	Setting,
	TFile,
	TFolder,
} from "obsidian";
import { HistoryEntry, isBlockedKind, KIND_LABEL } from "./history";
import type ReadOnlyFoldersPlugin from "./main";
import { clampLimit, HISTORY_LIMIT_MAX, HISTORY_LIMIT_MIN } from "./defaults";
import { isInside } from "./paths";
import { FolderSuggest } from "./suggest";

const RECENT_IN_SETTINGS = 20;
/** 이력 창에 한 번에 그리는 최대 행 수. 이력은 10만 건까지 쌓일 수 있어 전부 그리면 창이 멈춘다. */
const MAX_ROWS = 500;
const TIME_FORMAT = "YYYY-MM-DD HH:mm:ss";

export class ReadOnlyFoldersSettingTab extends PluginSettingTab {
	private historyEl: HTMLElement | null = null;
	private historyCountEl: HTMLElement | null = null;

	constructor(
		app: App,
		private plugin: ReadOnlyFoldersPlugin,
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		// ── 보호 폴더 ──
		new Setting(containerEl).setName("보호 폴더").setHeading();
		containerEl.createEl("p", {
			cls: "setting-item-description",
			text:
				"이 폴더와 모든 하위 폴더의 노트는 읽기 모드로만 열리고, 편집 모드로 바꾸거나 체크박스·속성을 바꾸면 막힙니다. " +
				"잠깐 고쳐야 할 때는 노트 상단의 자물쇠 버튼으로 그 노트만 임시로 풀 수 있습니다. " +
				"Obsidian 밖(외부 앱, 동기화)이나 다른 플러그인이 바꾼 경우는 막을 수 없어 대신 알림과 이력을 남깁니다.",
		});

		let inputEl: HTMLInputElement;
		const add = async () => {
			if (await this.addFolder(inputEl.value)) {
				inputEl.value = "";
				this.display();
			}
		};
		new Setting(containerEl)
			.setName("폴더 추가")
			.setDesc("경로 일부를 입력하면 맞는 폴더가 나옵니다. 경로를 붙여넣어도 됩니다 (절대 경로도 가능).")
			.addText((text) => {
				inputEl = text.inputEl;
				text.setPlaceholder("예: 아카이브/2024");
				inputEl.addClass("rof-folder-input");
				new FolderSuggest(this.app, inputEl, () => void add());
				inputEl.addEventListener("keydown", (evt) => {
					if (evt.key === "Enter" && !evt.isComposing && !evt.defaultPrevented) {
						evt.preventDefault();
						void add();
					}
				});
			})
			.addButton((btn) => btn.setButtonText("추가").setCta().onClick(() => void add()));

		if (this.plugin.settings.folders.length === 0) {
			containerEl.createEl("p", { cls: "rof-empty", text: "보호 중인 폴더가 없습니다." });
		}
		for (const folder of this.plugin.settings.folders) {
			const abs = this.app.vault.getAbstractFileByPath(folder);
			const setting = new Setting(containerEl).setName(`🔒 ${folder}`);
			if (abs instanceof TFolder) {
				setting.setDesc(`하위 폴더 포함 · 파일 ${countFiles(abs)}개`);
			} else {
				setting.setDesc("⚠️ 이 폴더가 없습니다. (이름이 바뀌었거나 삭제됨)");
				setting.descEl.addClass("mod-warning");
			}
			setting.addExtraButton((btn) =>
				btn
					.setIcon("trash-2")
					.setTooltip("보호 해제")
					.onClick(async () => {
						await this.plugin.setFolders(this.plugin.settings.folders.filter((f) => f !== folder));
						this.display();
					}),
			);
		}

		// ── 이력 ──
		new Setting(containerEl).setName("이력").setHeading();
		new Setting(containerEl)
			.setName("보관할 이력 수")
			.setDesc(`차단·감지 이력을 최근 몇 건까지 남길지 정합니다. 오래된 것부터 지워집니다. (${HISTORY_LIMIT_MIN}~${HISTORY_LIMIT_MAX})`)
			.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.min = String(HISTORY_LIMIT_MIN);
				text.inputEl.max = String(HISTORY_LIMIT_MAX);
				text.setValue(String(this.plugin.settings.historyLimit));
				text.inputEl.addEventListener("change", async () => {
					const limit = clampLimit(Number(text.getValue()));
					text.setValue(String(limit));
					this.plugin.settings.historyLimit = limit;
					this.plugin.trimHistory();
					await this.plugin.saveSettings();
					this.onHistoryChanged();
				});
			});

		const actions = new Setting(containerEl).setName("이력 보기");
		this.historyCountEl = actions.descEl;
		actions
			.addButton((btn) =>
				btn.setButtonText("전체 이력 열기").onClick(() => new HistoryModal(this.app, this.plugin).open()),
			)
			.addButton((btn) =>
				btn
					.setButtonText("이력 비우기")
					.setWarning()
					.onClick(async () => {
						if (!window.confirm("이력을 모두 지울까요?")) return;
						await this.plugin.clearHistory();
					}),
			);

		containerEl.createEl("div", { cls: "setting-item-description", text: `최근 ${RECENT_IN_SETTINGS}건` });
		this.historyEl = containerEl.createDiv();
		this.onHistoryChanged();
	}

	hide(): void {
		this.historyEl = null;
		this.historyCountEl = null;
	}

	/** 보호 폴더 목록이 화면 밖에서 바뀌었을 때, 설정 화면이 열려 있으면 다시 그린다. */
	refresh() {
		if (this.historyEl) this.display();
	}

	/** 이력이 바뀌면 설정 화면의 최근 이력을 다시 그린다. */
	onHistoryChanged() {
		const history = this.plugin.settings.history;
		this.historyCountEl?.setText(`저장된 이력 ${history.length}건 / 최대 ${this.plugin.settings.historyLimit}건`);
		if (!this.historyEl) return;
		renderHistoryTable(this.app, this.historyEl, history.slice(-RECENT_IN_SETTINGS).reverse());
	}

	/** 입력을 vault 기준 폴더 경로로 바꿔 추가한다. 성공하면 true */
	private async addFolder(raw: string): Promise<boolean> {
		const path = toVaultPath(this.app, raw);
		if (path === null) {
			new Notice("폴더 경로를 입력하세요.");
			return false;
		}
		if (path === "") {
			new Notice("vault 전체는 보호 폴더로 정할 수 없습니다. 하위 폴더를 고르세요.");
			return false;
		}
		const abs = this.app.vault.getAbstractFileByPath(path);
		if (!abs) {
			new Notice(`폴더를 찾을 수 없습니다: ${path}`);
			return false;
		}
		if (!(abs instanceof TFolder)) {
			new Notice(`폴더가 아니라 파일입니다: ${path}`);
			return false;
		}
		const { folders } = this.plugin.settings;
		if (folders.includes(path)) {
			new Notice(`이미 보호 중인 폴더입니다: ${path}`);
			return false;
		}
		const parent = this.plugin.getProtectingFolder(path);
		if (parent) {
			new Notice(`상위 폴더 "${parent}"가 이미 보호 중이라 추가할 필요가 없습니다.`);
			return false;
		}
		// 새 폴더의 하위 폴더로 이미 등록된 것은 정리
		const children = folders.filter((f) => isInside(f, path));
		await this.plugin.setFolders([...folders, path]);
		new Notice(
			children.length > 0
				? `🔒 보호 폴더 추가: ${path} (하위 폴더 ${children.length}개는 통합됨)`
				: `🔒 보호 폴더 추가: ${path}`,
		);
		return true;
	}
}

/** 붙여넣은 경로(따옴표, 절대 경로, 앞뒤 슬래시 포함)를 vault 기준 경로로 바꾼다. 빈 입력이면 null */
function toVaultPath(app: App, raw: string): string | null {
	// Finder 에서 복사한 한글 경로는 자모가 분리된 형태(NFD)일 수 있어 비교 전에 NFC 로 맞춘다.
	let p = raw.normalize("NFC").trim().replace(/^["']|["']$/g, "").trim();
	if (!p) return null;
	p = p.replace(/\\/g, "/");
	const adapter = app.vault.adapter;
	if (adapter instanceof FileSystemAdapter) {
		const base = adapter.getBasePath().normalize("NFC").replace(/\\/g, "/").replace(/\/+$/, "");
		if (p === base) return "";
		if (p.startsWith(base + "/")) p = p.slice(base.length + 1);
	}
	p = normalizePath(p).replace(/^\/+|\/+$/g, "");
	return p === "/" ? "" : p;
}

function countFiles(folder: TFolder): number {
	let n = 0;
	for (const child of folder.children) n += child instanceof TFolder ? countFiles(child) : 1;
	return n;
}

/** 이력 표 그리기 (entries 는 표시 순서대로) */
function renderHistoryTable(app: App, el: HTMLElement, entries: HistoryEntry[], onOpen?: () => void) {
	el.empty();
	if (entries.length === 0) {
		el.createEl("p", { cls: "rof-empty", text: "이력이 없습니다." });
		return;
	}
	const table = el.createEl("table", { cls: "rof-history" });
	const head = table.createEl("thead").createEl("tr");
	for (const h of ["시간", "종류", "노트", "내용"]) head.createEl("th", { text: h });
	const body = table.createEl("tbody");
	for (const e of entries) {
		const tr = body.createEl("tr", { cls: isBlockedKind(e.kind) ? "rof-kind-block" : "rof-kind-detect" });
		tr.createEl("td", { cls: "rof-time", text: moment(e.time).format(TIME_FORMAT) });
		tr.createEl("td", { cls: "rof-kind", text: KIND_LABEL[e.kind] ?? e.kind });
		const pathTd = tr.createEl("td", { cls: "rof-path" });
		const file = app.vault.getAbstractFileByPath(e.path);
		if (file instanceof TFile) {
			const a = pathTd.createEl("a", { text: e.path, href: "#" });
			a.addEventListener("click", (evt) => {
				evt.preventDefault();
				onOpen?.();
				void app.workspace.getLeaf("tab").openFile(file);
			});
		} else {
			pathTd.setText(e.path);
		}
		tr.createEl("td", { cls: "rof-detail", text: e.detail ?? "" });
	}
}

function historyToText(entries: HistoryEntry[]): string {
	return entries
		.map((e) =>
			[moment(e.time).format(TIME_FORMAT), KIND_LABEL[e.kind] ?? e.kind, e.path, e.detail ?? ""]
				.map((cell) => cell.replace(/[\t\r\n]+/g, " ")) // 파일 이름에 탭·줄바꿈이 있어도 열이 밀리지 않게
				.join("\t"),
		)
		.join("\n");
}

/** 전체 이력 창 (검색, 복사, 비우기) */
export class HistoryModal extends Modal {
	private filter = "";

	constructor(
		app: App,
		private plugin: ReadOnlyFoldersPlugin,
	) {
		super(app);
	}

	onOpen() {
		this.modalEl.addClass("rof-history-modal");
		this.setTitle("Read-only Folders 이력");
		this.render();
	}

	private filtered(): HistoryEntry[] {
		const q = this.filter.trim().toLowerCase();
		const all = this.plugin.settings.history.slice().reverse();
		if (!q) return all;
		return all.filter((e) =>
			[e.path, e.detail ?? "", KIND_LABEL[e.kind] ?? "", moment(e.time).format(TIME_FORMAT)]
				.join(" ")
				.toLowerCase()
				.includes(q),
		);
	}

	private render() {
		const { contentEl } = this;
		contentEl.empty();
		const total = this.plugin.settings.history.length;

		const search = debounce(() => this.renderTable(tableEl), 150, true);
		const bar = new Setting(contentEl)
			.setDesc(`${total}건 (최대 ${this.plugin.settings.historyLimit}건) · 최신순`)
			.addSearch((s) => {
				s.setPlaceholder("노트 경로, 종류, 날짜로 찾기").setValue(this.filter);
				s.onChange((v) => {
					this.filter = v;
					search();
				});
			})
			.addButton((b) =>
				b.setButtonText("복사").onClick(async () => {
					try {
						await navigator.clipboard.writeText(historyToText(this.filtered()));
						new Notice("이력을 클립보드에 복사했습니다.");
					} catch (e) {
						console.error("[read-only-folders]", e);
						new Notice("클립보드에 복사하지 못했습니다.");
					}
				}),
			)
			.addButton((b) =>
				b
					.setButtonText("비우기")
					.setWarning()
					.onClick(async () => {
						if (!window.confirm("이력을 모두 지울까요?")) return;
						await this.plugin.clearHistory();
						this.render();
					}),
			);
		bar.settingEl.addClass("rof-history-bar");

		const tableEl = contentEl.createDiv({ cls: "rof-history-wrap" });
		this.renderTable(tableEl);
	}

	private renderTable(el: HTMLElement) {
		const entries = this.filtered();
		renderHistoryTable(this.app, el, entries.slice(0, MAX_ROWS), () => this.close());
		if (entries.length > MAX_ROWS) {
			el.createEl("p", {
				cls: "rof-empty",
				text: `최근 ${MAX_ROWS}건만 표시합니다. 나머지 ${entries.length - MAX_ROWS}건은 검색하거나 복사해서 볼 수 있습니다.`,
			});
		}
	}

	onClose() {
		this.contentEl.empty();
	}
}
