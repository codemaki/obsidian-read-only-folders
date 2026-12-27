// Obsidian 없이 돌릴 수 있는 순수 함수 테스트: npm test
import assert from "node:assert/strict";
import { test } from "node:test";
import esbuild from "esbuild";

const { outputFiles } = await esbuild.build({
	stdin: {
		contents: 'export * from "./src/paths"; export * from "./src/defaults"; export * from "./src/history";',
		resolveDir: new URL("..", import.meta.url).pathname,
	},
	bundle: true,
	format: "esm",
	write: false,
});
const { isInside, normalizeFolders, remapPath, clampLimit, parseSettings } = await import(
	`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`
);

test("이름이 비슷한 폴더는 하위 폴더로 보지 않는다", () => {
	assert.equal(isInside("a", "a"), true);
	assert.equal(isInside("a/b.md", "a"), true);
	assert.equal(isInside("ab/c.md", "a"), false);
});

test("폴더 목록: 슬래시·중복·하위 폴더·잘못된 값을 정리한다", () => {
	assert.deepEqual(normalizeFolders(["/b/", "a/c", "a", "b", "", "/", null, 3]), ["a", "b"]);
});

test("자모가 분리된(NFD) 한글 경로를 NFC 로 맞춘다", () => {
	assert.deepEqual(normalizeFolders(["보호".normalize("NFD")]), ["보호".normalize("NFC")]);
});

test("폴더 이름 변경을 경로에 반영한다", () => {
	assert.equal(remapPath("a", "a", "z"), "z");
	assert.equal(remapPath("a/b/c.md", "a/b", "z"), "z/c.md");
	assert.equal(remapPath("ab/c.md", "a", "z"), null);
});

test("이력 보관 수를 범위 안으로 맞춘다", () => {
	assert.equal(clampLimit(1), 100);
	assert.equal(clampLimit(1e9), 100000);
	assert.equal(clampLimit(NaN), 3000);
});

test("깨진 설정 값은 버리고 기본값을 쓴다", () => {
	const empty = { folders: [], historyLimit: 3000, history: [] };
	for (const bad of [null, undefined, "x", 1, [], { folders: "a", historyLimit: "9", history: {} }]) {
		assert.deepEqual(parseSettings(bad), empty);
	}
	const good = { time: 1, kind: "modified", path: "a.md" };
	const history = [good, null, { ...good, kind: "toString" }, { ...good, time: "1" }, { ...good, detail: 1 }];
	assert.deepEqual(parseSettings({ history }).history, [good]);
});
