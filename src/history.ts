/** 플러그인이 남기는 이력(차단·감지) 한 건 */
export type HistoryKind =
	| "edit-blocked" // 편집 모드 전환 차단
	| "editor-blocked" // 편집기(캔버스 등)에서 입력 차단
	| "checkbox-blocked" // 읽기 모드 체크박스 변경 차단
	| "property-blocked" // 속성(Properties) 변경 차단
	| "temp-edit-start" // 임시 수정 허용
	| "temp-edit-end" // 임시 수정 종료(다시 잠금)
	| "modified" // 사후 감지: 내용 변경
	| "link-updated" // 다른 노트 이름 변경에 따른 링크 자동 업데이트 (개수만 모아서 알림)
	| "renamed" // 사후 감지: 이름 변경/이동(보호 폴더 밖으로 포함)
	| "moved-in" // 사후 감지: 보호 폴더 안으로 이동
	| "deleted" // 사후 감지: 삭제
	| "created"; // 사후 감지: 보호 폴더에 생성

export interface HistoryEntry {
	/** epoch ms */
	time: number;
	kind: HistoryKind;
	/** 대상 파일 경로 (vault 기준) */
	path: string;
	/** 부가 설명 (예: 이전 경로) */
	detail?: string;
}

export const KIND_LABEL: Record<HistoryKind, string> = {
	"edit-blocked": "편집 차단",
	"editor-blocked": "입력 차단",
	"checkbox-blocked": "체크박스 차단",
	"property-blocked": "속성 변경 차단",
	"temp-edit-start": "임시 수정 시작",
	"temp-edit-end": "임시 수정 종료",
	modified: "변경 감지",
	"link-updated": "링크 자동 업데이트",
	renamed: "이름 변경/이동 감지",
	"moved-in": "보호 폴더로 이동",
	deleted: "삭제 감지",
	created: "생성 감지",
};

/** 사전에 막은 것(true)인지, 사후에 감지한 것(false)인지 */
export function isBlockedKind(kind: HistoryKind): boolean {
	return kind.endsWith("-blocked");
}

/** 저장 파일에서 읽은 값이 올바른 이력인지 */
export function isHistoryEntry(value: unknown): value is HistoryEntry {
	if (typeof value !== "object" || value === null) return false;
	const e = value as Record<string, unknown>;
	return (
		typeof e.time === "number" &&
		Number.isFinite(e.time) &&
		typeof e.kind === "string" &&
		Object.prototype.hasOwnProperty.call(KIND_LABEL, e.kind) &&
		typeof e.path === "string" &&
		(e.detail === undefined || typeof e.detail === "string")
	);
}
