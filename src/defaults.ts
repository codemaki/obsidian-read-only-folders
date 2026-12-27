import { HistoryEntry, isHistoryEntry } from "./history";
import { normalizeFolders } from "./paths";

export interface ReadOnlyFoldersSettings {
	/** 보호할 폴더 경로 (vault 기준, 앞뒤 '/' 없음). 하위 폴더 모두 포함 */
	folders: string[];
	/** 보관할 이력 최대 건수 */
	historyLimit: number;
	/** 오래된 것이 앞, 최신이 뒤 */
	history: HistoryEntry[];
}

export const HISTORY_LIMIT_MIN = 100;
export const HISTORY_LIMIT_MAX = 100000;

export const DEFAULT_SETTINGS: ReadOnlyFoldersSettings = {
	folders: [],
	historyLimit: 3000,
	history: [],
};

export function clampLimit(n: number): number {
	if (!Number.isFinite(n)) return DEFAULT_SETTINGS.historyLimit;
	return Math.min(HISTORY_LIMIT_MAX, Math.max(HISTORY_LIMIT_MIN, Math.round(n)));
}

/** data.json 내용을 검증해 설정으로 바꾼다. 손으로 고쳤거나 동기화로 깨진 값은 버린다. */
export function parseSettings(data: unknown): ReadOnlyFoldersSettings {
	const raw = (typeof data === "object" && data !== null ? data : {}) as Record<string, unknown>;
	return {
		folders: Array.isArray(raw.folders) ? normalizeFolders(raw.folders) : [],
		historyLimit: clampLimit(typeof raw.historyLimit === "number" ? raw.historyLimit : NaN),
		history: Array.isArray(raw.history) ? raw.history.filter(isHistoryEntry) : [],
	};
}
