/** 플러그인이 남기는 이력(차단·감지) 한 건 */
export type HistoryKind =
	| "edit-blocked" // 편집 모드 전환 차단
	| "editor-blocked" // 편집기(캔버스 등)에서 입력 차단
	| "checkbox-blocked" // 읽기 모드 체크박스 변경 차단
	| "property-blocked" // 속성(Properties) 변경 차단
	| "modified" // 사후 감지: 내용 변경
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
	modified: "변경 감지",
	renamed: "이름 변경/이동 감지",
	"moved-in": "보호 폴더로 이동",
	deleted: "삭제 감지",
	created: "생성 감지",
};

/** 사전에 막은 것(true)인지, 사후에 감지한 것(false)인지 */
export function isBlockedKind(kind: HistoryKind): boolean {
	return kind.endsWith("-blocked");
}
