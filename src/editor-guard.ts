import { EditorState, Extension, Prec, StateEffect, StateField } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { editorInfoField } from "obsidian";

export interface GuardHost {
	isProtected(path: string): boolean;
	reportBlocked(kind: "editor-blocked", path: string): void;
}

/** 보호 폴더 설정이 바뀌었을 때 열린 편집기에 보내 다시 판정하게 하는 신호 */
export const refreshGuardEffect = StateEffect.define<null>();

const guardVersion = StateField.define<number>({
	create: () => 0,
	update: (v, tr) => (tr.effects.some((e) => e.is(refreshGuardEffect)) ? v + 1 : v),
});

/**
 * 안전망: 어떤 경로로든 보호된 노트가 편집기(CodeMirror)에 올라오면
 * (예: 캔버스 안의 노트 카드, 다른 플러그인의 팝업 편집기) 입력을 막는다.
 * 일반 탭에서는 읽기 모드 강제로 이미 막히므로 여기까지 오는 일은 드물다.
 */
export function createEditorGuard(host: GuardHost): Extension {
	const protectedPath = (state: EditorState): string | null => {
		const file = state.field(editorInfoField, false)?.file;
		return file && host.isProtected(file.path) ? file.path : null;
	};

	return Prec.highest([
		guardVersion,
		// 보호된 노트면 contenteditable=false. 아닐 때는 아무 속성도 내지 않아 다른 확장과 충돌하지 않는다.
		// 파일이 바뀌면 문서 내용이 교체되므로 'doc' 변경 시점에, 설정이 바뀌면 refreshGuardEffect 로 다시 계산된다.
		EditorView.contentAttributes.compute(["doc", guardVersion], (state): Record<string, string> =>
			protectedPath(state) ? { contenteditable: "false", "aria-readonly": "true" } : {},
		),

		// 사용자 입력에서 온 문서 변경은 버린다. (파일 로딩 등 userEvent 가 없는 변경은 통과)
		EditorState.transactionFilter.of((tr) => {
			if (!tr.docChanged) return tr;
			const userEdit =
				tr.isUserEvent("input") ||
				tr.isUserEvent("delete") ||
				tr.isUserEvent("move") ||
				tr.isUserEvent("undo") ||
				tr.isUserEvent("redo");
			if (!userEdit) return tr;
			const path = protectedPath(tr.startState);
			if (!path) return tr;
			host.reportBlocked("editor-blocked", path);
			return [];
		}),

		// 편집하려고 클릭하면 알림
		EditorView.domEventHandlers({
			mousedown: (_evt, view) => {
				const path = protectedPath(view.state);
				if (path) host.reportBlocked("editor-blocked", path);
				return false;
			},
		}),
	]);
}
