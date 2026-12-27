import { EditorState, Extension, Prec, StateEffect, StateField } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { editorInfoField } from "obsidian";

export interface GuardHost {
	isLocked(path: string): boolean;
	reportBlocked(kind: "editor-blocked", path: string): void;
}

export interface EditorGuard {
	extension: Extension;
	/** 보호 여부가 바뀌었을 수 있을 때 열린 모든 편집기(캔버스 카드 포함)를 다시 판정한다. */
	refresh(): void;
}

/** 열린 편집기에 보내 다시 판정하게 하는 신호 */
const refreshGuardEffect = StateEffect.define<null>();

const guardVersion = StateField.define<number>({
	create: () => 0,
	update: (v, tr) => (tr.effects.some((e) => e.is(refreshGuardEffect)) ? v + 1 : v),
});

/**
 * 안전망: 어떤 경로로든 보호된 노트가 편집기(CodeMirror)에 올라오면
 * (예: 캔버스 안의 노트 카드, 다른 플러그인의 팝업 편집기) 입력을 막는다.
 * 일반 탭에서는 읽기 모드 강제로 이미 막히므로 여기까지 오는 일은 드물다.
 */
export function createEditorGuard(host: GuardHost): EditorGuard {
	const views = new Set<EditorView>();

	const protectedPath = (state: EditorState): string | null => {
		const file = state.field(editorInfoField, false)?.file;
		return file && host.isLocked(file.path) ? file.path : null;
	};

	const extension = Prec.highest([
		guardVersion,
		ViewPlugin.define((view) => {
			views.add(view);
			return { destroy: () => void views.delete(view) };
		}),

		// 보호된 노트면 contenteditable=false. 아닐 때는 아무 속성도 내지 않아 다른 확장과 충돌하지 않는다.
		// 파일이 바뀌면 문서 내용이 교체되므로 'doc' 변경 시점에, 설정이 바뀌면 refreshGuardEffect 로 다시 계산된다.
		EditorView.contentAttributes.compute(["doc", guardVersion], (state): Record<string, string> =>
			protectedPath(state) ? { contenteditable: "false", "aria-readonly": "true" } : {},
		),

		// 실행 취소/다시 실행은 아래 transactionFilter 를 건너뛰므로(filter: false) readOnly 로도 막는다.
		// 보호 대상이 아니면 값을 내지 않아 다른 확장의 readOnly 설정을 덮어쓰지 않는다.
		EditorState.readOnly.computeN(["doc", guardVersion], (state) => (protectedPath(state) ? [true] : [])),

		// 문서 변경은 모두 버린다. 서식·표·목록 같은 편집 명령은 userEvent 없이 들어오므로 종류를 가리지 않는다.
		// Obsidian 이 파일 내용을 편집기에 반영하는 변경("set")만 통과시킨다.
		EditorState.transactionFilter.of((tr) => {
			if (!tr.docChanged || tr.isUserEvent("set")) return tr;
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

	return {
		extension,
		refresh: () => {
			for (const view of [...views]) view.dispatch({ effects: refreshGuardEffect.of(null) });
		},
	};
}
