/** 보호 폴더 경로 계산. Obsidian 에 의존하지 않는 순수 함수만 둔다. */

/** path 가 folder 자신이거나 그 아래에 있는지 */
export function isInside(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder + "/");
}

/** 앞뒤 '/' 제거, 유니코드 NFC 통일, 빈 값·중복·이미 포함된 하위 폴더 제거, 정렬 */
export function normalizeFolders(folders: readonly unknown[]): string[] {
	const cleaned = new Set<string>();
	for (const f of folders) {
		if (typeof f !== "string") continue;
		const path = f.normalize("NFC").replace(/^\/+|\/+$/g, "");
		if (path) cleaned.add(path);
	}
	const all = [...cleaned];
	return all
		.filter((f) => !all.some((other) => other !== f && isInside(f, other)))
		.sort((a, b) => a.localeCompare(b));
}

/** from 폴더가 to 로 바뀌었을 때 path 의 새 경로. from 과 무관하면 null */
export function remapPath(path: string, from: string, to: string): string | null {
	return isInside(path, from) ? to + path.slice(from.length) : null;
}
